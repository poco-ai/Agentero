//! Paper import: identifier lookup, Translator, Zotero migrate, local PDF, PAPER.md parse.

pub mod auto_ingest;
pub mod chat_extract;
pub mod paper_import;
pub mod preparation;
pub mod sources;
// `parse` (liteparse worker) is excluded on mobile targets, gate the alias too.
pub use crate::features::paper::analyze::parse as pdf_parse;

mod alias;
pub mod api_mapper;
pub(crate) mod article;
pub mod page_snapshot;
pub mod webpage;
pub use crate::features::scholar_api::identifiers::doi_slug;
pub use api_mapper::{api_paper_to_meta, enrich_remote_urls, map_zotero_item_to_record};

pub mod code_repo;
pub mod download;
pub mod institution_proxy;
pub mod openreview;
pub mod recognize;
pub mod remote_ops;
pub mod search_router;
pub mod skill;
pub mod web_verify;

pub use crate::features::paper::capabilities::{has_local_pdf, has_local_tex};
pub use download::{
    download_paper_assets, download_paper_assets_with_progress, ensure_paper_assets,
    ensure_paper_assets_with_cookies, ensure_paper_assets_with_progress, AssetDownloadResult,
    AssetProgressContext, OpenReviewPdfIssue,
};
// Stable top-level API for the desktop connector (`integration/connector`) and
// remote import bridge: commit pipeline entry point, policies, and the
// read-only scholarly identity matcher. Consumers must not reach into
// `paper_import` internals.
pub use paper_import::{
    find_existing_paper, paper_commit, AssetsPolicy, CommitStatus, DedupePolicy, PaperCommitOptions,
};
pub use preparation::{
    plan_after_assets, plan_after_merged_pdf, skipped_preparation_line, PreparationPlan,
    PreparationStep,
};
pub use skill::{
    discard_skill_discovery, discover_skill_source, install_discovered_skills, SkillCandidate,
    SkillDiscovery, SkillImportResult, SkillSource,
};

// Stable top-level API for the remote import bridge (`remote/import_bridge.rs`)
// and the Zotero feature (`features/zotero/io.rs`). Other features must depend
// on these re-exports, not reach into the `search_router` / `parse` / `map` internals.
pub use crate::features::scholar_api::identifiers::{extract_arxiv_id, strip_arxiv_version};
pub use search_router::{
    extract_primary_identifier, needs_s2_venue_enrichment, preflight_identifier_batch,
    resolve_search_queries, search_papers, search_papers_with_options, PaperSearchCandidate,
    PaperSearchGroup, SkillBatchMode,
};
// pdf_parse surface consumed by other features (layout_remote compares the
// cancellation message).
pub use pdf_parse::CANCELLED_MESSAGE;

pub use crate::app_handle::AppHandle;
use crate::error::AppError;
use crate::features::catalog::{
    papers::{self, PaperKind, PaperRecord},
    CapsCache,
};
use crate::features::import::download::AssetDownloadProgress;
use crate::features::paper::publication::PaperTarget;
use crate::features::scholar_api::sources::translator::TranslatorApi;
use crate::features::scholar_api::traits::BibliographySource;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

/// Default Translator Runtime base URL (hosted service).
/// Desktop callers use this fixed endpoint; CLI / remote calls may override via
/// `LookupImportArgs.translator_base_url`.
pub const DEFAULT_TRANSLATOR_BASE_URL: &str = "https://translation-server.agentero.app";

pub fn check_task_not_cancelled(task_id: Option<&str>) -> Result<(), AppError> {
    if task_id.is_some_and(is_task_cancelled) {
        return Err(AppError::message("background task cancelled"));
    }
    Ok(())
}

pub fn is_task_cancelled(task_id: &str) -> bool {
    crate::cancel::is_cancelled(task_id)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupImportArgs {
    pub vault_path: String,
    /// Vault-relative parent, e.g. `papers` or `papers/nlp`.
    pub parent_dir: String,
    pub text: String,
    /// Optional override; empty → [`DEFAULT_TRANSLATOR_BASE_URL`].
    #[serde(default)]
    pub translator_base_url: Option<String>,
    /// JobCenter job id (task id) for byte-level `job:progress` events.
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperDownloadAssetsArgs {
    pub vault_path: String,
    /// Vault-relative paper folder, e.g. `papers/1706.03762`.
    pub path: String,
    /// JobCenter job id (task id) for byte-level `job:progress` events.
    #[serde(default)]
    pub task_id: Option<String>,
}

/// Bibliography file (BibTeX / RIS / …) import via Translator `/import`.
/// Consumed by `features/zotero` (`import_catalog`) and the remote bridge.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperImportArgs {
    pub vault_path: String,
    /// Vault-relative parent, e.g. `papers`.
    #[serde(default)]
    pub parent_dir: Option<String>,
    /// Raw file contents (BibTeX, RIS, …).
    pub content: String,
    #[serde(default)]
    pub translator_base_url: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperImportResult {
    pub imported: usize,
    pub skipped: usize,
    pub paths: Vec<String>,
    pub titles: Vec<String>,
    pub errors: Vec<String>,
}

/// Per-file overrides when importing a local PDF (metadata confirm dialog).
#[derive(Debug, Deserialize, Clone, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalPdfImportEntry {
    pub file_path: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub authors: Option<Vec<String>>,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    /// Structured fields fetched via identifier resolution in the dialog
    /// (publication/volume/issue/pages/abstract/…). Applied only when present.
    #[serde(default)]
    pub extra: Option<LocalPdfExtraMeta>,
}

/// Non-editable structured metadata carried from the confirm dialog's
/// identifier fetch into the catalog row.
#[derive(Debug, Deserialize, Clone, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalPdfExtraMeta {
    #[serde(default)]
    pub publication: Option<String>,
    #[serde(default)]
    pub volume: Option<String>,
    #[serde(default)]
    pub issue: Option<String>,
    #[serde(default)]
    pub pages: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub issn: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(rename = "abstract", default)]
    pub abstract_text: Option<String>,
}

