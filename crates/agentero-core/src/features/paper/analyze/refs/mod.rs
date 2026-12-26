//! Reference (citation) parsing for paper units.
//!
//! Priority: online structured references (Semantic Scholar → Crossref) →
//! local `source/` BibTeX / `.bbl` / inline `thebibliography` fallback.
//! Results persist to the rebuildable sidecar `{paper}/source/agentero-cite.json`.

pub mod bbl;
pub mod bib;
pub mod citing;
pub mod latex;
pub mod similarity;

use crate::error::AppError;
use crate::features::catalog::papers::{self, PaperRecord};
use crate::features::paper::publication::PaperTarget;
use crate::features::scholar_api::references;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use tokio::sync::OnceCell;

pub const SIDECAR_FILE: &str = "agentero-cite.json";
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CiteSidecar {
    pub schema_version: u32,
    pub source: CiteSource,
    pub citations: Vec<Citation>,
    #[serde(default)]
    pub messages: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CiteSource {
    /// Winning pipeline, e.g. `"s2"`, `"bbl"`, `"bbl+s2"`, `"none"`.
    pub mode: String,
    pub generated_at: String,
    /// Input fingerprint; unchanged inputs skip re-parse (and re-fetch).
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_key: Option<String>,
    /// In-text marker like `"[12]"` when bibliography order is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    pub metadata: CitationMeta,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_match: Option<LocalMatch>,
    /// Where the metadata came from, e.g. `"bbl"`, `"bib"`, `"s2"`, `"bbl+s2"`.
    pub source: String,
    /// `"resolved"` (has title) or `"unresolved"` (raw text only).
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMatch {
    /// Vault-relative path of the matched library paper.
    pub paper_path: String,
    /// `"doi"` | `"arxiv"` | `"title"`.
    pub match_by: String,
}

/// Intermediate entry produced by every parser layer before merging.
#[derive(Debug, Clone)]
pub struct RefDraft {
    pub key: Option<String>,
    pub raw: Option<String>,
    pub title: Option<String>,
    pub authors: Vec<String>,
    pub year: Option<i32>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub url: Option<String>,
    pub source: &'static str,
}

struct PreparedParseRefs {
    target: PaperTarget,
    paper_id: Option<(String, String)>,
    vault: PathBuf,
    path_rel: String,
    doi: Option<String>,
    arxiv: Option<String>,
    files: Vec<PathBuf>,
    fingerprint: String,
    sidecar_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ParseRefsKey {
    vault: PathBuf,
    path_rel: String,
    fingerprint: String,
    generation: usize,
}

type SharedParseRefsResult = Result<CiteSidecar, String>;

type ParseFlight = OnceCell<SharedParseRefsResult>;
static INFLIGHT: LazyLock<Mutex<HashMap<ParseRefsKey, Weak<ParseFlight>>>> =
    LazyLock::new(Mutex::default);

/// Whether `path` is a paper folder that may own `source/` sidecars. The
/// catalog row is authoritative; a folder without one must still look like a
/// paper (markers, PDF/TeX, or real `source/` content) rather than an
/// organization folder holding nested papers.
pub fn is_paper_scope(vault: &Path, path_raw: &str) -> bool {
    let Ok(path_rel) = crate::fs::sanitize_vault_rel(path_raw) else {
        return false;
    };
    if path_rel.is_empty() {
        return false;
    }
    // The papers root organizes paper folders; it is never a paper itself.
    if path_rel == "papers" {
        return false;
    }
    let dir = vault.join(&path_rel);
    if !dir.is_dir() {
        return false;
    }
    papers::get_by_path(vault, &path_rel)
        .ok()
        .flatten()
        .is_some()
        || crate::features::paper::identity::looks_like_paper_dir(&dir)
}

/// Parse references for one paper folder and persist the sidecar.
/// Never fails on "no references found" — that is an empty, valid sidecar.
pub async fn parse_paper_refs(
    vault: &Path,
    path_raw: &str,
    online_enabled: bool,
    force: bool,
) -> Result<CiteSidecar, AppError> {
    if !is_paper_scope(vault, path_raw) {
        return Err(AppError::domain(
            "not_a_paper",
            "references can only be parsed for a paper folder",
        ));
    }
    // Preparation touches the catalog (rusqlite) and the filesystem (directory
    // walk + per-file metadata + cached-sidecar read). Run it on the blocking
    // pool so a slow catalog lock or disk never stalls a tokio worker.
    let vault_owned = vault.to_path_buf();
    let path_owned = path_raw.to_string();
    let (prepared, cached) = tokio::task::spawn_blocking(move || {
        let prepared = prepare_parse_refs(&vault_owned, &path_owned, online_enabled)?;
        let cached = if force {
            None
        } else {
            read_sidecar(&prepared.sidecar_path).filter(|existing| {
                existing.schema_version == SCHEMA_VERSION
                    && existing.source.fingerprint == prepared.fingerprint
            })
        };
        Ok::<_, AppError>((prepared, cached))
    })
    .await
    .map_err(|e| AppError::message(format!("blocking task failed: {e}")))??;

    if let Some(existing) = cached {
        return Ok(existing);
    }

    let key = ParseRefsKey {
        vault: prepared.vault.clone(),
        path_rel: prepared.path_rel.clone(),
        fingerprint: prepared.fingerprint.clone(),
        generation: prepared.target.generation(),
    };
    run_parse_refs_singleflight(key, prepared, online_enabled).await
}

fn prepare_parse_refs(
    vault: &Path,
    path_raw: &str,
    online_enabled: bool,
) -> Result<PreparedParseRefs, AppError> {
    let path_rel = crate::fs::sanitize_vault_rel(path_raw)
        .map_err(|_| AppError::message("invalid paper path"))?;
    let paper_dir = vault.join(&path_rel);
    let target = PaperTarget::capture(&paper_dir)?;
    let record = papers::get_by_path(vault, &path_rel)?;
    let doi = record
        .as_ref()
        .and_then(|r| r.doi.clone())
        .filter(|s| !s.trim().is_empty());
    let arxiv = record
        .as_ref()
        .and_then(|r| r.arxiv_id.clone())
        .filter(|s| !s.trim().is_empty());

    let files = collect_ref_files(&paper_dir);
    let fingerprint = fingerprint(doi.as_deref(), arxiv.as_deref(), online_enabled, &files);
    let sidecar_path = paper_dir.join("source").join(SIDECAR_FILE);
    Ok(PreparedParseRefs {
        target,
        paper_id: record.map(|r| (r.id, r.added_at)),
        vault: vault.to_path_buf(),
        path_rel,
        doi,
        arxiv,
        files,
        fingerprint,
        sidecar_path,
    })
}

async fn run_parse_refs_singleflight(
    key: ParseRefsKey,
    prepared: PreparedParseRefs,
    online_enabled: bool,
) -> Result<CiteSidecar, AppError> {
    // The waiting callers own the work. Dropping the last caller cancels
    // network I/O; if one leaves, another waiter can finish initialization.
    let flight = {
        let mut entries = INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|_, value| value.strong_count() > 0);
        let entry = entries.entry(key).or_default();
        let flight = entry.upgrade().unwrap_or_default();
        *entry = Arc::downgrade(&flight);
        flight
    };
    flight
        .get_or_init(|| async move {
            parse_paper_refs_prepared(prepared, online_enabled)
                .await
                .map_err(|e| e.to_string())
        })
        .await
        .clone()
        .map_err(AppError::message)
}

async fn parse_paper_refs_prepared(
    prepared: PreparedParseRefs,
    online_enabled: bool,
) -> Result<CiteSidecar, AppError> {
    let PreparedParseRefs {
        target,
        paper_id,
        vault,
        path_rel,
        doi,
        arxiv,
        files,
        fingerprint,
        sidecar_path,
    } = prepared;

    // Local `.bbl` / `.bib` / `thebibliography` parsing: synchronous file reads
    // plus CPU-heavy TeX/BibTeX parsing. Keep it off the tokio worker.
    let (mut drafts, local_mode, numbered, mut messages) = tokio::task::spawn_blocking(move || {
        let mut messages = Vec::new();
        let (drafts, local_mode, numbered) = parse_local(&files, &mut messages);
        (drafts, local_mode, numbered, messages)
    })
    .await
    .map_err(|e| AppError::message(format!("blocking task failed: {e}")))?;

    // Online structured-reference lookup stays on the worker: it is async I/O.
    let mut provider: Option<&'static str> = None;
    let mut enriched: Vec<usize> = Vec::new();
    let mut online_only = false;
    if online_enabled && (doi.is_some() || arxiv.is_some()) {
        let outcome = references::fetch_references(doi.as_deref(), arxiv.as_deref()).await;
        messages.extend(outcome.messages);
        if let Some(p) = outcome.provider {
            provider = Some(p);
            let online_drafts: Vec<RefDraft> =
                outcome.refs.into_iter().map(draft_from_api_paper).collect();
            if drafts.is_empty() {
                drafts = online_drafts;
                online_only = true;
            } else {
                enriched = merge_online(&mut drafts, &online_drafts);
                messages.push(format!(
                    "merged: {} of {} enriched online",
                    enriched.len(),
                    drafts.len()
                ));
            }
        }
    }

    // Keep CPU and catalog work on the blocking pool. No detached blocking
    // task may publish after its last waiting caller was cancelled.
    let (sidecar, vault, path_rel) = tokio::task::spawn_blocking(move || {
        let mode = match (local_mode, provider) {
            (_, Some(p)) if online_only => p.to_string(),
            (Some(l), Some(p)) if !enriched.is_empty() => format!("{l}+{p}"),
            (Some(l), _) => l.to_string(),
            (None, Some(p)) => p.to_string(),
            (None, None) => "none".to_string(),
        };

        let enriched_set: std::collections::HashSet<usize> = enriched.into_iter().collect();
        let mut citations: Vec<Citation> = drafts
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let source = if enriched_set.contains(&i) {
                    format!("{}+{}", d.source, provider.unwrap_or("online"))
                } else {
                    d.source.to_string()
                };
                citation_from_draft(d, i, numbered, source)
            })
            .collect();

        let catalog = papers::list_all(&vault).unwrap_or_default();
        attach_local_matches(&mut citations, &catalog, &path_rel);

        let sidecar = CiteSidecar {
            schema_version: SCHEMA_VERSION,
            source: CiteSource {
                mode,
                generated_at: crate::time::now_rfc3339_millis(),
                fingerprint,
            },
            citations,
            messages,
        };
        (sidecar, vault, path_rel)
    })
    .await
    .map_err(|e| AppError::message(format!("blocking task failed: {e}")))?;

    let _commit = target.begin(None)?;
    if papers::get_by_path(&vault, &path_rel)?.map(|r| (r.id, r.added_at)) != paper_id {
        return Err(AppError::message("paper replaced during reference parsing"));
    }
    let _lock = lock_publication(&vault)?;
    write_sidecar(&sidecar_path, &sidecar)?;
    Ok(sidecar)
}

