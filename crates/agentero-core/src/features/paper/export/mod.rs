//! Folder / selection / whole-library paper export.
//!
//! One selection model ([`ExportSelection`]) shared by the desktop export
//! panel, the CLI (`paper export`) and MCP (`paper_export`), one preflight
//! check ([`PreflightReport`]) and one set of **local** generators: a BibTeX
//! writer with deterministic citekey disambiguation, plus APA 7 / GB/T
//! 7714-2015 / MLA 9 text citations. Structured formats other than BibTeX
//! still go through the translation server
//! ([`crate::features::paper::import::sources::zotero::io`]).
//!
//! Preflight never blocks an export: missing fields and duplicates are
//! warnings, and only entries without **both** title and author are skipped
//! (listed separately in the report).

mod bibtex;
mod citations;
mod preflight;

pub use preflight::{ExportIssueItem, PreflightReport, SkippedPaper};

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::features::paper::catalog::papers::{self, PaperRecord};

/// Citation text styles produced locally (option A of the export design:
/// small deterministic formatters with snapshot tests; citeproc/CSL stays a
/// future upgrade).
pub const TEXT_STYLES: &[&str] = &["apa", "gbt7714", "mla"];

/// Text citation style.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportStyle {
    Apa,
    Gbt7714,
    Mla,
}

impl ExportStyle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Apa => "apa",
            Self::Gbt7714 => "gbt7714",
            Self::Mla => "mla",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let s = raw.trim().to_ascii_lowercase();
        match s.as_str() {
            "apa" | "apa7" => Ok(Self::Apa),
            "gbt7714" | "gbt-7714" | "gb/t 7714" => Ok(Self::Gbt7714),
            "mla" | "mla9" => Ok(Self::Mla),
            _ => Err(AppError::message(format!(
                "unsupported citation style '{raw}'; use one of: {}",
                TEXT_STYLES.join(", ")
            ))),
        }
    }
}

/// Formats generated locally (offline). Everything else (`biblatex`, `ris`,
/// `csljson`, …) goes through the translation server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalFormat {
    BibTex,
    Text(ExportStyle),
}

impl LocalFormat {
    /// Parse a wire format name. `Ok(None)` = not a local format, the caller
    /// should fall through to the translator.
    pub fn parse(format: &str, style: Option<&str>) -> Result<Option<Self>, AppError> {
        match format.trim().to_ascii_lowercase().as_str() {
            "bibtex" => Ok(Some(Self::BibTex)),
            "text" => Ok(Some(Self::Text(ExportStyle::parse(
                style.unwrap_or("apa"),
            )?))),
            _ => Ok(None),
        }
    }

    pub fn wire_name(&self) -> &'static str {
        match self {
            Self::BibTex => "bibtex",
            Self::Text(_) => "text",
        }
    }

    pub fn file_ext(&self) -> &'static str {
        match self {
            Self::BibTex => "bib",
            Self::Text(_) => "txt",
        }
    }
}

/// Export scope shared by GUI / CLI / MCP.
///
/// Wire shape: `{"kind": "all"}`, `{"kind": "folder", "path": "papers/nlp",
/// "recursive": true}` or `{"kind": "paths", "paths": [...]}`. Folder and
/// paper paths are vault-relative, case-insensitive, `/`-separated — the same
/// comparison the Library view uses (`filterPapersByScope`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportSelection {
    /// The whole catalog (one row per logical paper id, matching the Library
    /// view).
    All,
    /// Papers under a vault-relative folder. `recursive` includes subfolders
    /// (default, matches the Library view); `false` keeps direct children.
    Folder {
        path: String,
        #[serde(default = "default_true")]
        recursive: bool,
    },
    /// Explicit vault-relative paper folder paths, in the given order.
    Paths { paths: Vec<String> },
}

fn default_true() -> bool {
    true
}