/// Stage a dropped PDF (path-less WKWebView drop) into `~/.agentero/import-tmp/`.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StageImportFileArgs {
    /// Original filename (used for stem + safe on-disk name).
    pub file_name: String,
    /// Standard base64 of PDF bytes (no `data:` prefix).
    pub content_base64: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StageImportFileResult {
    /// Absolute path written on disk.
    pub path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalPdfArgs {
    pub vault_path: String,
    /// Vault-relative parent, e.g. `papers` or `papers/nlp`.
    pub parent_dir: String,
    /// Absolute paths to local PDF files (picker). Ignored when `entries` is non-empty.
    #[serde(default)]
    pub file_paths: Vec<String>,
    /// Preferred: path + optional title/authors/year/identifiers from the confirm dialog.
    #[serde(default)]
    pub entries: Vec<LocalPdfImportEntry>,
    /// JobCenter job id (task id) for parse-phase `job:progress` events.
    #[serde(default)]
    pub task_id: Option<String>,
    /// Whether to run metadata recognition synchronously before committing the paper.
    #[serde(default)]
    pub recognize_sync: bool,
    /// Optional Translator service URL used for identifier resolution.
    #[serde(default)]
    pub translator_base_url: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalPdfResult {
    /// One entry per successfully imported PDF.
    pub papers: Vec<LookupImportResult>,
    /// `"<file>: <reason>"` for each file that failed to import.
    #[serde(default)]
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LookupImportResult {
    pub paper_dir: String,
    pub path: String,
    pub id: String,
    pub title: String,
    pub used_translator: bool,
    pub translator_base_url: String,
    /// Whether local PDF was present after import download attempt.
    #[serde(default)]
    pub pdf: bool,
    /// Whether local TeX was present after import download attempt.
    #[serde(default)]
    pub tex: bool,
    /// Whether PAPER.md was written (no-TeX liteparse path).
    #[serde(default)]
    pub paper_md: bool,
    /// Download / parse messages (for UI warnings).
    #[serde(default)]
    pub asset_messages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub openreview_pdf_issue: Option<OpenReviewPdfIssue>,
    /// `Deduped` when the paper already existed and (for local PDFs) the PDF
    /// was merged into the existing entry instead of creating a duplicate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<paper_import::CommitStatus>,
    /// Local PDF imported with placeholder metadata; a RecognizeMetadata job
    /// is resolving real metadata in the background (and will rename the
    /// folder to the canonical id). The frontend must not enqueue its own
    /// layout analysis — the runner owns the follow-ups.
    #[serde(default)]
    pub recognize_pending: bool,
    /// Host-side follow-up plan. Not part of the IPC payload: desktop
    /// commands enqueue from it and return the previous JSON shape.
    #[serde(skip)]
    #[specta(skip)]
    pub preparation: PreparationPlan,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LookupImportBatchArgs {
    pub vault_path: String,
    pub parent_dir: String,
    pub texts: Vec<String>,
    #[serde(default)]
    pub translator_base_url: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    /// Max concurrent imports; 0 or 1 means sequential.
    #[serde(default)]
    pub concurrency: Option<usize>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkippedImport {
    pub raw: String,
    pub kind: String,
    pub value: String,
    pub reason: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LookupImportBatchResult {
    pub imported: Vec<LookupImportResult>,
    #[serde(default)]
    pub skills: Vec<SkillImportResult>,
    #[serde(default)]
    pub skill_candidates: Vec<SkillDiscovery>,
    /// Free-text inputs resolved to importable candidates awaiting user choice.
    #[serde(default)]
    pub search_candidates: Vec<PaperSearchGroup>,
    #[serde(default)]
    pub skipped: Vec<SkippedImport>,
    #[serde(default)]
    pub errors: Vec<String>,
}

pub async fn import_by_identifier(args: LookupImportArgs) -> Result<LookupImportResult, AppError> {
    // Headless entry (CLI): no settings store wiring, keep the default shell.
    import_by_identifier_with_progress(args, None, None, NoteShellMode::Standard).await
}

pub async fn import_by_identifier_with_progress(
    args: LookupImportArgs,
    app: Option<&AppHandle>,
    cache: Option<&CapsCache>,
    note_mode: NoteShellMode,
) -> Result<LookupImportResult, AppError> {
    use crate::features::import::paper_import::{
        paper_commit, AssetsPolicy, DedupePolicy, PaperCommitOptions,
    };

    let vault = crate::fs::resolve_vault(&args.vault_path)?;

    let base = translator_base(args.translator_base_url.as_deref());

    let text = args.text.trim();
    if text.is_empty() {
        return Err(AppError::message("identifier text is empty"));
    }

    check_task_not_cancelled(args.task_id.as_deref())?;
    let resolved = resolve_metadata(text, &base, args.task_id.as_deref()).await?;
    check_task_not_cancelled(args.task_id.as_deref())?;

    let ResolvedMetadata {
        record: meta,
        used_translator,
        notices,
        page_snapshot: snapshot_plan,
    } = resolved;

    let commit = paper_commit(
        meta,
        PaperCommitOptions {
            vault: &vault,
            parent_dir: &args.parent_dir,
            dedupe: DedupePolicy::ByIdentifiers,
            assets: AssetsPolicy::SyncDownload {
                cookies: None,
                progress: AssetProgressContext {
                    app,
                    task_id: args.task_id.as_deref(),
                },
            },
            translate_abstract: true,
            note_mode,
            fresh_timestamps: false,
            cache,
            app,
            defer_parse_jobs: false,
        },
    )
    .await?;
    check_task_not_cancelled(args.task_id.as_deref())?;
    let is_openreview = sources::openreview::forum_url(text).is_some();
    if commit.status == paper_import::CommitStatus::Deduped && commit.pdf && is_openreview {
        let pdf = crate::features::paper::capabilities::probe_paper_caps(&vault.join(&commit.path))
            .pdf_path;
        webpage::fill_openreview_metadata(
            &vault,
            &commit.path,
            pdf.as_deref(),
            args.task_id.as_deref(),
        )
        .await;
    }
    // A webpage entry is only "readable offline" once its snapshot exists;
    // dedupe of an older URL-only entry repairs it here.
    let snapshot_written =
        apply_page_snapshot(&vault, &commit.path, &commit.title, snapshot_plan, cache).await;

    let title = if is_openreview {
        papers::get_by_path(&vault, &commit.path)
            .ok()
            .flatten()
            .map(|paper| paper.title)
            .unwrap_or(commit.title)
    } else {
        commit.title
    };
    Ok(LookupImportResult {
        paper_dir: commit.paper_dir,
        path: commit.path,
        id: commit.id,
        title,
        used_translator,
        translator_base_url: base,
        pdf: commit.pdf,
        tex: commit.tex,
        paper_md: commit.paper_md || snapshot_written,
        asset_messages: {
            let mut messages = commit.asset_messages;
            messages.extend(notices);
            messages
        },
        openreview_pdf_issue: commit.openreview_pdf_issue,
        status: Some(commit.status),
        recognize_pending: false,
        preparation: commit.preparation,
    })
}

/// Re-fetch the readable page snapshot of one webpage entry, replacing
/// `webpage.html` and `PAPER.md` in its folder.
///
/// This is the retry path for entries imported while the origin was
/// unreachable (a bare URL in the library) or for pages whose body has since
/// changed. Errors are user-visible: the caller reports them.
pub async fn recapture_webpage_snapshot(
    vault: &Path,
    paper_rel: &str,
    cache: Option<&CapsCache>,
) -> Result<u64, AppError> {
    let record = papers::get_by_path(vault, paper_rel)?
        .ok_or_else(|| AppError::message("paper not found"))?;
    if record.paper_type != PaperKind::Html {
        return Err(AppError::domain(
            "not_webpage",
            "only webpage entries store a page snapshot",
        ));
    }
    let url = webpage::page_snapshot_url(&record).ok_or_else(|| {
        AppError::domain("webpage_url_missing", "webpage entry has no source URL")
    })?;
    let bytes =
        page_snapshot::fetch_and_write(&vault.join(&record.path), &url, &record.title).await?;
    if let Some(cache) = cache {
        cache.invalidate(vault, &record.path);
    }
    Ok(bytes)
}

/// Batch import multiple identifiers with deduplication.
/// Progress events are emitted under the same `task_id` so the frontend sees
/// a single background task for the whole batch.
pub async fn import_by_identifier_batch(
    args: LookupImportBatchArgs,
    app: Option<&AppHandle>,
    cache: Option<&CapsCache>,
    note_mode: NoteShellMode,
) -> Result<LookupImportBatchResult, AppError> {
    let vault = crate::fs::resolve_vault(&args.vault_path)?;

    let skills: Vec<SkillImportResult> = Vec::new();
    let mut skill_candidates: Vec<SkillDiscovery> = Vec::new();
    let mut preflight = search_router::preflight_identifier_batch(
        &args.texts,
        &vault,
        search_router::SkillBatchMode::Collect,
        false,
    );

    for pending in &preflight.skills {
        match discover_skill_source(&vault, &pending.source, app, args.task_id.as_deref()).await {
            Ok(discovery) => skill_candidates.push(discovery),
            Err(e) => preflight.errors.push(format!("{}: {e}", pending.raw)),
        }
    }

    let search_candidates = resolve_search_queries(
        &preflight.queries,
        &mut preflight.errors,
        args.task_id.as_deref(),
    )
    .await;

    let to_import: Vec<(String, LookupImportArgs)> = preflight
        .papers
        .into_iter()
        .map(|pending| {
            let raw = pending.raw;
            (
                raw.clone(),
                LookupImportArgs {
                    vault_path: args.vault_path.clone(),
                    parent_dir: args.parent_dir.clone(),
                    text: raw,
                    translator_base_url: args.translator_base_url.clone(),
                    task_id: args.task_id.clone(),
                },
            )
        })
        .collect();
    let skipped = preflight.skipped;
    let mut errors = preflight.errors;

    let total = to_import.len();
    if total == 0 {
        return Ok(LookupImportBatchResult {
            imported: Vec::new(),
            skills,
            skill_candidates,
            search_candidates,
            skipped,
            errors,
        });
    }

    // Phase 2: run imports with a concurrency limit and emit count progress.
    let concurrency = args.concurrency.unwrap_or(5).max(1);
    let imported = Arc::new(Mutex::new(Vec::new()));
    let counter = Arc::new(AtomicUsize::new(0));

    let stream = futures_util::stream::iter(to_import.into_iter().map(|(raw, single)| {
        let imported = imported.clone();
        let counter = counter.clone();
        let task_id = args.task_id.clone();
        async move {
            let result = import_by_identifier_with_progress(single, app, cache, note_mode).await;
            let done = counter.fetch_add(1, Ordering::SeqCst) + 1;
            emit_batch_progress(app, task_id.as_deref(), done, total);
            match result {
                Ok(r) => {
                    imported.lock().await.push(r);
                    Ok(())
                }
                Err(e) => Err(format!("{raw}: {e}")),
            }
        }
    }));

    let import_errors: Vec<String> = stream
        .buffer_unordered(concurrency)
        .filter_map(|r| async { r.err() })
        .collect()
        .await;

    errors.extend(import_errors);

    let imported = Arc::try_unwrap(imported)
        .expect("all import futures finished")
        .into_inner();

    Ok(LookupImportBatchResult {
        imported,
        skills,
        skill_candidates,
        search_candidates,
        skipped,
        errors,
    })
}

fn emit_batch_progress(
    app: Option<&AppHandle>,
    task_id: Option<&str>,
    current: usize,
    total: usize,
) {
    let (Some(app), Some(task_id)) = (app, task_id) else {
        return;
    };
    let progress = ((current as f64 / total.max(1) as f64) * 100.0).round() as u8;
    app.emit(crate::app_handle::HostEvent::JobProgress(
        AssetDownloadProgress {
            task_id: task_id.to_string(),
            phase: "import".to_string(),
            downloaded_bytes: 0,
            total_bytes: None,
            progress: Some(progress),
            current_count: Some(current),
            total_count: Some(total),
        },
    ));
}

/// Host scratch directory for path-less OS drops: `<home>/.agentero/import-tmp`.
fn import_staging_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".agentero").join("import-tmp"))
}

/// `true` when `path` lives inside the Host drop staging directory.
fn is_import_staging_path(path: &Path, staging_dir: &Path) -> bool {
    path.starts_with(staging_dir)
}

/// Strip the [`stage_import_file`] stamp `<13-digit millis>-<8 hex>-` from a
/// staged drop's file stem. Only the exact stamp is removed, so ordinary local
/// filenames (arXiv ids, DOIs, user PDFs) always pass through unchanged.
fn strip_staged_drop_prefix(stem: &str) -> &str {
    const STAMP_LEN: usize = 13 + 1 + 8 + 1;
    let bytes = stem.as_bytes();
    // Exact stamp with nothing after it: keep the stem, there is no name left.
    if bytes.len() <= STAMP_LEN {
        return stem;
    }
    let digits_ok = bytes[..13].iter().all(u8::is_ascii_digit);
    let hex_ok = bytes[14..22]
        .iter()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b));
    if digits_ok && bytes[13] == b'-' && hex_ok && bytes[22] == b'-' {
        &stem[STAMP_LEN..]
    } else {
        stem
    }
}

/// File stem to derive user-facing title/id from. Path-less drops are staged on
/// disk as `<stamp>-<name>`; the Host stamp must never reach paper metadata
/// (#801). `staging_dir` is injected via [`import_staging_dir`] so the decision
/// stays pure and unit-testable.
fn import_metadata_stem<'a>(path: &'a Path, staging_dir: Option<&Path>) -> &'a str {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("paper");
    match staging_dir {
        Some(dir) if is_import_staging_path(path, dir) => strip_staged_drop_prefix(stem),
        _ => stem,
    }
}