/// Fire-and-forget refs parse after an import/download finished.
/// Online reference lookup is always on; all failures are logged, never surfaced.
///
/// With host scheduling hooks (desktop: JobCenter enqueue + job events) the
/// host takes over; otherwise the parse runs directly on the local tokio
/// runtime (headless CLI, or callers without an app handle).
pub fn spawn_parse_after_import(
    app: Option<&crate::app_handle::AppHandle>,
    vault: &Path,
    path_rel: &str,
) {
    if !is_paper_scope(vault, path_rel) {
        log::debug!("skip refs parse for non-paper folder: {path_rel}");
        return;
    }
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    if let Some(app) = app {
        if app.spawn_parse_after_import(&vault, &path_rel) {
            return;
        }
    }
    tokio::spawn(async move {
        match parse_paper_refs(&vault, &path_rel, true, false).await {
            Ok(s) => log::info!(
                "op=paper_refs_parse status=ok path={path_rel} mode={} count={}",
                s.source.mode,
                s.citations.len()
            ),
            Err(e) => log::warn!("op=paper_refs_parse status=err path={path_rel} error={e}"),
        }
    });
}

pub fn read_sidecar(path: &Path) -> Option<CiteSidecar> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

// PaperTarget serializes same-process publishers. The file lease also
// coordinates CLI and desktop writes without covering network lookups.
fn lock_publication(vault: &Path) -> Result<fs::File, AppError> {
    let root = vault.join(".agentero");
    fs::create_dir_all(&root)?;
    let path = root.join("reference-publication.lock");
    if path.is_symlink() {
        return Err(AppError::message("Invalid reference publication lock"));
    }
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.lock()?;
    Ok(file)
}