/// Normalize a vault-relative path for scope comparisons (lowercase,
/// `/` separators, no outer slashes) — mirrors the frontend's
/// `normalizeLibraryScope`.
fn scope_key(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_lowercase()
}

/// Whether `paper_path` is inside `scope` (recursive) — mirrors the
/// frontend's `paperInLibraryScope` prefix comparison.
fn path_in_scope(paper_path: &str, scope: &str) -> bool {
    let p = scope_key(paper_path);
    let s = scope_key(scope);
    if s.is_empty() {
        return true;
    }
    p == s || p.starts_with(&format!("{s}/"))
}

/// Parent folder of a vault-relative path in scope-key form.
fn parent_scope_key(path: &str) -> String {
    let p = scope_key(path);
    match p.rfind('/') {
        Some(i) => p[..i].to_string(),
        None => String::new(),
    }
}

/// Whether a paper path falls under a folder scope (case-insensitive;
/// `recursive` includes subfolders, otherwise direct children only).
pub fn path_in_folder_scope(paper_path: &str, folder: &str, recursive: bool) -> bool {
    if recursive {
        path_in_scope(paper_path, folder)
    } else {
        parent_scope_key(paper_path) == scope_key(folder)
    }
}

/// Resolve the selection into catalog rows, keeping the Library view's
/// dedupe rule (one row per logical id, `list_all_unique_by_id`).
pub fn resolve_selection(
    vault: &Path,
    selection: &ExportSelection,
) -> Result<Vec<PaperRecord>, AppError> {
    match selection {
        ExportSelection::All => papers::list_all_unique_by_id(vault),
        ExportSelection::Folder { path, recursive } => {
            let scope = scope_key(path);
            if scope.is_empty() {
                return Err(AppError::message("export folder path is empty"));
            }
            let rows = papers::list_all_unique_by_id(vault)?;
            Ok(rows
                .into_iter()
                .filter(|r| {
                    if *recursive {
                        path_in_scope(&r.path, &scope)
                    } else {
                        parent_scope_key(&r.path) == scope
                    }
                })
                .collect())
        }
        ExportSelection::Paths { paths } => {
            let unique = papers::list_all_unique_by_id(vault)?;
            let by_path: std::collections::HashMap<String, PaperRecord> = unique
                .into_iter()
                .map(|r| (scope_key(&r.path), r))
                .collect();
            let mut out = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for raw in paths {
                let key = scope_key(raw);
                if key.is_empty() || !seen.insert(key.clone()) {
                    continue;
                }
                if let Some(record) = by_path.get(&key) {
                    out.push(record.clone());
                } else if let Some(record) = papers::get_by_path(vault, raw)? {
                    // Explicit path whose row lost the id-dedupe tie-break:
                    // still honor the caller's explicit selection.
                    out.push(record);
                }
            }
            Ok(out)
        }
    }
}

/// One author, normalized for rendering. `literal` names (CJK or single
/// token) are never inverted into «family, initials» forms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorName {
    /// Family name; the whole name when `literal`.
    pub family: String,
    /// Given names (may be empty).
    pub given: String,
    /// Whole-name form: CJK names, corporate names, single tokens.
    pub literal: bool,
}

/// Whether the text contains CJK characters (incl. kana, hangul and CJK
/// punctuation). Drives Chinese-vs-Latin citation conventions.
pub(crate) fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(c as u32,
            0x3000..=0x30FF      // CJK punctuation, kana
            | 0x3400..=0x4DBF    // CJK ext A
            | 0x4E00..=0x9FFF    // CJK unified
            | 0xAC00..=0xD7AF    // hangul syllables
            | 0xF900..=0xFAFF    // CJK compat ideographs
            | 0xFF00..=0xFFEF    // fullwidth forms
            | 0x20000..=0x2FA1F  // CJK ext B+
        )
    })
}