/// Write drop payload bytes to `~/.agentero/import-tmp/<stamp>-<name>` and return the path.
/// Used when the webview cannot expose `File.path` (typical on macOS WKWebView).
pub fn stage_import_file(args: StageImportFileArgs) -> Result<StageImportFileResult, AppError> {
    use base64::Engine;

    let raw_name = args.file_name.trim();
    let name = if raw_name.is_empty() {
        "drop.pdf".to_string()
    } else {
        raw_name
            .chars()
            .map(|c| if c == '/' || c == '\\' { '_' } else { c })
            .collect::<String>()
    };
    if !name.to_ascii_lowercase().ends_with(".pdf") {
        return Err(AppError::message("not a PDF file"));
    }

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(args.content_base64.trim())
        .map_err(|e| AppError::message(format!("invalid base64: {e}")))?;
    if bytes.is_empty() {
        return Err(AppError::message("empty file"));
    }
    // Soft cap ~80MB — UI import is for papers, not bulk archives.
    if bytes.len() > 80 * 1024 * 1024 {
        return Err(AppError::message("file too large to stage (max 80MB)"));
    }

    let dir =
        import_staging_dir().ok_or_else(|| AppError::message("cannot resolve home directory"))?;
    fs::create_dir_all(&dir)?;
    let stamp = format!(
        "{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let dest = dir.join(format!("{stamp}-{name}"));
    fs::write(&dest, bytes)?;
    Ok(StageImportFileResult {
        path: dest.to_string_lossy().to_string(),
    })
}

/// Import one or more local PDF files as paper folders (copy + catalog + liteparse).
/// Filename-derived title/id by default; optional per-file metadata overrides.
/// Each PDF becomes `{parent}/{slug}/{slug}.pdf`.
pub async fn import_local_pdfs(
    args: ImportLocalPdfArgs,
    app: Option<&AppHandle>,
    cache: Option<&CapsCache>,
    note_mode: NoteShellMode,
) -> Result<ImportLocalPdfResult, AppError> {
    let vault = crate::fs::resolve_vault(&args.vault_path)?;
    let parent_rel = normalize_parent_dir(&args.parent_dir)?;

    let task_id = args.task_id.clone();
    let recognize_sync = args.recognize_sync;
    let translator_base_url = translator_base(args.translator_base_url.as_deref());
    let entries = dedupe_local_pdf_entries(args.into_entries());

    let mut papers_out = Vec::new();
    let mut errors = Vec::new();
    for entry in &entries {
        if task_id.as_deref().is_some_and(is_task_cancelled) {
            break;
        }
        match import_one_local_pdf(
            &vault,
            &parent_rel,
            entry,
            &ImportLocalPdfContext {
                task_id: task_id.as_deref(),
                app,
                cache,
                note_mode,
                recognize_sync,
                translator_base_url: &translator_base_url,
            },
        )
        .await
        {
            Ok(r) => papers_out.push(r),
            Err(e) => {
                let name = Path::new(entry.file_path.trim())
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(entry.file_path.as_str());
                errors.push(format!("{name}: {e}"));
            }
        }
    }
    // All failed → surface as an error; partial success returns per-file errors.
    if papers_out.is_empty() && !errors.is_empty() {
        return Err(AppError::message(errors.join("; ")));
    }
    Ok(ImportLocalPdfResult {
        papers: papers_out,
        errors,
    })
}

impl ImportLocalPdfArgs {
    pub fn into_entries(self) -> Vec<LocalPdfImportEntry> {
        if !self.entries.is_empty() {
            self.entries
        } else {
            self.file_paths
                .into_iter()
                .map(|file_path| LocalPdfImportEntry {
                    file_path,
                    title: None,
                    authors: None,
                    year: None,
                    doi: None,
                    arxiv_id: None,
                    extra: None,
                })
                .collect()
        }
    }
}

impl LocalPdfImportEntry {
    pub fn pdf_path(&self) -> Result<PathBuf, AppError> {
        let src = PathBuf::from(self.file_path.trim());
        if !src.is_file() {
            return Err(AppError::message("file not found"));
        }
        let is_pdf = src
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
        if !is_pdf {
            return Err(AppError::message("not a PDF file"));
        }

        Ok(src)
    }

    pub fn title_and_id(&self, stem: &str) -> (String, String) {
        let title = self
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| title_from_stem(stem));
        let base_id = self
            .arxiv_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(slug_from_stem)
            .or_else(|| {
                self.doi
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(doi_slug)
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| slug_from_stem(stem));
        (title, base_id)
    }
}

/// Drop repeated source files (same path spelled with `\` vs `/`, or Windows
/// case variants) so one drop/pick never commits the same PDF twice.
fn dedupe_local_pdf_entries(entries: Vec<LocalPdfImportEntry>) -> Vec<LocalPdfImportEntry> {
    let mut seen = std::collections::HashSet::new();
    entries
        .into_iter()
        .filter(|e| {
            let mut key = e.file_path.trim().replace('\\', "/");
            if cfg!(windows) {
                key = key.to_lowercase();
            }
            seen.insert(key)
        })
        .collect()
}

/// Shared per-import context threaded into `import_one_local_pdf`.
struct ImportLocalPdfContext<'a> {
    task_id: Option<&'a str>,
    app: Option<&'a AppHandle>,
    cache: Option<&'a CapsCache>,
    note_mode: NoteShellMode,
    recognize_sync: bool,
    translator_base_url: &'a str,
}

async fn import_one_local_pdf(
    vault: &Path,
    parent_rel: &str,
    entry: &LocalPdfImportEntry,
    ctx: &ImportLocalPdfContext<'_>,
) -> Result<LookupImportResult, AppError> {
    use crate::features::import::paper_import::{
        paper_commit, AssetsPolicy, CommitStatus, DedupePolicy, PaperCommitOptions,
    };

    let src = entry.pdf_path()?;

    // Path-less drops are staged as `<import-tmp>/<stamp>-<name>`; never derive
    // the paper title/id from the Host stamp (#801).
    let stem = import_metadata_stem(&src, import_staging_dir().as_deref());
    let (mut title, mut base_id) = entry.title_and_id(stem);

    let dialog_meta = entry.title.is_some()
        || entry.doi.is_some()
        || entry.arxiv_id.is_some()
        || entry.extra.is_some();

    let sync_probe = if ctx.recognize_sync && !dialog_meta {
        let probe = recognize::recognize_and_resolve(
            &src,
            ctx.translator_base_url,
            ctx.task_id,
            Some(&title),
        )
        .await;
        check_task_not_cancelled(ctx.task_id)?;
        if let Some(canon) = recognize::canonical_base_id(&probe) {
            base_id = canon;
        }
        if let Some(t) = probe.title.as_deref().filter(|t| !t.trim().is_empty()) {
            title = t.trim().to_string();
        }
        Some(probe)
    } else {
        None
    };

    // The desktop picker/drop can finish recognition in a background job.
    // Headless callers that skip synchronous recognition keep filename-derived
    // metadata and the ordinary local preparation plan.
    let recognize_deferred = !dialog_meta && !ctx.recognize_sync && ctx.app.is_some();
    let mut meta = PaperRecord::local_pdf(base_id, title);
    if let Some(probe) = &sync_probe {
        let meta_source = match probe.status.as_str() {
            "ok" => {
                if probe.source.is_empty() {
                    "recognize"
                } else {
                    &probe.source
                }
            }
            "title" => "recognize",
            _ => "local-unresolved",
        };
        recognize::apply_probe_fields(&mut meta, probe, meta_source);
    }
    if let Some(authors) = &entry.authors {
        meta.authors = authors
            .iter()
            .map(|a| a.trim())
            .filter(|a| !a.is_empty())
            .map(|a| a.to_string())
            .collect();
    }
    if let Some(year) = entry.year {
        meta.year = Some(year);
    }
    // Dialog-provided identifiers and fetched fields win over recognition
    // and filename defaults; the user confirmed them, so mark the row manual.
    let mut has_dialog_meta = false;
    if let Some(doi) = entry
        .doi
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta.doi = Some(doi.to_string());
        has_dialog_meta = true;
    }
    if let Some(arxiv) = entry
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta.arxiv_id = Some(arxiv.to_string());
        has_dialog_meta = true;
    }
    if let Some(extra) = &entry.extra {
        if extra.publication.is_some()
            || extra.volume.is_some()
            || extra.issue.is_some()
            || extra.pages.is_some()
            || extra.abstract_text.is_some()
        {
            has_dialog_meta = true;
        }
        meta.publication = extra.publication.clone().filter(|s| !s.trim().is_empty());
        meta.volume = extra.volume.clone().filter(|s| !s.trim().is_empty());
        meta.issue = extra.issue.clone().filter(|s| !s.trim().is_empty());
        meta.pages = extra.pages.clone().filter(|s| !s.trim().is_empty());
        meta.publisher = extra.publisher.clone().filter(|s| !s.trim().is_empty());
        meta.issn = extra.issn.clone().filter(|s| !s.trim().is_empty());
        meta.language = extra.language.clone().filter(|s| !s.trim().is_empty());
        let (date, parsed_year) =
            crate::features::paper::date::PublicationDate::normalize_raw(extra.date.as_deref());
        if let Some(date) = date {
            meta.date = Some(date);
            if meta.year.is_none() {
                meta.year = parsed_year;
            }
        }
        meta.abstract_text = extra.abstract_text.clone().filter(|s| !s.trim().is_empty());
    }
    if has_dialog_meta {
        meta.meta_source = Some("manual".into());
    }

    let progress = AssetProgressContext {
        app: ctx.app,
        task_id: ctx.task_id,
    };
    let commit = paper_commit(
        meta,
        PaperCommitOptions {
            vault,
            parent_dir: parent_rel,
            dedupe: DedupePolicy::ByIdentifiers,
            assets: AssetsPolicy::CopyPdf {
                src: &src,
                progress,
            },
            translate_abstract: true,
            note_mode: ctx.note_mode,
            fresh_timestamps: false,
            cache: ctx.cache,
            app: ctx.app,
            // Parse/refs/layout follow-ups are orchestrated by the
            // RecognizeMetadata runner once the final path is known.
            defer_parse_jobs: recognize_deferred,
        },
    )
    .await?;

    let recognize_pending = recognize_deferred && commit.status == CommitStatus::Created;
    let mut preparation = commit.preparation;
    if recognize_pending {
        preparation
            .steps
            .push(preparation::PreparationStep::RecognizeMetadata);
    }

    let used_translator = sync_probe
        .as_ref()
        .map(|p| p.source == "translator")
        .unwrap_or(false);

    Ok(LookupImportResult {
        paper_dir: commit.paper_dir,
        path: commit.path,
        id: commit.id,
        title: commit.title,
        used_translator,
        translator_base_url: ctx.translator_base_url.to_owned(),
        pdf: commit.pdf,
        tex: commit.tex,
        paper_md: commit.paper_md,
        asset_messages: commit.asset_messages,
        openreview_pdf_issue: commit.openreview_pdf_issue,
        status: Some(commit.status),
        recognize_pending,
        preparation,
    })
}

