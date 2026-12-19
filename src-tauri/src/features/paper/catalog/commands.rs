//! Paper metadata commands — catalog.sqlite is authoritative.
//!
//! All heavy-IO commands here are async and run their SQLite/filesystem work
//! inside `run_blocking`, keeping the main thread (Windows UI message pump)
//! free.

use crate::core::blocking::run_blocking;
use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use crate::core::fs::{ensure_vault_dir, resolve_paper_dir};
use crate::core::log_util::OpTimer;
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::features::paper::catalog::reading_progress::{self, ReadingProgress};
use crate::features::paper::catalog::{probe_paper_caps, CapsCache};
use crate::features::pdf::marks::activity as reading_activity;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

use super::{properties, service};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperGetArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path, e.g. `papers/1706.03762`.
    #[serde(default)]
    pub path: Option<String>,
    /// Logical id (arxiv id / citekey) if path unknown.
    #[serde(default)]
    pub id: Option<String>,
}

/// Get one paper's metadata from catalog.sqlite.
#[tauri::command]
pub async fn paper_get(args: PaperGetArgs) -> Result<PaperRecord, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        service::get_paper(&vault, args.path.as_deref(), args.id.as_deref())
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperOpenBundleArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path, e.g. `papers/1706.03762`.
    pub path: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperOpenBundle {
    pub paper: PaperRecord,
    pub path_rel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_path: Option<String>,
    pub has_tex: bool,
    pub has_paper_md: bool,
}