/// Clean a metadata value for export: decode HTML entities (#916 — a stored
/// `&lt;` must not reach the .bib as `\&lt;`) and drop control characters
/// (newlines/tabs are kept; renderers fold them).
pub(crate) fn clean_text(raw: &str) -> String {
    let decoded = crate::features::paper::discovery::coolpapers::decode_entities(raw);
    decoded
        .chars()
        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
        .collect()
}

/// Publication year: `year` column, else the leading 4 digits of `date`.
pub(crate) fn year_of(record: &PaperRecord) -> Option<i32> {
    if let Some(y) = record.year {
        return Some(y);
    }
    let date = record.date.as_deref()?.trim();
    let digits: String = date.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits
        .parse::<i32>()
        .ok()
        .filter(|y| (1000..=9999).contains(y))
}

/// Month (1-12) when `date` carries one.
pub(crate) fn month_of(record: &PaperRecord) -> Option<u32> {
    let date = record.date.as_deref()?.trim();
    let rest = date
        .strip_prefix(&year_of(record)?.to_string())?
        .trim_start_matches('-');
    let mm: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if mm.is_empty() {
        return None;
    }
    mm.parse::<u32>().ok().filter(|m| (1..=12).contains(m))
}

/// Best external link for citations: DOI landing, arXiv abs page, else the
/// source/html/pdf URL.
pub(crate) fn export_link(record: &PaperRecord) -> Option<String> {
    if let Some(doi) = record
        .doi
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bare = doi
            .strip_prefix("https://doi.org/")
            .or_else(|| doi.strip_prefix("http://doi.org/"))
            .unwrap_or(doi);
        return Some(format!("https://doi.org/{bare}"));
    }
    if let Some(aid) = record
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bare = aid
            .trim_start_matches("arXiv:")
            .trim_start_matches("arxiv:")
            .rsplit_once('v')
            .filter(|(_, tail)| !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()))
            .map(|(head, _)| head)
            .unwrap_or(aid);
        return Some(format!("https://arxiv.org/abs/{bare}"));
    }
    ["source_url", "html_url", "pdf_url"]
        .iter()
        .filter_map(|field| match *field {
            "source_url" => record.source_url.as_deref(),
            "html_url" => record.html_url.as_deref(),
            _ => record.pdf_url.as_deref(),
        })
        .find(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
}

/// A row normalized for rendering: cleaned metadata, parsed authors,
/// classification, resolved BibTeX key and its own warnings.
pub struct PreparedEntry {
    /// Cleaned copy of the catalog row (entities decoded, control chars
    /// stripped).
    pub record: PaperRecord,
    pub authors: Vec<AuthorName>,
    /// Disambiguated BibTeX citekey (`-a`, `-b`… suffixes on conflicts).
    pub key: String,
    /// Effective Zotero item type (stored value, or derived from `paper_type`).
    pub zotero_type: String,
    /// BibTeX entry type (`article`, `inproceedings`, …).
    pub entry_type: &'static str,
    pub warnings: Vec<ExportIssueItem>,
}

/// The effective Zotero item type: stored `zotero_item_type` when present,
/// else derived from the paper kind (mirrors `paper_record_to_zotero_item`).
pub(crate) fn effective_zotero_type(record: &PaperRecord) -> String {
    if let Some(t) = record
        .zotero_item_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return t.to_string();
    }
    match record.paper_type {
        crate::features::paper::catalog::papers::PaperKind::Arxiv => "preprint".into(),
        crate::features::paper::catalog::papers::PaperKind::Html => "webpage".into(),
        _ => "journalArticle".into(),
    }
}