fn write_sidecar(path: &Path, sidecar: &CiteSidecar) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        if let Err(e) = fs::create_dir(parent) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
        }
    }
    // Plain write, no tmp+rename: FSEvents reports that rename without a
    // verified from/to pair, which the vault watcher surfaces as an
    // "unverified rename" toast. The sidecar is rebuildable, so atomicity
    // is not worth that noise.
    fs::write(path, serde_json::to_string_pretty(sidecar)?)?;
    Ok(())
}

/// All `.bib` / `.bbl` / `.tex` / `.ltx` under the paper folder (skips dotfiles
/// and `agentero-*` derived files), sorted for deterministic fingerprints.
fn collect_ref_files(paper_dir: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth > 16 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name.starts_with("agentero-") {
                continue;
            }
            let p = entry.path();
            if p.is_dir() {
                walk(&p, depth + 1, out);
            } else if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
                if matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "bib" | "bbl" | "tex" | "ltx"
                ) {
                    out.push(p);
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(paper_dir, 0, &mut out);
    out.sort();
    out
}

fn fingerprint(doi: Option<&str>, arxiv: Option<&str>, online: bool, files: &[PathBuf]) -> String {
    let mut h = Sha256::new();
    h.update(
        format!(
            "v{SCHEMA_VERSION}|{}|{}|{online}",
            doi.unwrap_or(""),
            arxiv.unwrap_or("")
        )
        .as_bytes(),
    );
    for f in files {
        let (len, mtime) = fs::metadata(f)
            .map(|m| {
                let mtime = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                (m.len(), mtime)
            })
            .unwrap_or((0, 0));
        h.update(format!("|{}|{len}|{mtime}", f.to_string_lossy()).as_bytes());
    }
    hex::encode(h.finalize())
}