/// Bundle local paper-open data for the renderer's focus path.
#[tauri::command]
pub async fn paper_open_bundle(
    args: PaperOpenBundleArgs,
    cache: State<'_, CapsCache>,
) -> Result<PaperOpenBundle, CommandError> {
    let cache = cache.inner().clone();
    run_blocking(move || {
        let vault = PathBuf::from(args.vault_path.trim());
        match paper_open_bundle_inner(&vault, &args.path, Some(&cache)) {
            Ok(bundle) => Ok(bundle),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

fn paper_open_bundle_inner(
    vault: &Path,
    path_raw: &str,
    cache: Option<&CapsCache>,
) -> Result<PaperOpenBundle, AppError> {
    ensure_vault_dir(vault)?;
    let (paper_dir, path_rel) = resolve_paper_dir(vault, path_raw)?;
    // Existing papers are not scanned at import time. Fill once on open so
    // Paper Info can show the repository from this bundle.
    agentero_core::features::paper::import::code_repo::fill_code_repo_on_open(vault, &path_rel);
    let paper = papers::get_by_path(vault, &path_rel)?
        .ok_or_else(|| AppError::message("paper not found in catalog"))?;
    let caps = cache
        .map(|c| c.caps_for(vault, &path_rel))
        .unwrap_or_else(|| probe_paper_caps(&paper_dir));
    Ok(PaperOpenBundle {
        paper,
        path_rel,
        pdf_path: caps.pdf_path.map(|path| path.to_string_lossy().to_string()),
        has_tex: caps.has_tex,
        has_paper_md: caps.has_paper_md,
    })
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperListArgs {
    pub vault_path: String,
}

/// One library row: the catalog record plus a local-PDF probe.
#[derive(Debug, Serialize, specta::Type)]
pub struct PaperListRow {
    #[serde(flatten)]
    pub paper: PaperRecord,
    /// List projection only: whether `papers/<id>/` currently holds a PDF.
    pub has_pdf: bool,
}

/// List all papers for the library table (catalog.sqlite).
///
/// Returns one row per logical paper `id` so the Library never shows duplicate
/// entries when the same paper was imported under multiple paths (#248).
#[tauri::command]
pub async fn paper_list(
    args: PaperListArgs,
    cache: State<'_, CapsCache>,
) -> Result<Vec<PaperListRow>, CommandError> {
    let cache = cache.inner().clone();
    run_blocking(move || {
        let op = OpTimer::start("paper_list");
        let vault = try_vault!(&args.vault_path, op);
        // Projection intentionally differs from `remote_paper_list` (raw
        // `PaperRecord`, no has_pdf probe, no id dedupe) — known drift kept
        // for wire stability.
        match papers::list_all_unique_by_id(&vault) {
            Ok(rows) => {
                let out: Vec<_> = rows
                    .into_iter()
                    .map(|paper| {
                        let has_pdf =
                            !paper.path.is_empty() && cache.caps_for(&vault, &paper.path).has_pdf();
                        PaperListRow { paper, has_pdf }
                    })
                    .collect();
                let count = out.len();
                op.finish_ok_extra(format!("count={count}"));
                Ok(out)
            }
            Err(e) => {
                op.finish_err(&e);
                Err(CommandError::from(e))
            }
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperSetIsReadArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path.
    pub path: String,
    pub is_read: bool,
}

/// Update catalog `is_read` after paper-reader workflow completes (or reset).
#[tauri::command]
pub async fn paper_set_is_read(
    app: AppHandle,
    args: PaperSetIsReadArgs,
) -> Result<PaperRecord, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        let result = service::set_is_read(&vault, &args.path, args.is_read);
        emit_catalog_changed(&app, &args.vault_path, CatalogChangeKind::Papers, None);
        result
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperUpdateMetaArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path.
    pub path: String,
    pub patch: papers::PaperMetaPatch,
}

/// Manually edit paper metadata (patch semantics: only provided fields change,
/// empty strings clear). Marks the row `meta_source = "manual"`.
#[tauri::command]
pub async fn paper_update_meta(
    window: tauri::WebviewWindow,
    args: PaperUpdateMetaArgs,
) -> Result<PaperRecord, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        let result = match service::normalize_paper_path(&args.path)
            .and_then(|path| papers::update_meta(&vault, &path, &args.patch))
        {
            Ok(row) => Ok(row),
            Err(e) => Err(CommandError::from(e)),
        };
        emit_catalog_changed(
            window.app_handle(),
            &args.vault_path,
            CatalogChangeKind::Papers,
            result.is_ok().then(|| window.label()),
        );
        result
    })
    .await
}

#[cfg(test)]
mod open_bundle_tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    fn temp_vault(name: &str) -> PathBuf {
        let vault =
            std::env::temp_dir().join(format!("agentero-open-bundle-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&vault).expect("create temp vault");
        vault
    }

    fn sample_record(path: &str, id: &str) -> PaperRecord {
        PaperRecord {
            path: path.into(),
            id: id.into(),
            paper_type: papers::PaperKind::Doi,
            title: "Bundled Paper".into(),
            authors: vec!["A".into()],
            creators: None,
            year: Some(2024),
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        }
    }

    #[test]
    fn paper_open_bundle_returns_catalog_caps_even_when_notes_are_unreadable() {
        let vault = temp_vault("full");
        let path = "papers/x";
        let paper_dir = vault.join(path);
        fs::create_dir_all(paper_dir.join("source")).expect("create paper dirs");
        fs::write(paper_dir.join("NOTES.md"), [0xff]).expect("write invalid UTF-8 notes");
        fs::write(paper_dir.join("PAPER.md"), "# Body\n").expect("write paper body");
        let pdf_path = paper_dir.join("x.pdf");
        fs::write(&pdf_path, b"%PDF").expect("write pdf");
        fs::write(
            paper_dir.join("source/main.tex"),
            "\\documentclass{article}",
        )
        .expect("write tex");
        papers::upsert_paper(&vault, &sample_record(path, "x")).expect("upsert paper");

        let bundle = paper_open_bundle_inner(&vault, path, None).expect("open bundle");

        assert_eq!(bundle.path_rel, path);
        assert_eq!(bundle.paper.id, "x");
        assert_eq!(bundle.pdf_path.as_deref(), Some(pdf_path.to_str().unwrap()));
        assert!(bundle.has_tex);
        assert!(bundle.has_paper_md);
        fs::remove_dir_all(vault).ok();
    }

    #[test]
    fn paper_open_bundle_allows_missing_notes() {
        let vault = temp_vault("missing-notes");
        let path = "papers/y";
        fs::create_dir_all(vault.join(path)).expect("create paper dir");
        papers::upsert_paper(&vault, &sample_record(path, "y")).expect("upsert paper");

        let bundle = paper_open_bundle_inner(&vault, path, None).expect("open bundle");

        assert_eq!(bundle.paper.id, "y");
        assert!(bundle.pdf_path.is_none());
        assert!(!bundle.has_tex);
        assert!(!bundle.has_paper_md);
        fs::remove_dir_all(vault).ok();
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperSetTagsArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path.
    pub path: String,
    /// Full replacement list (not a patch merge).
    /// Each item may be a bare string or `{ name, color? }` (Apple-style color id).
    pub tags: Vec<papers::PaperTag>,
}

/// Replace catalog tags for a paper (syncs metadata.json projection).
#[tauri::command]
pub async fn paper_set_tags(
    window: tauri::WebviewWindow,
    args: PaperSetTagsArgs,
) -> Result<PaperRecord, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        let result = service::set_tags(&vault, &args.path, &args.tags);
        emit_catalog_changed(
            window.app_handle(),
            &args.vault_path,
            CatalogChangeKind::Papers,
            result.is_ok().then(|| window.label()),
        );
        result
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperSyncPublicationArgs {
    pub vault_path: String,
    /// Vault-relative paper folder paths to process.
    pub paths: Vec<String>,
}

/// Single Host-side publication sync: refresh the `#submitted:` projection,
/// remove retired `#venue:` tags, and refresh EasyScholar metrics when a key is
/// configured. The renderer never writes these system tags itself.
#[tauri::command]
pub async fn paper_sync_publication(
    app: tauri::AppHandle,
    args: PaperSyncPublicationArgs,
) -> Result<crate::features::paper::venue::VenueSyncReport, CommandError> {
    use tauri::Manager;
    let vault = try_vault!(&args.vault_path);
    let key = app
        .state::<crate::features::system::settings::AppSettingsStore>()
        .easy_scholar_key();
    match crate::features::paper::venue::sync_publication(&vault, &args.paths, key.as_deref()).await
    {
        Ok(report) => Ok(report),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperVenueRanksArgs {
    /// Publication name to look up (journal or conference).
    pub venue: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperVenueRanksResult {
    pub venue: String,
    /// EasyScholar metric tag names (`#easyscholar:if=25.6`, …); the renderer
    /// formats them with the shared venue-info helpers.
    pub tags: Vec<String>,
    /// False when no EasyScholar key is configured (tags then stay empty).
    pub configured: bool,
}

/// One cached venue lookup.
struct CachedVenueRanks {
    tags: Vec<String>,
    /// Distinguish "no data for this venue" from a transient API failure:
    /// misses retry sooner.
    ok: bool,
    fetched_at: std::time::Instant,
}

static VENUE_RANKS_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, CachedVenueRanks>>,
> = std::sync::OnceLock::new();
const VENUE_RANKS_TTL: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);
const VENUE_RANKS_MISS_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Read-only EasyScholar metrics for one publication name — powers the
/// citation hover card for references that are not in the library
/// (in-library papers read their synced `#easyscholar:` tags instead).
/// Nothing is written to the catalog; results are cached per venue for the
/// session (misses included, with a shorter TTL).
#[tauri::command]
pub async fn paper_venue_ranks(
    app: tauri::AppHandle,
    args: PaperVenueRanksArgs,
) -> Result<PaperVenueRanksResult, CommandError> {
    use crate::features::paper::scholar_api::sources::easy_scholar::{
        tags_from_metrics, EasyScholarApi,
    };
    use crate::features::paper::scholar_api::traits::VenueMetricsSource;
    use crate::features::paper::scholar_api::VenueIdentifiers;
    use tauri::Manager;

    let venue = args.venue.trim().to_string();
    if venue.is_empty() {
        return Ok(PaperVenueRanksResult {
            venue,
            tags: Vec::new(),
            configured: true,
        });
    }
    let cache = VENUE_RANKS_CACHE.get_or_init(Default::default);
    if let Some(hit) = cache.lock().expect("venue ranks cache").get(&venue) {
        let ttl = if hit.ok {
            VENUE_RANKS_TTL
        } else {
            VENUE_RANKS_MISS_TTL
        };
        if hit.fetched_at.elapsed() < ttl {
            return Ok(PaperVenueRanksResult {
                venue,
                tags: hit.tags.clone(),
                configured: true,
            });
        }
    }
    let key = app
        .state::<crate::features::system::settings::AppSettingsStore>()
        .easy_scholar_key();
    let Some(key) = key.filter(|k| !k.trim().is_empty()) else {
        return Ok(PaperVenueRanksResult {
            venue,
            tags: Vec::new(),
            configured: false,
        });
    };
    let api = EasyScholarApi::new(key);
    let fetched = api
        .fetch_metrics(&venue, &VenueIdentifiers::default())
        .await;
    let (tags, ok) = match fetched {
        Ok(metrics) => (
            tags_from_metrics(&metrics)
                .into_iter()
                .map(|tag| tag.name)
                .collect::<Vec<_>>(),
            true,
        ),
        Err(_) => (Vec::new(), false),
    };
    cache.lock().expect("venue ranks cache").insert(
        venue.clone(),
        CachedVenueRanks {
            tags: tags.clone(),
            ok,
            fetched_at: std::time::Instant::now(),
        },
    );
    Ok(PaperVenueRanksResult {
        venue,
        tags,
        configured: true,
    })
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRefreshCitationsArgs {
    pub vault_path: String,
    /// Vault-relative paper folder paths; empty refreshes all papers in the vault.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Skip papers that already have a stored `citation_count` (silent post-import backfill).
    #[serde(default)]
    pub only_missing: bool,
}

/// Refresh citation counts for papers in the vault using Crossref, Semantic Scholar,
/// and OpenAlex without overwriting other bibliographic fields or `meta_source`.
#[tauri::command]
pub async fn paper_refresh_citations(
    args: PaperRefreshCitationsArgs,
) -> Result<crate::features::paper::citations::CitationRefreshReport, CommandError> {
    let vault = try_vault!(&args.vault_path);
    let allow_title_fallback = !args.only_missing;
    match crate::features::paper::citations::refresh_citations(
        &vault,
        &args.paths,
        args.only_missing,
        allow_title_fallback,
    )
    .await
    {
        Ok(report) => Ok(report),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRescanArgs {
    pub vault_path: String,
}

#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRescanResult {
    /// Number of paper folders re-imported into the catalog.
    pub count: usize,
}

/// Rebuild catalog rows from `papers/` metadata.json — recovers papers that are
/// on disk but missing from the catalog (added externally, or a lost row).
#[tauri::command]
pub async fn paper_rescan(args: PaperRescanArgs) -> Result<PaperRescanResult, CommandError> {
    run_blocking(move || {
        use crate::core::log_util::OpTimer;

        let op = OpTimer::start("paper_rescan");
        let vault = try_vault!(&args.vault_path, op);
        match papers::rebuild_from_disk(&vault) {
            Ok(count) => {
                op.finish_ok_extra(format!("count={count}"));
                Ok(PaperRescanResult { count })
            }
            Err(e) => {
                op.finish_err(&e);
                Err(CommandError::from(e))
            }
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperEnsureRowsArgs {
    pub vault_path: String,
    /// Absolute or vault-relative paths under `papers/`.
    pub paths: Vec<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperEnsureRowsResult {
    /// Rows inserted. Existing rows are left as they are.
    pub count: usize,
    /// True when a path could not be pinned to one paper folder and the
    /// command rebuilt the catalog from `papers/`.
    pub rescanned: bool,
}

/// Ensure catalog rows for watcher paths. Falls back to a full rescan only
/// when a path under `papers/` is not one paper folder.
#[tauri::command]
pub async fn paper_ensure_rows(
    args: PaperEnsureRowsArgs,
) -> Result<PaperEnsureRowsResult, CommandError> {
    use crate::features::paper::catalog::papers::PaperRowsTouch;

    run_blocking(move || {
        use crate::core::log_util::OpTimer;

        let started = std::time::Instant::now();
        let op = OpTimer::start("paper_ensure");
        let vault = try_vault!(&args.vault_path, op);
        match papers::ensure_rows_for_paths(&vault, &args.paths) {
            Ok(PaperRowsTouch::Ensured { count }) => {
                op.finish_ok_extra(format!("count={count}"));
                Ok(PaperEnsureRowsResult {
                    count,
                    rescanned: false,
                })
            }
            Ok(PaperRowsTouch::Rescanned { count }) => {
                let ms = started.elapsed().as_millis();
                op.finish_ok_extra(format!("fallback=rescan count={count}"));
                log::info!(
                    target: "agentero::op",
                    "op end paper_rescan ok=true duration_ms={ms} fallback=ensure count={count}"
                );
                Ok(PaperEnsureRowsResult {
                    count,
                    rescanned: true,
                })
            }
            Err(error) => {
                op.finish_err(&error);
                Err(CommandError::from(error))
            }
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperPageCountsArgs {
    pub vault_path: String,
}

/// Cached PDF page counts keyed by vault-relative paper path.
#[tauri::command]
pub async fn paper_page_counts(
    args: PaperPageCountsArgs,
) -> Result<std::collections::HashMap<String, i64>, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match papers::list_page_counts(&vault) {
            Ok(counts) => Ok(counts),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperReadingActivityBatchArgs {
    pub vault_path: String,
    /// Vault-relative paper folder paths, e.g. `papers/1706.03762`.
    pub paths: Vec<String>,
}

/// Batch-read reading activity (`marks/*.json` sidecars) for many papers in
/// one IPC round-trip — replaces the Library heatmap's per-paper
/// highlights/asks/translates fan-out (an IPC storm at 500+ papers).
#[tauri::command]
pub async fn paper_reading_activity_batch(
    args: PaperReadingActivityBatchArgs,
) -> Result<
    std::collections::HashMap<String, Vec<reading_activity::ReadingActivityPoint>>,
    CommandError,
> {
    run_blocking(move || {
        use crate::core::log_util::OpTimer;

        let op = OpTimer::start_with(
            "paper_reading_activity_batch",
            format!("papers={}", args.paths.len()),
        );
        let vault = try_vault!(&args.vault_path, op);
        let out = reading_activity::collect_reading_activity(&vault, &args.paths);
        let points: usize = out.values().map(Vec::len).sum();
        op.finish_ok_extra(format!("points={points}"));
        Ok(out)
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperSetPageCountsArgs {
    pub vault_path: String,
    /// vault-relative paper path → page count.
    pub counts: std::collections::HashMap<String, i64>,
}

/// Persist newly discovered PDF page counts (heatmap page-count cache).
#[tauri::command]
pub async fn paper_set_page_counts(args: PaperSetPageCountsArgs) -> Result<(), CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        let counts: Vec<(String, i64)> = args
            .counts
            .into_iter()
            .map(|(path, count)| (path.trim().trim_matches('/').replace('\\', "/"), count))
            .filter(|(path, count)| !path.is_empty() && *count > 0)
            .collect();
        match papers::set_page_counts(&vault, &counts) {
            Ok(()) => Ok(()),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperReadingProgressListArgs {
    pub vault_path: String,
}

/// Reading progress for every paper that has one, keyed by vault-relative path.
#[tauri::command]
pub async fn paper_reading_progress_list(
    args: PaperReadingProgressListArgs,
) -> Result<std::collections::HashMap<String, ReadingProgress>, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match reading_progress::list_reading_progress(&vault) {
            Ok(progress) => Ok(progress),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperReadingProgressSetArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path.
    pub path: String,
    /// 1-based page the reader is on.
    pub current_page: i64,
    /// Pages in the PDF as the viewer counted them.
    pub page_count: i64,
}

/// Record where the reader is in a paper's PDF. The furthest page only grows,
/// and a manual "finished" mark is never touched.
#[tauri::command]
pub async fn paper_reading_progress_set(
    args: PaperReadingProgressSetArgs,
) -> Result<ReadingProgress, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match service::normalize_paper_path(&args.path).and_then(|path| {
            reading_progress::record_reading_progress(
                &vault,
                &path,
                args.current_page,
                args.page_count,
            )
        }) {
            Ok(progress) => Ok(progress),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperReadingFinishedSetArgs {
    pub vault_path: String,
    /// Vault-relative paper folder path.
    pub path: String,
    pub finished: bool,
}

/// Mark a paper finished (or back to unfinished); pages read are kept.
#[tauri::command]
pub async fn paper_reading_finished_set(
    args: PaperReadingFinishedSetArgs,
) -> Result<ReadingProgress, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match service::normalize_paper_path(&args.path)
            .and_then(|path| reading_progress::set_reading_finished(&vault, &path, args.finished))
        {
            Ok(progress) => Ok(progress),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

pub use super::service::{PaperMoveArgs, PaperMoveResult};
pub use agentero_core::features::paper::catalog::copy_paper::PaperCopyResult;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperCopyArgs {
    pub vault_path: String,
    /// Vault-relative item to duplicate (paper or org folder under `papers/`).
    pub from_rel: String,
    /// Vault-relative destination parent (`papers` or under `papers/`).
    pub dest_parent_rel: String,
}

/// Duplicate a folder into another `papers/` folder (the library's batch
/// "copy to folder"). Never overwrites; the source keeps its links and row.
#[tauri::command]
pub async fn paper_copy(args: PaperCopyArgs) -> Result<PaperCopyResult, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match agentero_core::features::paper::catalog::copy_paper::copy_paper_under(
            &vault,
            &args.from_rel,
            &args.dest_parent_rel,
        ) {
            Ok(result) => Ok(result),
            Err(error) => Err(CommandError::from(error)),
        }
    })
    .await
}

/// Move an item into another `papers/` folder on disk and rewrite matching
/// catalog path prefixes. Never overwrites an existing target.
#[tauri::command]
pub async fn paper_move(
    args: PaperMoveArgs,
    index: State<'_, crate::features::markdown::wiki::WikiIndexState>,
) -> Result<PaperMoveResult, CommandError> {
    super::service::paper_move_service(args, index.handle())
        .await
        .map_err(CommandError::from)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRepathArgs {
    pub vault_path: String,
    /// Vault-relative original path (paper folder, org folder, or file under `papers/`).
    pub from_rel: String,
    /// Vault-relative new path after the move already happened on disk.
    pub to_rel: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRepathResult {
    /// Number of catalog rows whose `path` prefix was rewritten.
    pub count: usize,
}

/// Rewrite catalog `path` prefixes after an item was moved outside the app.
///
/// This does **not** touch the filesystem; it only keeps `papers` rows and
/// `pdf_page_counts` in sync with the new disk layout so titles/metadata are
/// not lost after a Finder/CLI move.
#[tauri::command]
pub async fn paper_repath(args: PaperRepathArgs) -> Result<PaperRepathResult, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match crate::features::paper::catalog::papers::move_under_path(
            &vault,
            &args.from_rel,
            &args.to_rel,
        ) {
            Ok(count) => Ok(PaperRepathResult { count }),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum CatalogChangeKind {
    Properties,
    Papers,
    PropertiesAndPapers,
    Sync,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogChangedPayload {
    vault_id: String,
    kind: CatalogChangeKind,
    source_window: Option<String>,
}

pub(crate) fn emit_catalog_changed(
    app: &AppHandle,
    vault_id: &str,
    kind: CatalogChangeKind,
    source_window: Option<&str>,
) {
    let _ = crate::features::events_contract::emit_global(
        app,
        &crate::features::events_contract::CatalogChangedEvent(CatalogChangedPayload {
            vault_id: vault_id.to_owned(),
            kind,
            source_window: source_window.map(str::to_owned),
        }),
    );
}

// Property writes can commit SQLite before a sidecar or cleanup fails. After
// attempting the mutation, invalidate other windows even on a partial error.
async fn mutate_properties<T: Serialize + Send + 'static>(
    window: tauri::WebviewWindow,
    vault_path: String,
    kind: CatalogChangeKind,
    mutate: impl FnOnce(&Path) -> Result<T, AppError> + Send + 'static,
) -> Result<T, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&vault_path);
        let result = mutate(&vault);
        // Successful property commands patch the caller's local store.
        // A partial failure needs an authoritative reread there too.
        emit_catalog_changed(
            window.app_handle(),
            &vault_path,
            kind,
            result.is_ok().then(|| window.label()),
        );
        match result {
            Ok(value) => Ok(value),
            Err(error) => Err(CommandError::from(error)),
        }
    })
    .await
}

// Custom Properties Commands

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogListPropertiesArgs {
    pub vault_path: String,
}

#[tauri::command]
pub async fn catalog_list_properties(
    args: CatalogListPropertiesArgs,
) -> Result<Vec<properties::CustomProperty>, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match properties::list_properties(&vault) {
            Ok(v) => Ok(v),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCreatePropertyArgs {
    pub vault_path: String,
    pub name: String,
    /// `select` (default) or `text`.
    #[serde(default)]
    pub property_type: Option<String>,
    #[serde(default)]
    pub options: Vec<properties::PropertyOption>,
}

#[tauri::command]
pub async fn catalog_create_property(
    window: tauri::WebviewWindow,
    args: CatalogCreatePropertyArgs,
) -> Result<properties::CustomProperty, CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::Properties,
        move |vault| {
            properties::create_property(
                vault,
                &args.name,
                args.property_type.as_deref().unwrap_or("select"),
                args.options,
            )
        },
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogUpdatePropertyArgs {
    pub vault_path: String,
    pub property: properties::CustomProperty,
}

#[tauri::command]
pub async fn catalog_update_property(
    window: tauri::WebviewWindow,
    args: CatalogUpdatePropertyArgs,
) -> Result<properties::CustomProperty, CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::PropertiesAndPapers,
        move |vault| properties::update_property(vault, &args.property),
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDeletePropertyArgs {
    pub vault_path: String,
    pub property_id: String,
}

#[tauri::command]
pub async fn catalog_delete_property(
    window: tauri::WebviewWindow,
    args: CatalogDeletePropertyArgs,
) -> Result<(), CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::PropertiesAndPapers,
        move |vault| properties::delete_property(vault, &args.property_id),
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSetPaperPropertyArgs {
    pub vault_path: String,
    pub paper_path: String,
    pub property_id: String,
    /// `select`: option id. `text`: raw text. `None` clears the value.
    pub option_id: Option<String>,
}

#[tauri::command]
pub async fn catalog_set_paper_property(
    window: tauri::WebviewWindow,
    args: CatalogSetPaperPropertyArgs,
) -> Result<PaperRecord, CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::Papers,
        move |vault| {
            properties::set_paper_property(
                vault,
                &args.paper_path,
                &args.property_id,
                args.option_id.as_deref(),
            )
        },
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCreateOptionAndSetArgs {
    pub vault_path: String,
    pub paper_path: String,
    pub property_id: String,
    pub option_name: String,
    pub option_color: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCreateOptionAndSetResult {
    pub property: properties::CustomProperty,
    pub paper: PaperRecord,
}

#[tauri::command]
pub async fn catalog_create_option_and_set(
    window: tauri::WebviewWindow,
    args: CatalogCreateOptionAndSetArgs,
) -> Result<CatalogCreateOptionAndSetResult, CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::PropertiesAndPapers,
        move |vault| {
            properties::create_option_and_set(
                vault,
                &args.paper_path,
                &args.property_id,
                &args.option_name,
                args.option_color.as_deref(),
            )
            .map(|(property, paper)| CatalogCreateOptionAndSetResult { property, paper })
        },
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDeletePropertyOptionArgs {
    pub vault_path: String,
    pub property_id: String,
    pub option_id: String,
}

#[tauri::command]
pub async fn catalog_delete_property_option(
    window: tauri::WebviewWindow,
    args: CatalogDeletePropertyOptionArgs,
) -> Result<properties::CustomProperty, CommandError> {
    mutate_properties(
        window,
        args.vault_path,
        CatalogChangeKind::PropertiesAndPapers,
        move |vault| properties::delete_property_option(vault, &args.property_id, &args.option_id),
    )
    .await
}

/// Probe the configured EasyScholar key by querying a stable journal.
/// Returns false when no key is configured, the request fails, or the API
/// rejects the key (non-200 / non-200 code).
#[tauri::command]
pub async fn easy_scholar_probe(app: tauri::AppHandle) -> Result<bool, CommandError> {
    use crate::features::paper::scholar_api::sources::easy_scholar::EasyScholarApi;
    use crate::features::system::settings::AppSettingsStore;
    use tauri::Manager;

    let store = app.state::<AppSettingsStore>();
    let Some(key) = store.easy_scholar_key() else {
        return Ok(false);
    };
    let source = EasyScholarApi::new(key);
    let ok = match source.fetch_raw("Nature").await {
        Ok(json) => json
            .get("code")
            .and_then(|v| v.as_i64())
            .is_some_and(|code| code == 200),
        Err(_) => false,
    };
    Ok(ok)
}