/// Strip a trailing `.pdf` / `.PDF` extension (case-sensitive pair) from a
/// filename-derived title or heading, so placeholders like `paper.pdf` compare
/// equal to `paper`.
pub fn strip_pdf_ext(s: &str) -> &str {
    let trimmed = s.trim();
    if let Some(rest) = trimmed
        .strip_suffix(".pdf")
        .or_else(|| trimmed.strip_suffix(".PDF"))
    {
        rest.trim()
    } else {
        trimmed
    }
}

/// Folder-safe Unicode slug (letters/numbers + dots; other runs → `-`).
pub fn slug_from_stem(stem: &str) -> String {
    let mut s = String::new();
    let mut prev_sep = true; // suppress leading separators
    for c in stem.trim().chars() {
        if c.is_alphanumeric() || c == '.' {
            s.push(c);
            prev_sep = false;
        } else if !prev_sep {
            s.push('-');
            prev_sep = true;
        }
    }
    let normalized: String = s
        .chars()
        .take(60)
        .collect::<String>()
        .trim_matches(|c| c == '-' || c == '.')
        .to_string();
    // Keep long names distinguishable after truncation. Without a suffix,
    // unrelated files sharing the first 60 characters receive the same id
    // and can be treated as one local paper during import.
    let truncated = s.chars().count() > 60;
    let s = if truncated {
        use sha2::{Digest, Sha256};
        let digest = hex::encode(Sha256::digest(stem.trim().as_bytes()));
        let prefix: String = normalized.chars().take(47).collect();
        format!("{prefix}-{}", &digest[..12])
    } else {
        normalized
    };
    if s.is_empty() {
        use sha2::{Digest, Sha256};
        format!(
            "paper-{}",
            &hex::encode(Sha256::digest(stem.trim().as_bytes()))[..12]
        )
    } else {
        s
    }
}

/// Human title from a filename stem (underscores → spaces, whitespace collapsed).
pub fn title_from_stem(stem: &str) -> String {
    let spaced: String = stem
        .trim()
        .chars()
        .map(|c| if c == '_' { ' ' } else { c })
        .collect();
    let collapsed = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "Untitled".into()
    } else {
        collapsed
    }
}

/// Allocate a free `{parent}/{id}` paper folder, suffixing `-2`, `-3`, … on
/// collision. A path counts as taken when the folder exists on disk **or** the
/// catalog has a row for it (folder may have been deleted externally).
/// Returns `(id, path_rel, absolute_dir)` — callers must adopt the returned id
/// into `meta.id` so folder name and catalog id never diverge.
/// Local placeholders also reserve the id across other parent directories.
pub fn allocate_paper_path(
    vault: &Path,
    parent_rel: &str,
    base_id: &str,
    unique_local_id: bool,
) -> (String, String, PathBuf) {
    let taken = |id: &str, path_rel: &str| -> bool {
        vault.join(path_rel).symlink_metadata().is_ok()
            || matches!(papers::get_by_path(vault, path_rel), Ok(Some(_)))
            || (unique_local_id && matches!(papers::get_by_id(vault, id), Ok(Some(_))))
    };
    let mut id = base_id.to_string();
    let mut n = 2;
    loop {
        let path_rel = format!("{parent_rel}/{id}").replace('\\', "/");
        if !taken(&id, &path_rel) {
            let dir = vault.join(&path_rel);
            return (id, path_rel, dir);
        }
        id = format!("{base_id}-{n}");
        n += 1;
    }
}