/// L2: local `.bbl` (preferred: bibliography order) enriched from `.bib` by key,
/// else `.bib` alone, else inline `thebibliography` in `.tex`.
/// Returns (drafts, mode label, numbered = order matches in-text `[n]`).
fn parse_local(
    files: &[PathBuf],
    messages: &mut Vec<String>,
) -> (Vec<RefDraft>, Option<&'static str>, bool) {
    let read = |p: &PathBuf| fs::read_to_string(p).ok();

    let mut bib_entries: Vec<bib::BibEntry> = Vec::new();
    for f in files.iter().filter(|f| has_ext(f, "bib")) {
        if let Some(s) = read(f) {
            bib_entries.extend(bib::parse(&s));
        }
    }

    let mut bbl_drafts: Vec<RefDraft> = Vec::new();
    let mut mode: Option<&'static str> = None;
    for f in files.iter().filter(|f| has_ext(f, "bbl")) {
        if let Some(s) = read(f) {
            bbl_drafts.extend(bbl::parse(&s));
        }
    }
    if !bbl_drafts.is_empty() {
        mode = Some("bbl");
    } else {
        for f in files
            .iter()
            .filter(|f| has_ext(f, "tex") || has_ext(f, "ltx"))
        {
            if let Some(s) = read(f) {
                if let Some(body) = bbl::extract_thebibliography(&s) {
                    let mut drafts = bbl::parse(body);
                    for d in &mut drafts {
                        d.source = "tex";
                    }
                    if !drafts.is_empty() {
                        bbl_drafts = drafts;
                        mode = Some("tex");
                        break;
                    }
                }
            }
        }
    }

    if !bbl_drafts.is_empty() {
        dedupe_by_key(&mut bbl_drafts);
        let bib_by_key: HashMap<String, &bib::BibEntry> = bib_entries
            .iter()
            .map(|e| (e.key.to_lowercase(), e))
            .collect();
        for d in &mut bbl_drafts {
            if let Some(entry) = d
                .key
                .as_ref()
                .and_then(|k| bib_by_key.get(&k.to_lowercase()))
            {
                enrich_from_bib(d, entry);
            }
        }
        messages.push(format!(
            "local: {} entries ({})",
            bbl_drafts.len(),
            mode.unwrap_or("bbl")
        ));
        return (bbl_drafts, mode, true);
    }

    if !bib_entries.is_empty() {
        let drafts: Vec<RefDraft> = bib_entries.iter().map(draft_from_bib).collect();
        messages.push(format!("local: {} entries (bib)", drafts.len()));
        return (drafts, Some("bib"), false);
    }

    (Vec::new(), None, false)
}

fn has_ext(p: &Path, ext: &str) -> bool {
    p.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

fn dedupe_by_key(drafts: &mut Vec<RefDraft>) {
    let mut seen = std::collections::HashSet::new();
    drafts.retain(|d| match &d.key {
        Some(k) => seen.insert(k.to_lowercase()),
        None => true,
    });
}

pub fn draft_from_api_paper(paper: crate::features::scholar_api::ApiPaper) -> RefDraft {
    use crate::features::scholar_api::identifiers::strip_arxiv_version;
    RefDraft {
        key: None,
        raw: paper.raw,
        title: Some(paper.title).filter(|s| !s.trim().is_empty()),
        authors: paper.authors,
        year: paper.year,
        venue: paper.venue,
        doi: paper.identifiers.doi,
        arxiv_id: paper
            .identifiers
            .arxiv_id
            .as_deref()
            .map(|s| strip_arxiv_version(s).to_string()),
        url: paper.urls.landing.or(paper.urls.html),
        source: paper.source,
    }
}

pub(crate) fn draft_from_bib(e: &bib::BibEntry) -> RefDraft {
    let f = &e.fields;
    let nonempty = |s: &String| !s.trim().is_empty();
    let url = f
        .get("url")
        .filter(|s| nonempty(s))
        .and_then(|u| latex::extract_url(u).or_else(|| Some(u.trim().to_string())))
        .or_else(|| f.get("howpublished").and_then(|v| latex::extract_url(v)))
        .or_else(|| f.get("note").and_then(|v| latex::extract_url(v)));
    let venue = f
        .get("journal")
        .or_else(|| f.get("booktitle"))
        .or_else(|| f.get("journaltitle"))
        .filter(|s| nonempty(s))
        .cloned()
        .or_else(|| {
            f.get("note")
                .filter(|s| s.to_ascii_lowercase().contains("blog"))
                .cloned()
        });
    let authors = f
        .get("author")
        .filter(|s| nonempty(s))
        .or_else(|| f.get("editor").filter(|s| nonempty(s)))
        .map(|a| bib::split_authors(a))
        .unwrap_or_default();
    let year = f
        .get("year")
        .or_else(|| f.get("date"))
        .and_then(|y| latex::extract_year(y));
    let doi = f
        .get("doi")
        .filter(|s| nonempty(s))
        .map(|raw| {
            latex::extract_doi(raw).unwrap_or_else(|| {
                let trimmed = raw.trim();
                for prefix in [
                    "https://doi.org/",
                    "http://doi.org/",
                    "https://dx.doi.org/",
                    "http://dx.doi.org/",
                    "doi:",
                ] {
                    if trimmed.len() >= prefix.len()
                        && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix)
                    {
                        return trimmed[prefix.len()..].trim().to_string();
                    }
                }
                trimmed.to_string()
            })
        })
        .or_else(|| {
            ["url", "howpublished", "note"]
                .iter()
                .find_map(|field| f.get(*field).and_then(|v| latex::extract_doi(v)))
        });
    RefDraft {
        key: Some(e.key.clone()),
        raw: None,
        title: f.get("title").filter(|s| nonempty(s)).cloned(),
        authors,
        year,
        venue,
        doi,
        arxiv_id: arxiv_from_bib(f),
        url,
        source: "bib",
    }
}