/// Parse the author list: structured `creators` (Zotero) win, else the
/// `authors` strings.
pub(crate) fn parse_authors(record: &PaperRecord) -> Vec<AuthorName> {
    if let Some(creators) = record
        .creators
        .as_ref()
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
    {
        let authors_only: Vec<&serde_json::Value> = creators
            .iter()
            .filter(|c| {
                c.get("creatorType")
                    .and_then(serde_json::Value::as_str)
                    .map(|t| t == "author")
                    .unwrap_or(false)
            })
            .collect();
        let pool: Vec<&serde_json::Value> = if authors_only.is_empty() {
            creators.iter().collect()
        } else {
            authors_only
        };
        let mut out = Vec::new();
        for c in pool {
            if let Some(name) = c
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(AuthorName {
                    family: clean_text(name),
                    given: String::new(),
                    literal: true,
                });
                continue;
            }
            let family = c
                .get("lastName")
                .and_then(serde_json::Value::as_str)
                .map(|s| clean_text(s.trim()))
                .unwrap_or_default();
            let given = c
                .get("firstName")
                .and_then(serde_json::Value::as_str)
                .map(|s| clean_text(s.trim()))
                .unwrap_or_default();
            if !family.is_empty() || !given.is_empty() {
                out.push(AuthorName {
                    family,
                    given,
                    literal: false,
                });
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    record
        .authors
        .iter()
        .filter_map(|raw| author_from_string(raw))
        .collect()
}

/// Parse one `authors` string. «Last, First» and «First … Last» are inverted
/// for Latin names; CJK and single-token names stay whole.
pub(crate) fn author_from_string(raw: &str) -> Option<AuthorName> {
    let s = clean_text(raw.trim());
    if s.is_empty() {
        return None;
    }
    if has_cjk(&s) {
        // 张三 / 张 三 — never force «张, 三» or initial forms.
        return Some(AuthorName {
            family: s,
            given: String::new(),
            literal: true,
        });
    }
    if let Some((family, given)) = s.split_once(',') {
        let family = family.trim();
        if family.is_empty() {
            return None;
        }
        return Some(AuthorName {
            family: family.to_string(),
            given: given.trim().to_string(),
            literal: false,
        });
    }
    let tokens: Vec<&str> = s.split_whitespace().collect();
    match tokens.len() {
        0 => None,
        1 => Some(AuthorName {
            family: tokens[0].to_string(),
            given: String::new(),
            literal: true,
        }),
        _ => {
            let family = tokens[tokens.len() - 1].to_string();
            let given = tokens[..tokens.len() - 1].join(" ");
            Some(AuthorName {
                family,
                given,
                literal: false,
            })
        }
    }
}

/// Clean all rendered metadata fields of a record in place; returns the
/// names of fields that changed (for `cleaned_field` warnings).
fn clean_record(record: &mut PaperRecord) -> Vec<String> {
    let mut changed = Vec::new();
    let clean_opt = |v: &mut Option<String>| -> bool {
        let Some(raw) = v.as_deref() else {
            return false;
        };
        let cleaned = clean_text(raw);
        if cleaned != raw {
            *v = Some(cleaned);
            true
        } else {
            false
        }
    };
    let title = clean_text(&record.title);
    if title != record.title {
        record.title = title;
        changed.push("title".into());
    }
    let mut authors_changed = false;
    for a in record.authors.iter_mut() {
        let cleaned = clean_text(a);
        if cleaned != *a {
            *a = cleaned;
            authors_changed = true;
        }
    }
    if authors_changed {
        changed.push("authors".into());
    }
    for (field, slot) in [
        ("publication", &mut record.publication),
        ("volume", &mut record.volume),
        ("issue", &mut record.issue),
        ("pages", &mut record.pages),
        ("publisher", &mut record.publisher),
        ("place", &mut record.place),
        ("series", &mut record.series),
        ("language", &mut record.language),
        ("abstract", &mut record.abstract_text),
    ] {
        if clean_opt(slot) {
            changed.push(field.into());
        }
    }
    changed
}

/// Preflight + normalize rows into renderable entries. Shared with the
/// translator path so server-exported items get the same entity decoding.
pub(crate) fn prepare_rows(rows: &[PaperRecord]) -> (Vec<PreparedEntry>, PreflightReport) {
    let mut entries: Vec<PreparedEntry> = Vec::new();
    let mut skipped: Vec<SkippedPaper> = Vec::new();

    for row in rows {
        let mut record = row.clone();
        let cleaned = clean_record(&mut record);
        let authors = parse_authors(&record);
        let title = record.title.trim();
        if title.is_empty() && authors.is_empty() {
            // Not writable into any bibliography format: no handle at all.
            skipped.push(SkippedPaper {
                path: record.path.clone(),
                title: title.to_string(),
            });
            continue;
        }
        let zotero_type = effective_zotero_type(&record);
        let entry_type = bibtex::entry_type_for(&zotero_type);
        let mut warnings: Vec<ExportIssueItem> = Vec::new();
        if let Some(fields) = preflight::missing_fields(&record, &authors, &zotero_type) {
            warnings.push(ExportIssueItem {
                path: record.path.clone(),
                title: title.to_string(),
                code: preflight::CODE_MISSING_FIELDS.into(),
                message: format!("missing {}", fields.join(", ")),
                fields,
                renamed_key: None,
                other_path: None,
            });
        }
        if bibtex::is_unknown_type(&zotero_type) {
            warnings.push(ExportIssueItem {
                path: record.path.clone(),
                title: title.to_string(),
                code: preflight::CODE_UNKNOWN_TYPE.into(),
                message: format!("unknown entry type '{}' — exported as @misc", zotero_type),
                fields: vec![zotero_type.clone()],
                renamed_key: None,
                other_path: None,
            });
        }
        if !cleaned.is_empty() {
            warnings.push(ExportIssueItem {
                path: record.path.clone(),
                title: title.to_string(),
                code: preflight::CODE_CLEANED_FIELD.into(),
                message: format!(
                    "decoded HTML entities / control chars in {}",
                    cleaned.join(", ")
                ),
                fields: cleaned,
                renamed_key: None,
                other_path: None,
            });
        }
        entries.push(PreparedEntry {
            record,
            authors,
            key: String::new(),
            zotero_type,
            entry_type,
            warnings,
        });
    }

    preflight::flag_duplicates(&mut entries);
    bibtex::assign_keys(&mut entries);

    let mut warnings: Vec<ExportIssueItem> = Vec::new();
    for e in &entries {
        warnings.extend(e.warnings.clone());
    }
    let report = PreflightReport {
        exportable: entries.len(),
        skipped,
        warnings,
    };
    (entries, report)
}

/// Locally generated export result.
pub struct GeneratedExport {
    pub content: String,
    /// Entries actually written (skipped entries excluded).
    pub count: usize,
    pub report: PreflightReport,
    pub style: Option<ExportStyle>,
}

/// Generate BibTeX or text citations offline (preflight included).
pub fn generate_local(rows: &[PaperRecord], format: LocalFormat) -> GeneratedExport {
    let (entries, report) = prepare_rows(rows);
    let (content, style) = match format {
        LocalFormat::BibTex => (bibtex::render_entries(&entries), None),
        LocalFormat::Text(style) => (citations::render_citations(&entries, style), Some(style)),
    };
    GeneratedExport {
        content,
        count: entries.len(),
        report,
        style,
    }
}

/// Default save-file name: `papers-nlp-2026-12-11.bib` for a folder,
/// `papers-selection-…` for explicit paths, `library-…` for the whole
/// catalog; text citations add the style slug (`.txt`).
pub fn default_filename(selection: &ExportSelection, format: LocalFormat) -> String {
    let stem = filename_stem(selection);
    let today = today_compact();
    match format {
        LocalFormat::BibTex => format!("{stem}-{today}.bib"),
        LocalFormat::Text(style) => format!("{stem}-{}-{today}.txt", style.as_str()),
    }
}

/// Default save-file name for translator formats (`ris`, `csljson`, …).
pub fn translator_filename(selection: &ExportSelection, format: &str) -> String {
    let ext = match format {
        "bibtex" | "biblatex" => "bib",
        "ris" | "refer" => "ris",
        "csljson" => "json",
        "csv" => "csv",
        "mods" => "xml",
        _ => "txt",
    };
    format!("{}-{}.{}", filename_stem(selection), today_compact(), ext)
}

fn filename_stem(selection: &ExportSelection) -> String {
    match selection {
        ExportSelection::All => "library".to_string(),
        ExportSelection::Folder { path, .. } => {
            let s = scope_key(path).replace('/', "-");
            let s = s.trim_matches('-').to_string();
            if s.is_empty() {
                "papers".to_string()
            } else {
                s
            }
        }
        ExportSelection::Paths { .. } => "papers-selection".to_string(),
    }
}

fn today_compact() -> String {
    crate::time::now_rfc3339_millis()
        .chars()
        .take(10)
        .collect::<String>()
}

/// Error message when a selection resolves to zero rows. The `All` wording
/// is the long-standing whole-library message.
pub fn empty_selection_message(selection: &ExportSelection) -> String {
    match selection {
        ExportSelection::All => "library is empty — nothing to export".to_string(),
        ExportSelection::Folder { path, .. } => {
            format!("no papers under folder '{path}' — nothing to export")
        }
        ExportSelection::Paths { .. } => "no selected papers to export".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(path: &str, title: &str, id: &str) -> PaperRecord {
        PaperRecord::local_pdf(id.to_string(), title.to_string()).at_path(path)
    }

    fn seed(vault: &Path, rows: Vec<PaperRecord>) {
        for r in rows {
            std::fs::create_dir_all(vault.join(&r.path)).unwrap();
            papers::upsert_paper(vault, &r).unwrap();
        }
    }

    #[test]
    fn folder_scope_is_recursive_and_case_insensitive() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        seed(
            vault,
            vec![
                record("papers/NLP/attention", "Attention", "attention"),
                record("papers/NLP/sub/bert", "BERT", "bert"),
                record("papers/other/gpt", "GPT", "gpt"),
                record("notes/ignored", "Not a paper", "note1"),
            ],
        );
        let rows = resolve_selection(
            vault,
            &ExportSelection::Folder {
                path: "papers/nlp".into(),
                recursive: true,
            },
        )
        .unwrap();
        let mut titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
        titles.sort();
        assert_eq!(titles, vec!["Attention", "BERT"]);
    }

    #[test]
    fn folder_scope_flat_keeps_direct_children_only() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        seed(
            vault,
            vec![
                record("papers/nlp/attention", "Attention", "attention"),
                record("papers/nlp/sub/bert", "BERT", "bert"),
                record("papers/gpt", "GPT", "gpt"),
            ],
        );
        let rows = resolve_selection(
            vault,
            &ExportSelection::Folder {
                path: "papers/nlp".into(),
                recursive: false,
            },
        )
        .unwrap();
        let titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
        assert_eq!(titles, vec!["Attention"]);
    }

    #[test]
    fn paths_selection_keeps_order_and_skips_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        seed(
            vault,
            vec![
                record("papers/a", "A", "a"),
                record("papers/b", "B", "b"),
                record("papers/c", "C", "c"),
            ],
        );
        let rows = resolve_selection(
            vault,
            &ExportSelection::Paths {
                paths: vec![
                    "papers/c".into(),
                    "papers/missing".into(),
                    "Papers/A".into(),
                ],
            },
        )
        .unwrap();
        let titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
        assert_eq!(titles, vec!["C", "A"]);
    }

    #[test]
    fn all_selection_dedupes_by_id_like_the_library_view() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        // Two scholarly rows with the same logical id: one row survives, like
        // `list_all_unique_by_id` in the Library table. (Local-PDF ids are
        // deliberately exempt from that dedupe.)
        let mut older = record("papers/old", "Older copy", "same-id");
        older.paper_type = crate::features::paper::catalog::papers::PaperKind::Doi;
        older.doi = Some("10.1/x".into());
        older.updated_at = "2020-01-01T00:00:00.000Z".into();
        let mut newer = record("papers/new", "Newer copy", "same-id");
        newer.paper_type = crate::features::paper::catalog::papers::PaperKind::Doi;
        newer.doi = Some("10.1/x".into());
        newer.updated_at = "2024-01-01T00:00:00.000Z".into();
        std::fs::create_dir_all(vault.join("papers/old")).unwrap();
        std::fs::create_dir_all(vault.join("papers/new")).unwrap();
        papers::upsert_paper(vault, &older).unwrap();
        papers::upsert_paper(vault, &newer).unwrap();
        papers::upsert_paper(vault, &record("papers/only", "Only", "only")).unwrap();

        let rows = resolve_selection(vault, &ExportSelection::All).unwrap();
        let mut titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
        titles.sort();
        assert_eq!(titles, vec!["Newer copy", "Only"]);
    }

    #[test]
    fn empty_folder_scope_message_is_scoped() {
        assert_eq!(
            empty_selection_message(&ExportSelection::All),
            "library is empty — nothing to export"
        );
        assert_eq!(
            empty_selection_message(&ExportSelection::Folder {
                path: "papers/nlp".into(),
                recursive: true
            }),
            "no papers under folder 'papers/nlp' — nothing to export"
        );
    }

    #[test]
    fn parses_authors_from_creators_and_strings() {
        let mut r = record("papers/x", "T", "x");
        r.creators = Some(serde_json::json!([
            {"creatorType": "editor", "lastName": "Editor", "firstName": "Ed"},
            {"creatorType": "author", "lastName": "Vaswani", "firstName": "Ashish"},
            {"creatorType": "author", "name": "DeepMind Collective"},
        ]));
        let authors = parse_authors(&r);
        assert_eq!(authors.len(), 2);
        assert_eq!(authors[0].family, "Vaswani");
        assert_eq!(authors[0].given, "Ashish");
        assert!(authors[1].literal);
        assert_eq!(authors[1].family, "DeepMind Collective");

        // String fallback: "Last, First", single token, CJK literal.
        assert_eq!(
            author_from_string("Shazeer, Noam").unwrap().family,
            "Shazeer"
        );
        assert!(author_from_string("Plato").unwrap().literal);
        assert_eq!(author_from_string("张三").unwrap().family, "张三");
        assert_eq!(
            author_from_string("Noam Shazeer").unwrap().family,
            "Shazeer"
        );
    }

    #[test]
    fn month_and_year_fall_back_to_date() {
        let mut r = record("papers/x", "T", "x");
        r.date = Some("2023-05-17".into());
        assert_eq!(year_of(&r), Some(2023));
        assert_eq!(month_of(&r), Some(5));
        r.date = Some("2023".into());
        assert_eq!(month_of(&r), None);
        r.date = None;
        r.year = Some(1999);
        assert_eq!(year_of(&r), Some(1999));
    }

    #[test]
    fn local_format_parses_and_rejects_bad_style() {
        assert_eq!(
            LocalFormat::parse("bibtex", None).unwrap(),
            Some(LocalFormat::BibTex)
        );
        assert_eq!(
            LocalFormat::parse(" text ", Some("gbt7714")).unwrap(),
            Some(LocalFormat::Text(ExportStyle::Gbt7714))
        );
        // Translator formats are not local (caller falls through).
        assert_eq!(LocalFormat::parse("ris", None).unwrap(), None);
        // Default style is APA.
        assert_eq!(
            LocalFormat::parse("text", None).unwrap(),
            Some(LocalFormat::Text(ExportStyle::Apa))
        );
        let err = LocalFormat::parse("text", Some("ieee")).unwrap_err();
        assert!(err.to_string().contains("unsupported citation style"));
    }
}