// Both local imports and Zotero must own the leaf before writing or rolling
// back. A concurrent import can take a candidate after the catalog check.
pub fn create_paper_folder(
    vault: &Path,
    parent: &str,
    meta: &mut PaperRecord,
) -> Result<(String, PathBuf), AppError> {
    let local = meta.paper_type == papers::PaperKind::Pdf
        && !crate::features::paper::identity::has_strong_work_identifier(meta);
    loop {
        let (id, rel, dir) = allocate_paper_path(vault, parent, &meta.id, local);
        // Legacy arXiv ids such as hep-th/9901001 include a directory.
        if let Some(parent_dir) = dir.parent() {
            fs::create_dir_all(parent_dir)?;
        }
        match fs::create_dir(&dir) {
            Ok(()) => {
                meta.id = id;
                return Ok((rel, dir));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
}

/// What to do about the readable snapshot of a web page (see
/// [`page_snapshot`]): the offline `.html` and `PAPER.md` body that make a
/// collected page a first-class library object.
pub enum PageSnapshotPlan {
    /// Not a webpage: nothing to archive.
    Skip,
    /// The page was already fetched while resolving the metadata.
    Ready(page_snapshot::PageSnapshot),
    /// Fetch this URL once the paper folder exists (Translator produced the
    /// metadata without the page body; also the re-import repair path).
    Fetch(String),
}

/// Metadata resolved for an import, plus whether the Translator Runtime
/// produced it and any diagnostic notices for the UI.
pub struct ResolvedMetadata {
    pub record: PaperRecord,
    pub used_translator: bool,
    /// Stable tokens such as `translator_degraded|503|1102|page|<host>`.
    /// The desktop shell translates them; they are not raw user copy.
    pub notices: Vec<String>,
    /// Readable page snapshot to store beside the paper (webpage imports).
    pub page_snapshot: PageSnapshotPlan,
}

pub async fn resolve_metadata(
    text: &str,
    translator_base: &str,
    task_id: Option<&str>,
) -> Result<ResolvedMetadata, AppError> {
    let openreview_forum = sources::openreview::forum_url(text);
    if let Some((id, forum)) = &openreview_forum {
        check_task_not_cancelled(task_id)?;
        if let Some(record) = sources::openreview::lookup_metadata(id, forum).await {
            check_task_not_cancelled(task_id)?;
            return Ok(ResolvedMetadata {
                record,
                used_translator: false,
                notices: Vec::new(),
                page_snapshot: PageSnapshotPlan::Skip,
            });
        }
    }
    if let Some(work_id) =
        crate::features::scholar_api::sources::openalex::extract_openalex_work_id(text)
    {
        check_task_not_cancelled(task_id)?;
        let paper = crate::features::scholar_api::sources::openalex::OpenAlexApi
            .fetch_by_openalex_id(&work_id)
            .await
            .map_err(AppError::from)?;
        check_task_not_cancelled(task_id)?;
        return Ok(ResolvedMetadata {
            record: api_paper_to_meta(&paper),
            used_translator: false,
            notices: Vec::new(),
            page_snapshot: PageSnapshotPlan::Skip,
        });
    }
    // Prefer Translator Runtime. A failure is not fatal for a web URL: the
    // identifier chains run next, and a page with no DOI / arXiv / PMID is
    // imported from the page itself.
    let mut resolved = match translator_fetch(text, translator_base, task_id).await {
        Ok(record) => {
            check_task_not_cancelled(task_id)?;
            // A webpage item from the Translator has metadata but no body; the
            // commit fetches the readable snapshot once the folder exists.
            let plan = match webpage::page_snapshot_url(&record) {
                Some(url) => PageSnapshotPlan::Fetch(url),
                None => PageSnapshotPlan::Skip,
            };
            ResolvedMetadata {
                record,
                used_translator: true,
                notices: Vec::new(),
                page_snapshot: plan,
            }
        }
        Err(failure) => webpage::recover_metadata(text, translator_base, task_id, failure).await?,
    };
    if let Some((id, forum)) = openreview_forum {
        // A successful Translator response may describe the gate or label a forum as a webpage.
        if sources::openreview::is_stub(&resolved.record, &id) {
            resolved.record = sources::openreview::url_only_record(&id, forum);
            resolved.used_translator = false;
        } else {
            resolved.record.paper_type = PaperKind::Pdf;
            if resolved.record.zotero_item_type.as_deref() == Some("webpage") {
                resolved.record.zotero_item_type = Some("conferencePaper".into());
            }
            resolved.record.pdf_url = sources::openreview::pdf_url(forum.as_str());
            resolved.record.source_url = Some(forum.into());
        }
        resolved.page_snapshot = PageSnapshotPlan::Skip;
    } else if let Some(request) =
        crate::features::scholar_api::identifiers::extract_arxiv_request(text)
    {
        resolved.record.arxiv_id = Some(strip_arxiv_version(&request));
        let urls = crate::features::scholar_api::urls::arxiv_canonical_urls(&request);
        resolved.record.pdf_url = Some(urls.pdf);
        resolved.record.html_url = Some(urls.html);
        resolved.record.source_url = Some(urls.abs);
        // An arXiv item is a paper, not a collected page.
        resolved.page_snapshot = PageSnapshotPlan::Skip;
    }
    Ok(resolved)
}

/// Store the readable snapshot for a committed webpage import.
///
/// Best effort by design: a page that cannot be re-fetched must not fail the
/// import that already created the entry. Existing snapshots are kept on
/// dedupe (an ordinary re-import is a no-op); the recapture command rewrites
/// them explicitly. Returns whether a snapshot was written.
async fn apply_page_snapshot(
    vault: &Path,
    paper_rel: &str,
    title: &str,
    plan: PageSnapshotPlan,
    cache: Option<&CapsCache>,
) -> bool {
    let dir = vault.join(paper_rel);
    let outcome = match plan {
        PageSnapshotPlan::Skip => return false,
        PageSnapshotPlan::Ready(snapshot) => {
            if page_snapshot::snapshot_present(&dir) {
                return false;
            }
            page_snapshot::write_snapshot(&dir, &snapshot).map(|_| ())
        }
        PageSnapshotPlan::Fetch(url) => {
            if page_snapshot::snapshot_present(&dir) {
                return false;
            }
            page_snapshot::fetch_and_write(&dir, &url, title)
                .await
                .map(|_| ())
        }
    };
    match outcome {
        Ok(()) => {
            if let Some(cache) = cache {
                cache.invalidate(vault, paper_rel);
            }
            true
        }
        Err(err) => {
            log::warn!(
                target: "agentero::lookup",
                "page snapshot for {paper_rel} failed: {err}"
            );
            false
        }
    }
}

async fn translator_fetch(
    text: &str,
    base: &str,
    task_id: Option<&str>,
) -> Result<PaperRecord, webpage::TranslatorFailure> {
    let (endpoint, body) = translator_request(text);
    let api = TranslatorApi::new(base);

    let items = api
        .fetch_raw_items(&endpoint, body)
        .await
        .map_err(webpage::TranslatorFailure::from_api)?;
    if check_task_not_cancelled(task_id).is_err() {
        return Err(webpage::TranslatorFailure {
            status: None,
            code: None,
            detail: "cancelled".into(),
            cancelled: true,
        });
    }

    let item = items.into_iter().next().ok_or_else(|| {
        webpage::TranslatorFailure::other("translator returned empty items array")
    })?;

    api_mapper::map_zotero_item_to_record(&item)
        .map_err(|err| webpage::TranslatorFailure::other(err.to_string()))
}

/// Build a Translator Runtime request from an identifier: a **relative
/// endpoint** (`web` / `search`) plus the POST body. `TranslatorApi`
/// (`translator_fetch`) joins the endpoint onto its base URL — returning an
/// absolute URL here got the base prefixed twice and 404'd every request
/// (#518 regression from the scholar_api refactor).
///
/// arXiv's PDF endpoints are binary resources, which the Translator Runtime
/// cannot parse as web pages. Canonicalizing every recognized arXiv form to
/// its abstract page (the arXiv resolver's target) also gives direct IDs and
/// URLs the same metadata path — so it runs ahead of the generic table probe,
/// where arXiv URLs would classify as `url`.
fn translator_request(text: &str) -> (String, String) {
    use crate::features::scholar_api::identifiers::{find, ARXIV};

    if let Some(arxiv_id) = extract_arxiv_id(text) {
        return find(ARXIV)
            .expect("arxiv resolver is registered")
            .translator_target(&arxiv_id);
    }

    let ident = extract_primary_identifier(text);
    match ident {
        Some(ident) => find(ident.kind)
            .map(|r| r.translator_target(&ident.value))
            .unwrap_or_else(|| ("search".to_string(), ident.value.clone())),
        None => {
            // Treat as search raw text / possible URL.
            if text.starts_with("http://") || text.starts_with("https://") {
                ("web".to_string(), text.to_string())
            } else {
                ("search".to_string(), text.to_string())
            }
        }
    }
}

/// Resolve the Translator Runtime base URL: non-empty override wins, else the
/// hosted default; trailing slash stripped.
fn translator_base(override_url: Option<&str>) -> String {
    override_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TRANSLATOR_BASE_URL)
        .trim_end_matches('/')
        .to_string()
}

/// Fetch Zotero-shaped items from Translator `/import` (used by local + remote
/// vault bibliography import; the Zotero feature and the remote bridge both
/// go through this stable entry point).
pub async fn translator_import_items(
    content: &str,
    translator_base_url: Option<&str>,
) -> Result<Vec<serde_json::Value>, AppError> {
    let base = translator_base(translator_base_url);
    translator_import(content, &base).await
}

async fn translator_import(content: &str, base: &str) -> Result<Vec<serde_json::Value>, AppError> {
    let api = TranslatorApi::new(base);
    let items = api
        .import_items(content)
        .await
        .map_err(|e| AppError::message(format!("translator import: {e}")))?;
    if items.is_empty() {
        return Err(AppError::message("import returned no items"));
    }
    Ok(items)
}

/// How the `NOTES.md` shell is generated on paper import (settings
/// `paperNoteMode`). Unknown values fall back to [`NoteShellMode::Standard`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteShellMode {
    /// aliases frontmatter + `# title` + abstract blockquote (optional zh-CN MT).
    Standard,
    /// aliases frontmatter + `# title`, no abstract.
    TitleOnly,
    /// aliases frontmatter only; empty body.
    Blank,
    /// Render the vault template `.agentero/templates/NOTES.md`.
    Custom,
}

impl NoteShellMode {
    /// Parse the persisted settings value; unknown values → [`Self::Standard`].
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "title-only" => Self::TitleOnly,
            "blank" => Self::Blank,
            "custom" => Self::Custom,
            _ => Self::Standard,
        }
    }
}

/// Starting template written by `notes_template_seed` (never overwrites).
pub const NOTES_TEMPLATE_SEED: &str = "---\n\
aliases:\n\
  - \"{{title}}\"\n\
---\n\
# {{title}}\n\
\n\
> {{abstract}}\n\
\n\
## Problem\n\
\n\
\n\
## Method\n\
\n\
\n\
## Results\n\
\n";

/// Seed `{vault}/.agentero/templates/NOTES.md` with [`NOTES_TEMPLATE_SEED`].
/// Returns `true` only when the file was created; an existing template is
/// never touched.
pub fn seed_notes_template(vault_root: &Path) -> Result<bool, AppError> {
    let path = vault_root
        .join(".agentero")
        .join("templates")
        .join("NOTES.md");
    if path.is_file() {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&path, NOTES_TEMPLATE_SEED)?;
    Ok(true)
}

/// Title + deterministic short alias for the NOTES frontmatter.
fn paper_shell_aliases(meta: &PaperRecord) -> Vec<String> {
    let mut aliases = vec![meta.title.clone()];
    if let Some(short) = alias::suggest_short_alias(&meta.title, &meta.authors, meta.year) {
        aliases.push(short);
    }
    aliases
}

/// Write `{paper}/NOTES.md` shell (title + optional abstract blockquote).
/// Abstract is shown in **Chinese** when free-MT race succeeds; when every engine
/// fails the blockquote is omitted (no English stand-in as "translation").
/// Catalog still stores the original `abstract_text`.
///
/// Annotations live in `{paper}/marks/*.json` at runtime (not part of the shell).
pub async fn write_paper_shell(
    paper_dir: &Path,
    vault_root: &Path,
    meta: &PaperRecord,
    mode: NoteShellMode,
) -> Result<(), AppError> {
    write_paper_shell_opts(paper_dir, vault_root, meta, mode, true).await
}

/// Same as [`write_paper_shell`], with optional abstract MT.
/// Connector saves must stay under the browser extension's ~15s timeout, so they
/// pass `translate_abstract = false` and fetch assets asynchronously.
pub async fn write_paper_shell_opts(
    paper_dir: &Path,
    vault_root: &Path,
    meta: &PaperRecord,
    mode: NoteShellMode,
    translate_abstract: bool,
) -> Result<(), AppError> {
    let target = PaperTarget::capture(paper_dir)?;
    write_paper_shell_to_target(&target, vault_root, meta, mode, translate_abstract).await
}