fn arxiv_from_bib(f: &HashMap<String, String>) -> Option<String> {
    let prefix_is_arxiv = f
        .get("archiveprefix")
        .or_else(|| f.get("eprinttype"))
        .map(|v| v.to_ascii_lowercase().contains("arxiv"))
        .unwrap_or(false);
    if let Some(eprint) = f.get("eprint").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if prefix_is_arxiv || looks_like_bare_arxiv_id(eprint) {
            return Some(latex::strip_arxiv_version(eprint).to_string());
        }
    }
    for field in ["journal", "note", "url", "howpublished"] {
        if let Some(v) = f.get(field) {
            if let Some(id) = latex::extract_arxiv_id(v) {
                return Some(latex::strip_arxiv_version(&id).to_string());
            }
        }
    }
    None
}

fn looks_like_bare_arxiv_id(raw: &str) -> bool {
    let bare = latex::strip_arxiv_version(raw.trim());
    let Some((yymm, num)) = bare.split_once('.') else {
        return false;
    };
    yymm.len() == 4
        && yymm.bytes().all(|b| b.is_ascii_digit())
        && (4..=5).contains(&num.len())
        && num.bytes().all(|b| b.is_ascii_digit())
}

fn enrich_from_bib(d: &mut RefDraft, e: &bib::BibEntry) {
    let from = draft_from_bib(e);
    if d.title.is_none() {
        d.title = from.title;
    }
    if d.authors.is_empty() {
        d.authors = from.authors;
    }
    if d.year.is_none() {
        d.year = from.year;
    }
    if d.venue.is_none() {
        d.venue = from.venue;
    }
    if d.doi.is_none() {
        d.doi = from.doi;
    }
    if d.arxiv_id.is_none() {
        d.arxiv_id = from.arxiv_id;
    }
    if d.url.is_none() {
        d.url = from.url;
    }
}

/// Enrich ordered local drafts from online entries (L1 metadata wins).
/// Match by DOI → arXiv id → normalized title (exact or contained in raw) →
/// year + first-author family in raw. Returns enriched base indexes.
fn merge_online(base: &mut [RefDraft], online: &[RefDraft]) -> Vec<usize> {
    let mut by_doi: HashMap<String, usize> = HashMap::new();
    let mut by_arxiv: HashMap<String, usize> = HashMap::new();
    let mut by_title: HashMap<String, usize> = HashMap::new();
    let norm_raws: Vec<String> = base
        .iter()
        .map(|d| {
            d.raw
                .as_deref()
                .map(latex::title_compact_key)
                .unwrap_or_default()
        })
        .collect();
    for (i, d) in base.iter().enumerate() {
        if let Some(doi) = &d.doi {
            by_doi.entry(doi.to_lowercase()).or_insert(i);
        }
        if let Some(a) = &d.arxiv_id {
            by_arxiv
                .entry(latex::strip_arxiv_version(a).to_lowercase())
                .or_insert(i);
        }
        if let Some(t) = &d.title {
            let n = latex::title_compact_key(t);
            if n.len() >= 10 {
                by_title.entry(n).or_insert(i);
            }
        }
    }

    let mut used = vec![false; base.len()];
    let mut matched = Vec::new();
    for o in online {
        let idx = o
            .doi
            .as_ref()
            .and_then(|d| by_doi.get(&d.to_lowercase()).copied())
            .or_else(|| {
                o.arxiv_id.as_ref().and_then(|a| {
                    by_arxiv
                        .get(&latex::strip_arxiv_version(a).to_lowercase())
                        .copied()
                })
            })
            .or_else(|| {
                let n = o.title.as_deref().map(latex::title_compact_key)?;
                if n.len() < 10 {
                    return None;
                }
                by_title.get(&n).copied().or_else(|| {
                    if n.len() < 15 {
                        return None;
                    }
                    norm_raws
                        .iter()
                        .enumerate()
                        .find(|(i, r)| !used[*i] && r.contains(&n))
                        .map(|(i, _)| i)
                })
            })
            .or_else(|| fuzzy_match(base, &used, o));
        if let Some(i) = idx {
            if used[i] {
                continue;
            }
            used[i] = true;
            apply_online(&mut base[i], o);
            matched.push(i);
        }
    }
    matched
}

fn fuzzy_match(base: &[RefDraft], used: &[bool], o: &RefDraft) -> Option<usize> {
    let year = o.year?;
    let family = latex::first_author_family(&o.authors)?.to_lowercase();
    if family.len() < 3 {
        return None;
    }
    base.iter()
        .enumerate()
        .find(|(i, d)| {
            !used[*i]
                && d.year == Some(year)
                && d.raw
                    .as_ref()
                    .map(|r| r.to_lowercase().contains(&family))
                    .unwrap_or(false)
        })
        .map(|(i, _)| i)
}

fn apply_online(d: &mut RefDraft, o: &RefDraft) {
    // Only fill fields that local parsing (`.bib` / `.bbl` / inline
    // `thebibliography`) did not already extract: overwriting a locally parsed
    // year, author list, or venue with S2's record would mask real errors in
    // the paper or inject preprint years (e.g. overwriting ICLR 2024 with 2023).
    if d.title.is_none() && o.title.is_some() {
        d.title = o.title.clone();
    }
    if d.authors.is_empty() && !o.authors.is_empty() {
        // Guard against S2 substituting an institutional group name (e.g.
        // "Alibaba Token Foundry") when `d.raw` explicitly lists individual
        // authors.
        let single_group_conflicts_raw = o.authors.len() == 1
            && d.raw.as_deref().is_some_and(|raw| {
                let lead = raw.split('.').next().unwrap_or("");
                let author_lower = o.authors[0].to_lowercase();
                let lead_lower = lead.to_lowercase();
                lead.contains(',')
                    && !author_lower
                        .split_whitespace()
                        .last()
                        .is_some_and(|tok| tok.len() >= 2 && lead_lower.contains(tok))
            });
        if !single_group_conflicts_raw {
            d.authors = o.authors.clone();
        }
    }
    if d.year.is_none() && o.year.is_some() {
        d.year = o.year;
    }
    if d.venue.is_none() && o.venue.is_some() {
        d.venue = o.venue.clone();
    }
    if d.doi.is_none() {
        // Avoid copying S2's synthetic arXiv DataCite DOI (`10.48550/arXiv.*`)
        // onto entries that never cited a DOI: `d.arxiv_id` already carries
        // the arXiv identifier, and injecting an arXiv DOI produces false
        // version-mismatch warnings against published conference DOIs.
        let is_arxiv_doi = o.doi.as_deref().is_some_and(|doi| {
            doi.trim()
                .to_ascii_lowercase()
                .starts_with("10.48550/arxiv.")
        });
        if !is_arxiv_doi {
            d.doi = o.doi.clone();
        }
    }
    if d.arxiv_id.is_none() {
        d.arxiv_id = o.arxiv_id.clone();
    }
    if d.url.is_none() {
        d.url = o.url.clone();
    }
}

pub(crate) fn citation_from_draft(
    d: &RefDraft,
    idx: usize,
    numbered: bool,
    source: String,
) -> Citation {
    let id = match &d.key {
        Some(k) => format!("cite-{}", sanitize_id(k)),
        None => format!("ref-{}", idx + 1),
    };
    Citation {
        id,
        raw_key: d.key.clone(),
        display: numbered.then(|| format!("[{}]", idx + 1)),
        raw: d.raw.clone(),
        metadata: CitationMeta {
            title: d.title.clone(),
            authors: d.authors.clone(),
            year: d.year,
            venue: d.venue.clone(),
            doi: d.doi.clone(),
            arxiv_id: d.arxiv_id.clone(),
            url: d.url.clone(),
        },
        local_match: None,
        source,
        status: if d.title.is_some() {
            "resolved".to_string()
        } else {
            "unresolved".to_string()
        },
    }
}

fn sanitize_id(key: &str) -> String {
    let mut changed = false;
    let mut out = String::with_capacity(key.len());
    for c in key.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':') {
            out.push(c);
        } else {
            out.push('-');
            changed = true;
        }
    }
    if changed {
        let digest = Sha256::digest(key.as_bytes());
        let suffix = &hex::encode(digest)[..6];
        out.push('-');
        out.push_str(suffix);
    }
    out
}

/// Match citations against library papers by DOI → arXiv id → normalized title.
pub(crate) fn attach_local_matches(
    citations: &mut [Citation],
    catalog: &[PaperRecord],
    self_path: &str,
) {
    let mut by_doi: HashMap<String, &str> = HashMap::new();
    let mut by_arxiv: HashMap<String, &str> = HashMap::new();
    let mut by_title: HashMap<String, &str> = HashMap::new();
    for r in catalog {
        if r.path == self_path {
            continue;
        }
        if let Some(doi) = r.doi.as_deref().filter(|s| !s.trim().is_empty()) {
            by_doi.entry(doi.trim().to_lowercase()).or_insert(&r.path);
        }
        if let Some(a) = r.arxiv_id.as_deref().filter(|s| !s.trim().is_empty()) {
            by_arxiv
                .entry(latex::strip_arxiv_version(a).to_lowercase())
                .or_insert(&r.path);
        }
        let n = latex::title_compact_key(&r.title);
        if n.len() >= 15 {
            by_title.entry(n).or_insert(&r.path);
        }
    }
    for c in citations.iter_mut() {
        let m = &c.metadata;
        let hit = m
            .doi
            .as_ref()
            .and_then(|d| by_doi.get(&d.trim().to_lowercase()))
            .map(|p| (*p, "doi"))
            .or_else(|| {
                m.arxiv_id.as_ref().and_then(|a| {
                    by_arxiv
                        .get(&latex::strip_arxiv_version(a).to_lowercase())
                        .map(|p| (*p, "arxiv"))
                })
            })
            .or_else(|| {
                m.title.as_ref().and_then(|t| {
                    let n = latex::title_compact_key(t);
                    if n.len() < 15 {
                        return None;
                    }
                    by_title.get(&n).map(|p| (*p, "title"))
                })
            });
        if let Some((path, match_by)) = hit {
            c.local_match = Some(LocalMatch {
                paper_path: path.to_string(),
                match_by: match_by.to_string(),
            });
        }
    }
}