// Import and adoption must keep the directory identity captured before their first write.
async fn write_paper_shell_to_target(
    target: &PaperTarget,
    vault_root: &Path,
    meta: &PaperRecord,
    mode: NoteShellMode,
    translate_abstract: bool,
) -> Result<(), AppError> {
    write_paper_shell_with_translation(
        target,
        vault_root,
        meta,
        mode,
        translate_abstract,
        abstract_for_notes,
    )
    .await
}

/// Write a shell with a supplied abstract translator (offline fixtures in tests).
pub(crate) async fn write_paper_shell_with_translation<'a, Fut>(
    target: &PaperTarget,
    vault_root: &Path,
    meta: &'a PaperRecord,
    mode: NoteShellMode,
    translate_abstract: bool,
    translate: impl FnOnce(&'a str) -> Fut,
) -> Result<(), AppError>
where
    Fut: std::future::Future<Output = Option<String>>,
{
    let aliases = paper_shell_aliases(meta);
    let notes = match mode {
        NoteShellMode::Blank => {
            crate::features::wiki::frontmatter::prepend_new_aliases("", &aliases)
                .map_err(AppError::message)?
        }
        NoteShellMode::TitleOnly => {
            let body = format!("# {}\n", meta.title);
            crate::features::wiki::frontmatter::prepend_new_aliases(&body, &aliases)
                .map_err(AppError::message)?
        }
        NoteShellMode::Custom => match custom_note_shell(vault_root, meta, &aliases).await {
            Some(notes) => notes,
            // Template missing/blank → fall through to the Standard shell.
            None => {
                let body = standard_note_body(meta, translate_abstract, translate).await;
                crate::features::wiki::frontmatter::prepend_new_aliases(&body, &aliases)
                    .map_err(AppError::message)?
            }
        },
        NoteShellMode::Standard => {
            let body = standard_note_body(meta, translate_abstract, translate).await;
            crate::features::wiki::frontmatter::prepend_new_aliases(&body, &aliases)
                .map_err(AppError::message)?
        }
    };
    let _commit = target.begin(None)?;
    fs::write(target.dir().join("NOTES.md"), notes)?;
    Ok(())
}

/// Standard shell body: `# title` + optional abstract blockquote.
async fn standard_note_body<'a, Fut>(
    meta: &'a PaperRecord,
    translate_abstract: bool,
    translate: impl FnOnce(&'a str) -> Fut,
) -> String
where
    Fut: std::future::Future<Output = Option<String>>,
{
    let abstract_block = match meta
        .abstract_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(a) => {
            if translate_abstract {
                // Race free-MT engines; omit the blockquote when none succeed
                // (do not fall back to English as a "translation").
                match translate(a).await {
                    Some(display) => format!("> {display}\n\n"),
                    None => String::new(),
                }
            } else {
                format!("> {a}\n\n")
            }
        }
        None => String::new(),
    };
    format!("# {}\n\n{abstract_block}", meta.title)
}

/// Render the vault template `.agentero/templates/NOTES.md` for one paper.
/// `None` when the template file is missing or blank (caller falls back to
/// the Standard shell). The rendered document then gets the aliases
/// guarantee (a template without aliases gets title + short alias merged in).
async fn custom_note_shell(
    vault_root: &Path,
    meta: &PaperRecord,
    aliases: &[String],
) -> Option<String> {
    let path = vault_root
        .join(".agentero")
        .join("templates")
        .join("NOTES.md");
    let template = match fs::read_to_string(&path) {
        Ok(raw) if !raw.trim().is_empty() => raw,
        _ => {
            log::warn!(
                target: "agentero::import",
                "NOTES template missing or empty ({}); falling back to standard shell",
                path.display()
            );
            return None;
        }
    };
    Some(ensure_note_aliases(
        &render_note_template(&template, meta),
        aliases,
    ))
}

/// Substitute the known `{{var}}` placeholders; unknown ones stay verbatim.
/// Missing optional metadata renders as an empty string. `{{url}}` prefers
/// html_url, then source_url, then pdf_url. `{{abstract}}` is the original
/// text (no machine translation).
pub(crate) fn render_note_template(template: &str, meta: &PaperRecord) -> String {
    let authors = meta.authors.join(", ");
    let year = meta.year.map(|y| y.to_string()).unwrap_or_default();
    let url = meta
        .html_url
        .as_deref()
        .or(meta.source_url.as_deref())
        .or(meta.pdf_url.as_deref())
        .unwrap_or_default();
    template
        .replace("{{title}}", &meta.title)
        .replace("{{authors}}", &authors)
        .replace("{{year}}", &year)
        .replace("{{date}}", meta.date.as_deref().unwrap_or_default())
        .replace(
            "{{abstract}}",
            meta.abstract_text.as_deref().unwrap_or_default(),
        )
        .replace("{{arxiv_id}}", meta.arxiv_id.as_deref().unwrap_or_default())
        .replace("{{doi}}", meta.doi.as_deref().unwrap_or_default())
        .replace("{{url}}", url)
        .replace("{{id}}", &meta.id)
}

/// Aliases guarantee for a rendered (Custom) shell: when the frontmatter has
/// no aliases, merge in the title + short alias following the same logic as
/// `wiki::notes::merge_aliases`.
fn ensure_note_aliases(notes: &str, aliases: &[String]) -> String {
    use crate::features::wiki::frontmatter::{self as fm, AliasEdit};
    let inspection = fm::inspect_aliases(notes);
    if !inspection.aliases.is_empty() {
        return notes.to_string();
    }
    if matches!(inspection.edit, AliasEdit::Unsupported { .. }) {
        // Intentional exception: the frontmatter cannot be edited safely
        // (e.g. a missing closing fence), so the rendered note is kept
        // verbatim. Rewriting the
        // YAML here could corrupt user-authored templates.
        return notes.to_string();
    }
    let merged: Vec<String> = aliases
        .iter()
        .filter(|a| !a.trim().is_empty())
        .cloned()
        .collect();
    if merged.is_empty() {
        return notes.to_string();
    }
    let next = if merged.len() >= 2 {
        fm::patch_aliases(notes, &merged)
    } else if inspection.frontmatter_end == 0 {
        fm::prepend_new_aliases(notes, &merged)
    } else if let AliasEdit::Insert { offset } = inspection.edit {
        // Frontmatter exists but only the title alias is available and
        // `patch_aliases` requires two — insert the single alias directly
        // before the closing fence, mirroring the leniency of
        // `prepend_new_aliases` for freshly generated notes.
        insert_single_alias(notes, offset, &merged[0])
    } else {
        // An existing (empty) aliases property could not be replaced with a
        // single entry — leave the note unchanged.
        return notes.to_string();
    };
    next.unwrap_or_else(|_| notes.to_string())
}

/// Insert one `aliases` entry before the frontmatter closing fence, mirroring
/// the `AliasEdit::Insert` rendering of [`crate::features::wiki::frontmatter::patch_aliases`]
/// but without its two-alias minimum.
fn insert_single_alias(markdown: &str, offset: usize, alias: &str) -> Result<String, String> {
    let newline = if markdown.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let quoted = serde_json::to_string(alias.trim()).map_err(|error| error.to_string())?;
    let mut insert = format!("aliases:{newline}  - {quoted}{newline}");
    if offset > 0 && !markdown[..offset].ends_with(['\n', '\r']) {
        insert.insert_str(0, newline);
    }
    let mut out = markdown.to_string();
    out.insert_str(offset, &insert);
    Ok(out)
}

/// Prefer zh-CN translation of the abstract for NOTES.md display.
///
/// - Already mostly CJK → return original.
/// - Else race free-MT engines; `None` when every engine fails (caller omits
///   the abstract block — no untranslated fallback).
async fn abstract_for_notes(text: &str) -> Option<String> {
    use crate::features::translate::{free_mt_to_zh, looks_mostly_cjk};
    if looks_mostly_cjk(text) {
        return Some(text.to_string());
    }
    free_mt_to_zh(text).await
}