/// One library paper whose reference list cites the queried reference.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitedByPaper {
    /// Vault-relative paper folder path.
    pub path: String,
    /// Display title from the catalog.
    pub title: String,
}

/// Which **other** papers in the vault cite the reference identified by
/// `doi` / `arxiv_id` / `title` — the same matching rules as
/// [`attach_local_matches`], applied to every paper's reference sidecar.
/// `exclude_path` is the paper currently being read, so its own bibliography
/// does not count. Returns at most `limit` papers in catalog order
/// (newest first); titles come from the catalog.
pub fn citation_cited_by(
    vault: &Path,
    exclude_path: &str,
    doi: Option<&str>,
    arxiv_id: Option<&str>,
    title: Option<&str>,
    limit: usize,
) -> Result<Vec<CitedByPaper>, AppError> {
    let doi_key = doi
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty());
    let arxiv_key = arxiv_id
        .map(|a| latex::strip_arxiv_version(a).to_lowercase())
        .filter(|a| !a.is_empty());
    let title_key = title
        .map(latex::title_compact_key)
        .filter(|t| t.len() >= 15);
    if doi_key.is_none() && arxiv_key.is_none() && title_key.is_none() {
        return Ok(Vec::new());
    }
    let catalog = papers::list_all(vault)?;
    let mut out: Vec<CitedByPaper> = Vec::new();
    for record in &catalog {
        if out.len() >= limit {
            break;
        }
        if record.path.is_empty() || record.path == exclude_path {
            continue;
        }
        let sidecar_path = vault.join(&record.path).join("source").join(SIDECAR_FILE);
        let Some(sidecar) = read_sidecar(&sidecar_path) else {
            continue;
        };
        let cites_it = sidecar.citations.iter().any(|c| {
            let m = &c.metadata;
            if let (Some(query), Some(theirs)) = (doi_key.as_deref(), m.doi.as_deref()) {
                if theirs.trim().to_lowercase() == query {
                    return true;
                }
            }
            if let (Some(query), Some(theirs)) = (arxiv_key.as_deref(), m.arxiv_id.as_deref()) {
                if latex::strip_arxiv_version(theirs).to_lowercase() == query {
                    return true;
                }
            }
            if let (Some(query), Some(theirs)) = (title_key.as_deref(), m.title.as_deref()) {
                if latex::title_compact_key(theirs) == query {
                    return true;
                }
            }
            false
        });
        if cites_it {
            out.push(CitedByPaper {
                path: record.path.clone(),
                title: record.title.clone(),
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_vault(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentero-refs-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("papers/demo/source")).unwrap();
        fs::write(dir.join("papers/demo/NOTES.md"), "# note").unwrap();
        dir
    }

    const BBL: &str = r#"
\begin{thebibliography}{2}
\bibitem{vaswani2017}
A.~Vaswani et~al.
\newblock Attention is all you need.
\newblock In {\em NeurIPS}, 2017. arXiv:1706.03762.
\bibitem{he2016}
K.~He.
\newblock Deep residual learning, 2016. doi:10.1109/CVPR.2016.90
\end{thebibliography}
"#;

    #[tokio::test]
    async fn citation_cited_by_scans_sidecars_and_excludes_self() {
        let vault = temp_vault("citedby");
        // The paper being read plus a second paper citing the same reference.
        fs::write(vault.join("papers/demo/source/main.bbl"), BBL).unwrap();
        fs::create_dir_all(vault.join("papers/other/source")).unwrap();
        fs::write(vault.join("papers/other/NOTES.md"), "# note").unwrap();
        fs::write(vault.join("papers/other/source/main.bbl"), BBL).unwrap();
        // Titles only come from .bib enrichment (bbl entries stay unresolved),
        // which is what the title-matching branch needs.
        fs::write(
            vault.join("papers/other/source/refs.bib"),
            r#"@article{vaswani2017, title={Attention Is All You Need},
                author={Vaswani, Ashish}, year={2017}, journal={NeurIPS}}"#,
        )
        .unwrap();
        let demo = PaperRecord::local_pdf("demo".into(), "Demo".into()).at_path("papers/demo");
        papers::upsert_paper(&vault, &demo).unwrap();
        let other =
            PaperRecord::local_pdf("other".into(), "Other paper".into()).at_path("papers/other");
        papers::upsert_paper(&vault, &other).unwrap();
        // Build both reference sidecars offline (bbl mode).
        parse_paper_refs(&vault, "papers/demo", false, false)
            .await
            .unwrap();
        parse_paper_refs(&vault, "papers/other", false, false)
            .await
            .unwrap();

        // arXiv id (version-suffixed on the query side) matches the other paper.
        let out =
            citation_cited_by(&vault, "papers/demo", None, Some("1706.03762v7"), None, 5).unwrap();
        assert_eq!(
            out,
            vec![CitedByPaper {
                path: "papers/other".into(),
                title: "Other paper".into(),
            }]
        );
        // Title matching (same normalized key).
        let out = citation_cited_by(
            &vault,
            "papers/demo",
            None,
            None,
            Some("Attention is all you need."),
            5,
        )
        .unwrap();
        assert_eq!(out.len(), 1);
        // The excluded paper never counts; the other one still does.
        let out = citation_cited_by(
            &vault,
            "papers/other",
            Some("10.1109/CVPR.2016.90"),
            None,
            None,
            5,
        )
        .unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].path, "papers/demo");
        // No usable identifiers → empty without touching sidecars.
        assert!(
            citation_cited_by(&vault, "papers/demo", None, None, None, 5)
                .unwrap()
                .is_empty()
        );
        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn parses_local_bbl_offline_and_caches() {
        let vault = temp_vault("bbl");
        fs::write(vault.join("papers/demo/source/main.bbl"), BBL).unwrap();

        let sidecar = parse_paper_refs(&vault, "papers/demo", false, false)
            .await
            .unwrap();
        assert_eq!(sidecar.source.mode, "bbl");
        assert_eq!(sidecar.citations.len(), 2);
        assert_eq!(sidecar.citations[0].display.as_deref(), Some("[1]"));
        assert_eq!(sidecar.citations[0].raw_key.as_deref(), Some("vaswani2017"));
        assert_eq!(
            sidecar.citations[0].metadata.arxiv_id.as_deref(),
            Some("1706.03762")
        );
        assert!(vault
            .join("papers/demo/source")
            .join(SIDECAR_FILE)
            .is_file());

        // Unchanged inputs → cached sidecar (same generatedAt).
        let again = parse_paper_refs(&vault, "papers/demo", false, false)
            .await
            .unwrap();
        assert_eq!(again.source.generated_at, sidecar.source.generated_at);
        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn bib_enriches_bbl_by_key() {
        let vault = temp_vault("bib");
        fs::write(vault.join("papers/demo/source/main.bbl"), BBL).unwrap();
        fs::write(
            vault.join("papers/demo/source/refs.bib"),
            r#"@article{vaswani2017, title={Attention Is All You Need},
                author={Vaswani, Ashish}, year={2017}, journal={NeurIPS}}"#,
        )
        .unwrap();

        let sidecar = parse_paper_refs(&vault, "papers/demo", false, false)
            .await
            .unwrap();
        let first = &sidecar.citations[0];
        assert_eq!(
            first.metadata.title.as_deref(),
            Some("Attention Is All You Need")
        );
        assert_eq!(first.status, "resolved");
        assert_eq!(sidecar.citations[1].status, "unresolved");
        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn parses_no_local_refs_to_none_mode_and_writes_sidecar() {
        // No `.bib` / `.bbl` / `.tex` under the paper folder and online lookup
        // disabled: the sidecar is empty but valid (`mode = "none"`). Guards
        // that the blocking refactor still writes an empty sidecar unchanged.
        let vault = temp_vault("none");

        let sidecar = parse_paper_refs(&vault, "papers/demo", false, false)
            .await
            .unwrap();
        assert_eq!(sidecar.source.mode, "none");
        assert!(sidecar.citations.is_empty());
        assert!(vault
            .join("papers/demo/source")
            .join(SIDECAR_FILE)
            .is_file());
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn merges_online_metadata_into_local_order() {
        let mut base = bbl::parse(BBL);
        let online = vec![RefDraft {
            key: None,
            raw: None,
            title: Some("Attention Is All You Need".into()),
            authors: vec!["Ashish Vaswani".into()],
            year: Some(2017),
            venue: Some("NeurIPS".into()),
            doi: None,
            arxiv_id: Some("1706.03762".into()),
            url: None,
            source: "s2",
        }];
        let matched = merge_online(&mut base, &online);
        assert_eq!(matched, vec![0]);
        assert_eq!(base[0].title.as_deref(), Some("Attention Is All You Need"));
        assert_eq!(
            base[0].raw.as_deref().map(|r| r.contains("Attention")),
            Some(true)
        );
        assert!(base[1].title.is_none());
    }
}