pub fn normalize_parent_dir(raw: &str) -> Result<String, AppError> {
    let s = crate::fs::normalize_rel_separators(raw.trim());
    if s.is_empty() {
        return Ok("papers".into());
    }
    if s == "papers" || s.starts_with("papers/") {
        // reject path traversal
        if s.split('/').any(|p| p == ".." || p.is_empty()) {
            return Err(AppError::message("invalid parent_dir"));
        }
        return Ok(s);
    }
    Err(AppError::message(
        "parent_dir must be papers or under papers/",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Manual e2e repro for #518 (magic-wand import of a plain web page URL).
    /// Verifies the real Translator `/web` request through the full pipeline.
    /// Run: cargo test -p agentero-core wand_web_url -- --nocapture --ignored
    #[tokio::test]
    #[ignore = "hits the real translator service"]
    async fn wand_web_url_import_e2e() {
        let vault = std::env::temp_dir().join(format!(
            "agentero-wand-url-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(vault.join("papers")).unwrap();
        let args = LookupImportBatchArgs {
            vault_path: vault.to_string_lossy().to_string(),
            parent_dir: "papers".into(),
            texts: vec!["https://www.nature.com/articles/s41586-020-2649-2".into()],
            translator_base_url: None,
            task_id: None,
            concurrency: None,
        };
        let result = import_by_identifier_batch(args, None, None, NoteShellMode::Standard)
            .await
            .expect("batch should not error");
        assert!(
            result.errors.is_empty(),
            "unexpected errors: {:?}",
            result.errors
        );
        let paper = result
            .imported
            .first()
            .expect("web URL import should create a paper");
        assert_eq!(paper.title, "Array programming with NumPy");
        assert_eq!(paper.id, "10_1038_s41586-020-2649-2");
        assert!(result.skipped.is_empty());
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn slug_from_stem_basic() {
        assert_eq!(
            slug_from_stem("Attention Is All You Need"),
            "Attention-Is-All-You-Need"
        );
        assert_eq!(
            slug_from_stem("vaswani_2017_attention"),
            "vaswani-2017-attention"
        );
        assert_eq!(slug_from_stem("1706.03762"), "1706.03762");
        assert_eq!(slug_from_stem("  spaced  "), "spaced");
        assert!(slug_from_stem("!!!").starts_with("paper-"));
        assert_ne!(slug_from_stem("!!!"), slug_from_stem("???"));
        assert_eq!(slug_from_stem("舞蹈概论"), "舞蹈概论");
        assert_eq!(slug_from_stem("舞蹈学：中国学派"), "舞蹈学-中国学派");
        let long_a = format!("{}甲", "中文论文".repeat(16));
        let long_b = format!("{}乙", "中文论文".repeat(16));
        assert_ne!(slug_from_stem(&long_a), slug_from_stem(&long_b));
        assert!(slug_from_stem(&long_a).chars().count() <= 60);
    }

    #[test]
    fn title_from_stem_basic() {
        assert_eq!(
            title_from_stem("vaswani_2017_attention"),
            "vaswani 2017 attention"
        );
        assert_eq!(title_from_stem("  Hello   World  "), "Hello World");
        assert_eq!(title_from_stem("   "), "Untitled");
    }

    /// #801: stamped drop stems must yield clean title/id; only the exact
    /// `<13-digit millis>-<8 lowercase hex>-` Host stamp is removed.
    #[test]
    fn staged_drop_stem_strips_host_stamp() {
        assert_eq!(
            strip_staged_drop_prefix("1792563636997-a5e60013-Differentiated Treatment"),
            "Differentiated Treatment"
        );
        assert_eq!(
            strip_staged_drop_prefix("1792563636997-a5e60013-中文标题"),
            "中文标题"
        );
        assert_eq!(
            strip_staged_drop_prefix("0000000000001-00000000-note"),
            "note"
        );
    }

    #[test]
    fn staged_drop_stem_leaves_near_misses_unchanged() {
        for stem in [
            "1706.03762",
            "10.1038-nature12373",
            "1792563636997-ABCDEF12-x", // uppercase hex
            "179256363699-ab5e60013-x", // 12-digit millis
            "1792563636997-a5e6001-x",  // 7 hex chars
            "1792563636997-a5e60013x",  // missing trailing separator
            "1792563636997-a5e60013-",  // stamp only, no name
            "Attention-Is-All-You-Need",
        ] {
            assert_eq!(strip_staged_drop_prefix(stem), stem, "stem: {stem}");
        }
    }

    /// Only paths inside the Host staging dir lose the stamp; the same-looking
    /// name in a user directory is a real filename and must be preserved.
    #[test]
    fn staged_drop_metadata_stem_only_strips_inside_staging_dir() {
        let staging = Path::new("/home/u/.agentero/import-tmp");
        let staged = staging.join("1792563636997-a5e60013-Differentiated Treatment.pdf");
        let stem = import_metadata_stem(&staged, Some(staging));
        assert_eq!(stem, "Differentiated Treatment");
        assert_eq!(title_from_stem(stem), "Differentiated Treatment");
        assert_eq!(slug_from_stem(stem), "Differentiated-Treatment");

        let user_file = Path::new("/home/u/Downloads/1792563636997-a5e60013-My Paper.pdf");
        assert_eq!(
            import_metadata_stem(user_file, Some(staging)),
            "1792563636997-a5e60013-My Paper"
        );
        // Unresolvable home dir (no staging dir) never strips.
        assert_eq!(
            import_metadata_stem(&staged, None),
            "1792563636997-a5e60013-Differentiated Treatment"
        );
    }

    #[test]
    fn dedupe_local_pdf_entries_mixed_separators() {
        let entry = |p: &str| LocalPdfImportEntry {
            file_path: p.to_string(),
            title: None,
            authors: None,
            year: None,
            doi: None,
            arxiv_id: None,
            extra: None,
        };
        let out = dedupe_local_pdf_entries(vec![
            entry(r"C:\Users\me\x.pdf"),
            entry("C:/Users/me/x.pdf"),
            entry("C:/Users/me/y.pdf"),
        ]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].file_path, r"C:\Users\me\x.pdf");
        assert_eq!(out[1].file_path, "C:/Users/me/y.pdf");
    }

    #[test]
    fn allocate_paper_path_free_and_collision() {
        let vault = std::env::temp_dir().join(format!(
            "agentero-alloc-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(vault.join("papers")).unwrap();

        // Free path → base id unchanged.
        let (id, rel, dir) = allocate_paper_path(&vault, "papers", "1706.03762", false);
        assert_eq!(id, "1706.03762");
        assert_eq!(rel, "papers/1706.03762");
        assert_eq!(dir, vault.join("papers/1706.03762"));

        // Folder on disk → suffix -2, and returned id matches the folder name.
        fs::create_dir_all(vault.join("papers/1706.03762")).unwrap();
        let (id, rel, _) = allocate_paper_path(&vault, "papers", "1706.03762", false);
        assert_eq!(id, "1706.03762-2");
        assert_eq!(rel, "papers/1706.03762-2");

        // Same Chinese filename in another organization folder must also
        // receive a distinct local id, even though the target path is free.
        papers::upsert_paper(
            &vault,
            &PaperRecord::local_pdf("中文论文".into(), "甲".into()).at_path("papers/甲/中文论文"),
        )
        .unwrap();
        let (id, rel, _) = allocate_paper_path(&vault, "papers/乙", "中文论文", true);
        assert_eq!(id, "中文论文-2");
        assert_eq!(rel, "papers/乙/中文论文-2");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn translator_request_canonicalizes_arxiv_to_abs() {
        for input in [
            "2508.05004",
            "arXiv:2508.05004v2",
            "https://arxiv.org/pdf/2508.05004",
            "https://arxiv.org/pdf/2508.05004.pdf?download=1",
            "https://arxiv.org/html/2508.05004",
        ] {
            assert_eq!(
                translator_request(input),
                (
                    "web".to_string(),
                    "https://arxiv.org/abs/2508.05004".to_string(),
                ),
                "input: {input}"
            );
        }
    }

    /// #518: wand inputs must map to *relative* translator endpoints so
    /// `TranslatorApi::fetch_raw_items` (which joins the base itself) does
    /// not double-prefix the URL. Absolute URLs here 404'd every request.
    #[test]
    fn translator_request_returns_relative_endpoints() {
        assert_eq!(
            translator_request("https://www.nature.com/articles/s41586-020-2649-2"),
            (
                "web".to_string(),
                "https://www.nature.com/articles/s41586-020-2649-2".to_string(),
            )
        );
        assert_eq!(
            translator_request("10.1038/nature12373"),
            ("search".to_string(), "10.1038/nature12373".to_string())
        );
        // All shapes stay relative (no `https://translator…` prefix).
        for input in [
            "1706.03762",
            "https://doi.org/10.1038/nature12373",
            "PMID:24297125",
            "978-0-262-03384-8",
        ] {
            let (endpoint, _) = translator_request(input);
            assert!(
                !endpoint.starts_with("http"),
                "endpoint must be relative for {input}: {endpoint}"
            );
        }
    }

    fn note_shell_test_meta() -> PaperRecord {
        let mut meta =
            PaperRecord::local_pdf("1706.03762".into(), "Attention Is All You Need".into());
        meta.authors = vec!["Ashish Vaswani".into(), "Noam Shazeer".into()];
        meta.year = Some(2017);
        meta.date = Some("2017-06-12".into());
        meta.abstract_text = Some("The dominant sequence transduction models.".into());
        meta.arxiv_id = Some("1706.03762".into());
        meta.doi = Some("10.48550/arXiv.1706.03762".into());
        meta.html_url = Some("https://arxiv.org/abs/1706.03762".into());
        meta
    }

    fn note_shell_tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "agentero-notes-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn note_shell_mode_parse() {
        assert_eq!(NoteShellMode::parse("standard"), NoteShellMode::Standard);
        assert_eq!(NoteShellMode::parse("title-only"), NoteShellMode::TitleOnly);
        assert_eq!(NoteShellMode::parse("blank"), NoteShellMode::Blank);
        assert_eq!(NoteShellMode::parse("custom"), NoteShellMode::Custom);
        assert_eq!(NoteShellMode::parse("bogus"), NoteShellMode::Standard);
        assert_eq!(NoteShellMode::parse(""), NoteShellMode::Standard);
    }

    #[tokio::test]
    async fn note_shell_standard_and_title_only() {
        let vault = note_shell_tmp_dir("std");
        let meta = note_shell_test_meta();

        let paper = vault.join("papers").join("standard");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Standard, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert!(content.starts_with("---\naliases:\n"));
        assert!(content.contains("- \"Attention Is All You Need\""));
        assert!(content.contains("# Attention Is All You Need"));
        assert!(content.contains("> The dominant sequence transduction models."));

        let paper = vault.join("papers").join("title-only");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::TitleOnly, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert!(content.starts_with("---\naliases:\n"));
        assert!(content.contains("# Attention Is All You Need"));
        // Title-only must not carry the abstract blockquote.
        assert!(!content.contains("dominant sequence"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_blank_is_frontmatter_only() {
        let vault = note_shell_tmp_dir("blank");
        let meta = note_shell_test_meta();
        let paper = vault.join("papers").join("blank");
        fs::create_dir_all(&paper).unwrap();

        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Blank, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert!(content.starts_with("---\naliases:\n"));
        assert!(content.ends_with("---\n"));
        // No body at all: no heading, no abstract.
        assert!(!content.contains("# "));
        assert!(!content.contains("dominant sequence"));
        let (_, aliases) = crate::features::wiki::frontmatter::parse_frontmatter_aliases(&content);
        assert!(aliases.contains(&"Attention Is All You Need".to_string()));

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_custom_renders_variables() {
        let vault = note_shell_tmp_dir("custom-vars");
        let meta = note_shell_test_meta();
        let templates = vault.join(".agentero").join("templates");
        fs::create_dir_all(&templates).unwrap();
        fs::write(
            templates.join("NOTES.md"),
            "---\naliases:\n  - \"{{title}}\"\n---\n\
             # {{title}}\n\n\
             {{authors}} ({{year}}-{{date}}) {{id}}\n\
             arXiv {{arxiv_id}} doi {{doi}} url {{url}}\n\
             > {{abstract}}\n\n{{nope}} stays\n",
        )
        .unwrap();

        let paper = vault.join("papers").join("custom");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Custom, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert!(content.contains("# Attention Is All You Need"));
        assert!(content.contains("Ashish Vaswani, Noam Shazeer (2017-2017-06-12) 1706.03762"));
        assert!(content.contains(
            "arXiv 1706.03762 doi 10.48550/arXiv.1706.03762 url https://arxiv.org/abs/1706.03762"
        ));
        // {{abstract}} renders the original text (no MT).
        assert!(content.contains("> The dominant sequence transduction models."));
        // Unknown placeholders stay verbatim.
        assert!(content.contains("{{nope}} stays"));
        // Template aliases are preserved (no duplicate frontmatter).
        let (_, aliases) = crate::features::wiki::frontmatter::parse_frontmatter_aliases(&content);
        assert_eq!(aliases, vec!["Attention Is All You Need".to_string()]);

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_custom_adds_missing_aliases() {
        let vault = note_shell_tmp_dir("custom-aliases");
        let meta = note_shell_test_meta();
        let templates = vault.join(".agentero").join("templates");
        fs::create_dir_all(&templates).unwrap();
        fs::write(templates.join("NOTES.md"), "# {{title}}\n\nBody\n").unwrap();

        let paper = vault.join("papers").join("custom");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Custom, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        // Frontmatter with title + short alias prepended ahead of the body.
        assert!(content.starts_with("---\naliases:\n"));
        let (_, aliases) = crate::features::wiki::frontmatter::parse_frontmatter_aliases(&content);
        assert!(aliases.contains(&"Attention Is All You Need".to_string()));
        assert!(aliases.len() >= 2, "short alias expected: {aliases:?}");
        assert!(content.contains("# Attention Is All You Need"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_custom_missing_template_falls_back_standard() {
        let vault = note_shell_tmp_dir("custom-missing");
        let meta = note_shell_test_meta();
        let paper = vault.join("papers").join("custom");
        fs::create_dir_all(&paper).unwrap();

        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Custom, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        // Standard shell shape: aliases + title + abstract blockquote.
        assert!(content.starts_with("---\naliases:\n"));
        assert!(content.contains("# Attention Is All You Need"));
        assert!(content.contains("> The dominant sequence transduction models."));

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_custom_inserts_single_alias_into_existing_frontmatter() {
        let vault = note_shell_tmp_dir("custom-insert");
        // No authors/year → suggest_short_alias returns None → title alias only.
        let meta = PaperRecord::local_pdf("2501.00001".into(), "Deep".into());
        let templates = vault.join(".agentero").join("templates");
        fs::create_dir_all(&templates).unwrap();
        // Frontmatter without aliases: the single title alias must be inserted
        // before the closing fence even though patch_aliases needs two.
        fs::write(
            templates.join("NOTES.md"),
            "---\ntags: [paper]\n---\n# {{title}}\n\nBody\n",
        )
        .unwrap();

        let paper = vault.join("papers").join("custom");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Custom, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert_eq!(
            content,
            "---\ntags: [paper]\naliases:\n  - \"Deep\"\n---\n# Deep\n\nBody\n"
        );
        let (_, aliases) = crate::features::wiki::frontmatter::parse_frontmatter_aliases(&content);
        assert_eq!(aliases, vec!["Deep".to_string()]);

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_custom_keeps_unsupported_frontmatter_verbatim() {
        let vault = note_shell_tmp_dir("custom-unsupported");
        let meta = note_shell_test_meta();
        let templates = vault.join(".agentero").join("templates");
        fs::create_dir_all(&templates).unwrap();
        // Unterminated frontmatter fence → AliasEdit::Unsupported: the
        // rendered note must be kept verbatim.
        fs::write(
            templates.join("NOTES.md"),
            "---\naliases:\n  - Old\n# {{title}}\n",
        )
        .unwrap();

        let paper = vault.join("papers").join("custom");
        fs::create_dir_all(&paper).unwrap();
        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Custom, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert_eq!(
            content,
            "---\naliases:\n  - Old\n# Attention Is All You Need\n"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn note_shell_blank_single_title_alias_without_short() {
        let vault = note_shell_tmp_dir("blank-single");
        // No authors/year → suggest_short_alias returns None.
        let meta = PaperRecord::local_pdf("2501.00001".into(), "Deep".into());
        let paper = vault.join("papers").join("blank");
        fs::create_dir_all(&paper).unwrap();

        write_paper_shell_opts(&paper, &vault, &meta, NoteShellMode::Blank, false)
            .await
            .unwrap();
        let content = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert_eq!(content, "---\naliases:\n  - \"Deep\"\n---\n");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn seed_notes_template_creates_once() {
        let vault = note_shell_tmp_dir("seed");
        let created = seed_notes_template(&vault).unwrap();
        assert!(created);
        let path = vault.join(".agentero").join("templates").join("NOTES.md");
        assert!(path.is_file());
        assert!(fs::read_to_string(&path).unwrap().contains("{{title}}"));

        // Existing template is never overwritten.
        fs::write(&path, "user template").unwrap();
        assert!(!seed_notes_template(&vault).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "user template");

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn page_snapshot_is_written_once_and_never_fails_the_import() {
        let vault = note_shell_tmp_dir("page-snapshot");
        let rel = "papers/page";
        let dir = vault.join(rel);
        let snapshot = page_snapshot::PageSnapshot {
            html: "<!doctype html><p>body</p>".into(),
            markdown: "# Title\n\nbody".into(),
        };

        let wrote = apply_page_snapshot(
            &vault,
            rel,
            "Title",
            PageSnapshotPlan::Ready(snapshot.clone()),
            None,
        )
        .await;
        assert!(wrote);
        assert!(dir.join(page_snapshot::WEBPAGE_HTML_FILE).is_file());
        assert!(dir.join(page_snapshot::WEBPAGE_BODY_FILE).is_file());

        // Re-import of an archived page keeps the existing files (no rewrite).
        fs::write(dir.join(page_snapshot::WEBPAGE_BODY_FILE), "kept").unwrap();
        let wrote_again = apply_page_snapshot(
            &vault,
            rel,
            "Title",
            PageSnapshotPlan::Ready(snapshot),
            None,
        )
        .await;
        assert!(!wrote_again);
        assert_eq!(
            fs::read_to_string(dir.join(page_snapshot::WEBPAGE_BODY_FILE)).unwrap(),
            "kept"
        );

        // Non-webpage imports do nothing.
        assert!(!apply_page_snapshot(&vault, rel, "Title", PageSnapshotPlan::Skip, None).await);

        let _ = fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn recapture_rejects_entries_that_have_no_page_snapshot() {
        let vault = note_shell_tmp_dir("recapture-guard");
        // A PDF entry has no readable page snapshot to recapture.
        let mut pdf = papers::PaperRecord::local_pdf("pdf-entry".into(), "PDF entry".into());
        pdf.source_url = Some("https://example.com/paper.pdf".into());
        papers::upsert_paper(&vault, &pdf.at_path("papers/pdf-entry")).unwrap();
        let err = recapture_webpage_snapshot(&vault, "papers/pdf-entry", None)
            .await
            .expect_err("PDF entries are rejected");
        assert_eq!(err.code(), "not_webpage");

        // A webpage without a source address has nothing to fetch.
        let mut page = papers::PaperRecord::local_pdf("page-entry".into(), "Page entry".into());
        page.paper_type = PaperKind::Html;
        papers::upsert_paper(&vault, &page.at_path("papers/page-entry")).unwrap();
        let err = recapture_webpage_snapshot(&vault, "papers/page-entry", None)
            .await
            .expect_err("a page without a URL is rejected");
        assert_eq!(err.code(), "webpage_url_missing");

        let err = recapture_webpage_snapshot(&vault, "papers/missing", None)
            .await
            .expect_err("an unknown path is rejected");
        assert!(err.to_string().contains("paper not found"));

        let _ = fs::remove_dir_all(&vault);
    }
}
