//! Paper-domain job commands: reconcile, backfill, asset status, layout
//! translation orchestration, and bulk parse-result clearing.
//!
//! Lives under `features::paper::import` so `features::jobs` stays a pure
//! scheduler with zero dependencies on `crate::features::paper::*`.

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use crate::core::vault_session::VaultHolders;
use crate::features::jobs::{
    emit_job_changed, parse_lane, start_enqueued_job, validate_job_paper, JobCenter, JobId,
    JobKind, JobLane, JobSnapshot, JobState,
};
use crate::features::paper::analyze::layout::readiness::{
    read_layout_input_readiness, LayoutInputReadiness,
};
use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobLayoutTranslateEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    /// Rebuild layout before starting this translation, even when the current
    /// sidecar is structurally complete.
    #[serde(default)]
    pub force_layout: bool,
    /// `complete` names a gap-fill started from the partial-translation
    /// action. Any other value is ignored. Joining an active translation
    /// keeps that job's name.
    #[serde(default)]
    pub purpose: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReconcilePaperArgs {
    pub vault_path: String,
    pub path: String,
}

/// Per-paper reconcile (pipeline-orchestration §7.4 入口②): backfill a
/// `ParseBody` job when the paper has a PDF but no TeX and no `PAPER.md`, and
/// a `ParseRefs` job when the cite sidecar is absent. Returns the enqueued
/// jobs (empty when nothing needs doing).
#[tauri::command]
pub async fn job_reconcile_paper(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: JobReconcilePaperArgs,
) -> Result<Vec<JobSnapshot>, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let holders = app.state::<VaultHolders>();
    let Some(session) = holders.session(&vault).await else {
        return Ok(Vec::new());
    };
    if !is_paper_scope_async(&vault, &path).await {
        return Ok(Vec::new());
    }
    // Reconcile defers unconditionally: the recognize runner orchestrates the
    // same backfills against the post-rename path when recognition lands.
    if deferred_if_recognizing(
        &center,
        &vault,
        &path,
        JobKind::ParseBody,
        JobLane::Normal,
        false,
    )
    .await
    .is_some()
    {
        return Ok(Vec::new());
    }
    // This command is also the recovery path for imports made by another
    // process. The watcher normally invalidates CapsCache, but an external
    // copy can race the debounced event or happen before the watcher starts.
    // Reconcile must inspect the current filesystem state unconditionally.
    let caps_handle = (*caps).clone();
    let check_vault = vault.clone();
    let check_path = path.clone();
    let needs_body = tokio::task::spawn_blocking(move || {
        caps_handle.invalidate(&check_vault, &check_path);
        let paper_caps = caps_handle.caps_for(&check_vault, &check_path);
        paper_caps.needs_paper_md()
            || crate::features::paper::catalog::papers::get_by_path(&check_vault, &check_path)
                .ok()
                .flatten()
                .is_some_and(|paper| {
                    agentero_core::features::paper::source::needs_preparation(&check_vault, &paper)
                })
    })
    .await
    .unwrap_or(false);
    let mut enqueued = Vec::new();
    let lane = parse_lane(None);
    if needs_body {
        let job = {
            let Some(_gate) = session.enter().await else {
                return Ok(enqueued);
            };
            center
                .enqueue_parse_body(&vault, &path, lane, false, None)
                .await
        };
        enqueued.push(center.announce_and_start(&app, job).await);
    }
    // Backfill references when the refs domain's registered probe flags the
    // paper (cite sidecar absent).
    if center
        .backfill_needed(JobKind::ParseRefs, &vault, &path)
        .await
    {
        let job = {
            let Some(_gate) = session.enter().await else {
                return Ok(enqueued);
            };
            center.enqueue_parse_refs(&vault, &path, lane, false).await
        };
        enqueued.push(center.announce_and_start(&app, job).await);
    }
    Ok(enqueued)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobBackfillPreviewArgs {
    pub vault_path: String,
}

/// Preview vault-wide backfill and inline local catalog repairs. Never enqueues work.
#[tauri::command]
pub async fn job_backfill_preview(
    args: JobBackfillPreviewArgs,
) -> Result<agentero_core::features::paper::source::backfill::BackfillPreview, CommandError> {
    let vault = try_vault!(&args.vault_path);
    match tauri::async_runtime::spawn_blocking(move || {
        agentero_core::features::paper::source::backfill::preview(&vault)
    })
    .await
    {
        Ok(Ok(preview)) => Ok(preview),
        Ok(Err(error)) => Err(CommandError::from(error)),
        Err(error) => Err(error.to_string().into()),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobBackfillEnqueueArgs {
    pub vault_path: String,
    pub paths: Vec<String>,
}

/// Enqueue only the explicitly confirmed paths, without rescanning the catalog.
#[tauri::command]
pub async fn job_backfill_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobBackfillEnqueueArgs,
) -> Result<u32, CommandError> {
    let vault = try_vault!(&args.vault_path);
    let holders = app.state::<VaultHolders>();
    let Some(session) = holders.session(&vault).await else {
        return Ok(0);
    };
    let mut paths = std::collections::BTreeSet::new();
    // Validate the whole selection before starting any work.
    for path in args.paths {
        match validate_job_paper(&args.vault_path, &path) {
            Ok((_, path)) => {
                paths.insert(path);
            }
            Err(error) => return Err(CommandError::from(error)),
        }
    }
    let mut enqueued = 0;
    for path in paths {
        if deferred_if_recognizing(
            &center,
            &vault,
            &path,
            JobKind::ParseBody,
            JobLane::Idle,
            false,
        )
        .await
        .is_some()
        {
            continue;
        }
        let job = {
            let Some(_gate) = session.enter().await else {
                break;
            };
            center
                .enqueue_parse_body(&vault, &path, JobLane::Idle, false, None)
                .await
        };
        center.announce_and_start(&app, job).await;
        enqueued += 1;
    }
    Ok(enqueued)
}

/// Explicit whole-library repair. Imports use only the paths they committed.
#[tauri::command]
pub async fn job_download_missing_assets(
    app: tauri::AppHandle,
    vault_path: String,
) -> Result<usize, CommandError> {
    let vault = try_vault!(&vault_path);
    enqueue_missing_assets(&app, &vault, None, JobLane::Idle)
        .await
        .map_err(CommandError::from)
}

pub(crate) async fn enqueue_missing_assets(
    app: &tauri::AppHandle,
    vault: &Path,
    paths: Option<Vec<String>>,
    lane: JobLane,
) -> Result<usize, AppError> {
    use crate::features::paper::catalog::{papers, CapsCache};
    let holders = app.state::<VaultHolders>();
    let Some(session) = holders.session(vault).await else {
        return Ok(0);
    };
    let center = app.state::<JobCenter>();
    let caps = app.state::<CapsCache>().inner().clone();
    let root = vault.to_owned();
    let pending = tauri::async_runtime::spawn_blocking(move || -> Result<_, AppError> {
        let records = match paths {
            None => papers::list_all(&root)?,
            Some(paths) => {
                let mut seen = std::collections::HashSet::new();
                let mut records = Vec::new();
                for path in paths {
                    let rel =
                        crate::core::fs::sanitize_vault_rel(&path).map_err(AppError::message)?;
                    if seen.insert(rel.clone()) {
                        if let Some(record) = papers::get_by_path(&root, &rel)? {
                            records.push(record);
                        }
                    }
                }
                records
            }
        };
        let mut pending = Vec::new();
        for paper in records {
            let Ok((dir, rel)) = crate::core::fs::resolve_paper_dir(&root, &paper.path) else {
                continue;
            };
            if caps
                .caps_for(&root, &rel)
                .needs_asset_download(paper.body_source.as_deref())
                || agentero_core::features::paper::source::needs_source(
                    &dir,
                    agentero_core::features::paper::source::arxiv_request(&paper).as_deref(),
                )
            {
                pending.push(rel);
            }
        }
        Ok(pending)
    })
    .await
    .map_err(|error| AppError::message(error.to_string()))??;
    let mut count = 0;
    for path in pending {
        let job = {
            let Some(_gate) = session.enter().await else {
                break;
            };
            center
                .enqueue_download_assets(vault, path, lane, false)
                .await
        };
        center.announce_and_start(app, job).await;
        count += 1;
    }
    Ok(count)
}

/// Request a document translation through the same queue used by imports.
#[tauri::command]
pub async fn job_layout_translate_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLayoutTranslateEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    center.refresh_layout_backend().await;
    let purpose = match args.purpose.as_deref() {
        Some("complete") => Some(serde_json::json!({ "purpose": "complete" })),
        _ => None,
    };
    let (job, changed) =
        enqueue_layout_translation(&center, vault, path, args.force, args.force_layout, purpose)
            .await;
    for snapshot in changed {
        emit_job_changed(&app, snapshot);
    }
    for snapshot in center.focus_layout_translate(&job.id).await {
        emit_job_changed(&app, snapshot);
    }
    center.drain_and_spawn(&app).await;
    Ok(center.snapshot(&job.id).await.unwrap_or(job))
}

pub(crate) async fn enqueue_layout_translation(
    center: &JobCenter,
    vault: PathBuf,
    path: String,
    force: bool,
    force_layout: bool,
    params: Option<serde_json::Value>,
) -> (JobSnapshot, Vec<JobSnapshot>) {
    let paper_dir = vault.join(&path);
    let readiness = tokio::task::spawn_blocking(move || read_layout_input_readiness(&paper_dir))
        .await
        .unwrap_or(LayoutInputReadiness::Incomplete);
    let needs_layout = force_layout || readiness.needs_layout_analysis();
    let active = center.list(Some(&vault), Some(&path)).await;
    let mut changed = Vec::new();
    if force_layout {
        // An explicit reparse replaces this paper's active pipeline. Cancel
        // translation first so it cannot consume a superseded layout result.
        for kind in [JobKind::LayoutTranslate, JobKind::LayoutAnalyze] {
            for job in active.iter().filter(|job| job.kind == kind) {
                if let Some(snapshot) = center.cancel(&job.id).await {
                    changed.push(snapshot);
                }
            }
        }
    } else if let Some(job) = active.into_iter().find(|job| {
        job.kind == JobKind::LayoutTranslate
            && matches!(job.state, JobState::Queued | JobState::Running)
    }) {
        // Keep the active job's label. A later completion or full-document
        // request does not rename the translation that is already queued.
        return (job, changed);
    }
    let job = if !needs_layout {
        center
            .enqueue_core(
                JobKind::LayoutTranslate,
                vault,
                path,
                JobLane::Focus,
                force,
                None,
                params,
            )
            .await
    } else {
        let layout = center
            .enqueue_layout_analyze(
                vault.clone(),
                path.clone(),
                JobLane::Focus,
                force_layout || readiness.force_layout_analysis(),
            )
            .await;
        let translate = center
            .enqueue_layout_translate_after(
                vault,
                path,
                JobLane::Focus,
                force,
                JobId(layout.id.clone()),
                params,
            )
            .await;
        changed.push(layout);
        translate
    };
    (job, changed)
}

#[cfg(test)]
mod layout_translate_tests {
    use super::*;
    use crate::features::jobs::StartOutcome;

    #[tokio::test]
    async fn reparse_replaces_active_layout_and_its_translation_dependency() {
        for previous_force in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let vault = dir.path().to_path_buf();
            let path = "papers/a".to_string();
            let center = JobCenter::new();
            let (old_layout, old_translate) = center
                .enqueue_layout_analysis_with_translate(
                    &vault,
                    &path,
                    JobLane::Normal,
                    previous_force,
                    true,
                )
                .await;
            let old_translate = old_translate.unwrap();
            let running = match center.try_start(&old_layout.id).await {
                StartOutcome::Started(job) => job,
                other => panic!("expected running layout, got {other:?}"),
            };
            let unrelated = center
                .enqueue_layout_analyze(&vault, "papers/b", JobLane::Normal, false)
                .await;
            let body = center
                .enqueue_parse_body(&vault, &path, JobLane::Normal, false, None)
                .await;

            let (translate, changed) =
                enqueue_layout_translation(&center, vault, path, false, true, None).await;
            let layout = changed
                .iter()
                .find(|job| job.kind == JobKind::LayoutAnalyze && job.state == JobState::Queued)
                .unwrap();
            assert_ne!(layout.id, old_layout.id);
            assert_ne!(translate.id, old_translate.id);
            assert!(layout.force);
            assert!(!translate.force, "completed translations remain reusable");
            assert_eq!(translate.depends_on, vec![layout.id.clone()]);
            assert!(running.cancel_token.is_cancelled());
            assert_eq!(
                center.snapshot(&old_layout.id).await.unwrap().state,
                JobState::Cancelled
            );
            assert_eq!(
                center.snapshot(&old_translate.id).await.unwrap().state,
                JobState::Cancelled
            );
            assert_eq!(
                center.snapshot(&unrelated.id).await.unwrap().state,
                JobState::Queued
            );
            assert_eq!(
                center.snapshot(&body.id).await.unwrap().state,
                JobState::Queued
            );
            assert!(matches!(
                center.try_start(&translate.id).await,
                StartOutcome::Waiting
            ));
            assert!(matches!(
                center.try_start(&layout.id).await,
                StartOutcome::Started(_)
            ));
        }
    }

    #[tokio::test]
    async fn reparse_cancels_a_running_translation_before_queuing_new_layout() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_path_buf();
        let path = "papers/a".to_string();
        let center = JobCenter::new();
        let layout = center
            .enqueue_layout_analyze(&vault, &path, JobLane::Normal, false)
            .await;
        assert!(matches!(
            center.try_start(&layout.id).await,
            StartOutcome::Started(_)
        ));
        center
            .job_report(
                &layout.id,
                Some(100.0),
                None,
                None,
                Some(JobState::Succeeded),
            )
            .await
            .unwrap();
        let translate = center
            .enqueue_layout_translate_after(
                &vault,
                &path,
                JobLane::Normal,
                false,
                super::JobId(layout.id),
                None,
            )
            .await;
        let running = match center.try_start(&translate.id).await {
            StartOutcome::Started(job) => job,
            other => panic!("expected running translation, got {other:?}"),
        };

        let (replacement, changed) =
            enqueue_layout_translation(&center, vault, path, false, true, None).await;
        assert_ne!(replacement.id, translate.id);
        assert!(running.cancel_token.is_cancelled());
        assert_eq!(changed[0].id, translate.id);
        assert_eq!(changed[0].state, JobState::Cancelled);
        assert!(matches!(
            center.try_start(&replacement.id).await,
            StartOutcome::Waiting
        ));
    }

    #[tokio::test]
    async fn ordinary_translation_joins_an_active_pipeline() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_path_buf();
        let path = "papers/a".to_string();
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(&vault, &path, JobLane::Normal, false, true)
            .await;
        let translate = translate.unwrap();

        let (joined, changed) =
            enqueue_layout_translation(&center, vault, path, false, false, None).await;
        assert_eq!(joined.id, translate.id);
        assert!(changed.is_empty());
        assert_eq!(
            center.snapshot(&layout.id).await.unwrap().state,
            JobState::Queued
        );
    }

    #[tokio::test]
    async fn completion_purpose_labels_a_new_job_and_join_keeps_the_active_label() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_path_buf();
        let center = JobCenter::new();
        let complete = serde_json::json!({ "purpose": "complete" });

        let (job, _) = enqueue_layout_translation(
            &center,
            vault.clone(),
            "papers/a".to_string(),
            false,
            false,
            Some(complete.clone()),
        )
        .await;
        assert_eq!(
            job.params.as_ref().and_then(|params| params.get("purpose")),
            Some(&serde_json::json!("complete"))
        );

        let (joined_full, changed) = enqueue_layout_translation(
            &center,
            vault.clone(),
            "papers/a".to_string(),
            false,
            false,
            None,
        )
        .await;
        assert_eq!(joined_full.id, job.id);
        assert!(changed.is_empty());
        assert_eq!(
            joined_full
                .params
                .as_ref()
                .and_then(|params| params.get("purpose"))
                .and_then(|value| value.as_str()),
            Some("complete")
        );

        let (full, _) = enqueue_layout_translation(
            &center,
            vault.clone(),
            "papers/b".to_string(),
            false,
            false,
            None,
        )
        .await;
        assert!(full
            .params
            .as_ref()
            .and_then(|params| params.get("purpose"))
            .is_none());
        let (still_full, _) = enqueue_layout_translation(
            &center,
            vault,
            "papers/b".to_string(),
            false,
            false,
            Some(complete),
        )
        .await;
        assert_eq!(still_full.id, full.id);
        assert!(still_full
            .params
            .as_ref()
            .and_then(|params| params.get("purpose"))
            .is_none());
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobPaperAssetsStatusArgs {
    pub vault_path: String,
    pub path: String,
}

/// Local asset presence for one paper (post-`DownloadAssets` follow-ups:
/// paper-reader gate + activity telemetry).
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperAssetsStatus {
    pub pdf: bool,
    pub tex: bool,
    pub paper_md: bool,
}

#[tauri::command]
pub async fn job_paper_assets_status(
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: JobPaperAssetsStatusArgs,
) -> Result<PaperAssetsStatus, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let caps_handle = (*caps).clone();
    let status = match tauri::async_runtime::spawn_blocking(move || {
        let paper_caps = caps_handle.caps_for(&vault, &path);
        PaperAssetsStatus {
            pdf: paper_caps.has_pdf(),
            tex: paper_caps.has_tex,
            paper_md: paper_caps.has_paper_md,
        }
    })
    .await
    {
        Ok(status) => status,
        Err(e) => {
            return Err(CommandError::from(AppError::message(format!(
                "paper assets status failed: {e}"
            ))))
        }
    };
    Ok(status)
}

/// Which generated parse artifacts a bulk clear/reparse command touches.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ParseResultScope {
    Layout,
    Paper,
    All,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClearParseResultsArgs {
    pub vault_path: String,
    pub scope: ParseResultScope,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClearParseResultsResult {
    pub papers_scanned: u32,
    pub files_removed: u32,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClearAndReparseResult {
    pub papers_scanned: u32,
    pub files_removed: u32,
    pub layout_enqueued: u32,
    pub paper_enqueued: u32,
}

const LAYOUT_SIDECAR_FILES: &[&str] = &["layout.json", "layout-index.json"];
const PAPER_MD_FILE: &str = "PAPER.md";

fn remove_file_best_effort(path: &Path) -> Result<bool, AppError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(AppError::from(e)),
    }
}

/// Cancel queued/running jobs whose output files we are about to delete, so the
/// deletion is not immediately undone by a late runner write. Layout scope also
/// cancels translation: it would otherwise keep writing a sidecar for the
/// layout that is being replaced.
async fn cancel_related_parse_jobs(
    app: &tauri::AppHandle,
    center: &JobCenter,
    vault: &Path,
    scope: ParseResultScope,
) {
    let relevant_kinds: &[JobKind] = match scope {
        ParseResultScope::Layout => &[JobKind::LayoutAnalyze, JobKind::LayoutTranslate],
        ParseResultScope::Paper => &[JobKind::ParseBody],
        ParseResultScope::All => &[
            JobKind::LayoutAnalyze,
            JobKind::LayoutTranslate,
            JobKind::ParseBody,
        ],
    };
    let jobs = center.list(Some(vault), None).await;
    let mut cancelled_any = false;
    for job in jobs {
        if !matches!(job.state, JobState::Queued | JobState::Running) {
            continue;
        }
        if !relevant_kinds.contains(&job.kind) {
            continue;
        }
        if let Some(snapshot) = center.cancel(&job.id).await {
            emit_job_changed(app, snapshot);
            cancelled_any = true;
        }
    }
    if cancelled_any {
        center.drain_and_spawn(app).await;
    }
}

/// Shared core: scan the catalog, delete the requested artifacts, invalidate
/// the capability cache, and return the affected paper paths for reparse.
async fn clear_parse_results_core(
    vault_path: &str,
    scope: ParseResultScope,
    caps: &crate::features::paper::catalog::CapsCache,
    app: &tauri::AppHandle,
    center: &JobCenter,
) -> Result<(PathBuf, u32, u32, Vec<String>), AppError> {
    if crate::core::remote::parse_remote_handle(vault_path).is_some() {
        return Err(AppError::message(
            "clearing parse results is only supported for local vaults",
        ));
    }

    let raw_vault = vault_path.to_string();
    let vault = tokio::task::spawn_blocking(move || crate::core::fs::resolve_vault(&raw_vault))
        .await
        .map_err(|e| AppError::message(format!("resolve vault failed: {e}")))??;
    center.refresh_layout_backend().await;
    cancel_related_parse_jobs(app, center, &vault, scope).await;

    let work_vault = vault.clone();
    let caps_handle = caps.clone();
    let (papers_scanned, files_removed, affected_paths) =
        tokio::task::spawn_blocking(move || -> Result<(u32, u32, Vec<String>), AppError> {
            let papers =
                crate::features::paper::catalog::papers::list_all(&work_vault).unwrap_or_default();
            let papers_scanned = papers.len() as u32;
            let mut files_removed = 0u32;
            let mut affected_paths = Vec::with_capacity(papers.len());

            for paper in papers {
                let paper_dir = work_vault.join(&paper.path);
                if !paper_dir.is_dir() {
                    continue;
                }
                affected_paths.push(paper.path.clone());

                if matches!(scope, ParseResultScope::Layout | ParseResultScope::All) {
                    let source_dir = paper_dir.join("source");
                    for file in LAYOUT_SIDECAR_FILES {
                        if remove_file_best_effort(&source_dir.join(file))? {
                            files_removed += 1;
                        }
                    }
                }

                if matches!(scope, ParseResultScope::Paper | ParseResultScope::All)
                    && remove_file_best_effort(&paper_dir.join(PAPER_MD_FILE))?
                {
                    files_removed += 1;
                }
                if matches!(scope, ParseResultScope::Paper | ParseResultScope::All) {
                    agentero_core::features::paper::source::reconcile_body(
                        &work_vault,
                        &paper.path,
                    )?;
                }
            }

            caps_handle.clear_vault(&work_vault);
            Ok((papers_scanned, files_removed, affected_paths))
        })
        .await
        .map_err(|e| AppError::message(format!("clear parse results failed: {e}")))??;

    Ok((vault, papers_scanned, files_removed, affected_paths))
}

/// Delete generated layout/paper parse artifacts for every paper in the vault.
#[tauri::command]
pub async fn clear_parse_results(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: ClearParseResultsArgs,
) -> Result<ClearParseResultsResult, CommandError> {
    match clear_parse_results_core(&args.vault_path, args.scope, &caps, &app, &center).await {
        Ok((_, papers_scanned, files_removed, _)) => Ok(ClearParseResultsResult {
            papers_scanned,
            files_removed,
        }),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Delete generated parse artifacts and enqueue force reparse jobs for the
/// affected papers. Uses the idle lane so the bulk work does not starve focus.
#[tauri::command]
pub async fn clear_and_reparse(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: ClearParseResultsArgs,
) -> Result<ClearAndReparseResult, CommandError> {
    let holders = app.state::<VaultHolders>();
    let root = try_vault!(&args.vault_path);
    let session = holders
        .session(&root)
        .await
        .ok_or_else(|| AppError::message("vault closed"))?;
    let (vault, papers_scanned, files_removed, affected_paths) =
        match clear_parse_results_core(&args.vault_path, args.scope, &caps, &app, &center).await {
            Ok(result) => result,
            Err(e) => return Err(CommandError::from(e)),
        };

    let mut layout_enqueued = 0u32;
    let mut paper_enqueued = 0u32;
    let auto_translate = matches!(args.scope, ParseResultScope::Layout | ParseResultScope::All)
        && app
            .state::<crate::features::system::settings::AppSettingsStore>()
            .auto_translate_import();

    for path in affected_paths {
        if matches!(args.scope, ParseResultScope::Layout | ParseResultScope::All) {
            let (layout, translate) = {
                let Some(_gate) = session.enter().await else {
                    break;
                };
                center
                    .enqueue_layout_analysis_with_translate(
                        &vault,
                        &path,
                        JobLane::Idle,
                        true,
                        auto_translate,
                    )
                    .await
            };
            center.announce_and_start(&app, layout).await;
            if let Some(translate) = translate {
                emit_job_changed(&app, translate.clone());
                start_enqueued_job(&app, &center, &translate).await;
            }
            layout_enqueued += 1;
        }
        if matches!(args.scope, ParseResultScope::Paper | ParseResultScope::All) {
            let job = {
                let Some(_gate) = session.enter().await else {
                    break;
                };
                center
                    .enqueue_parse_body(&vault, &path, JobLane::Idle, true, None)
                    .await
            };
            center.announce_and_start(&app, job).await;
            paper_enqueued += 1;
        }
    }

    Ok(ClearAndReparseResult {
        papers_scanned,
        files_removed,
        layout_enqueued,
        paper_enqueued,
    })
}

/// Shared enqueue args for kinds that take no extra parameters
/// (ParseRefs / LayoutAnalyze / DownloadAssets).
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
}

/// `layoutAnalyze` enqueue args. `auto_translate` asks the Host to queue a
/// dependent `layoutTranslate` when Settings → Translate → auto-translate after
/// layout analysis is on. Import, download, and manual reparse set it. Opening
/// a paper leaves it false.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobLayoutAnalyzeEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub auto_translate: bool,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobParseBodyEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub task_id: Option<String>,
}

pub(crate) async fn is_paper_scope_async(vault: &Path, path: &str) -> bool {
    let vault = vault.to_path_buf();
    let path = path.to_string();
    tokio::task::spawn_blocking(move || {
        agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path)
    })
    .await
    .unwrap_or(false)
}

/// While metadata recognition is queued or running for a paper, non-forced
/// parse / layout enqueues are deferred: recognition may rename the paper
/// folder, and the recognize runner re-orchestrates those jobs against the
/// final path once it lands. Returns the skipped snapshot to surface, or None
/// when the enqueue may proceed.
pub(crate) async fn deferred_if_recognizing(
    center: &JobCenter,
    vault: &Path,
    path: &str,
    kind: JobKind,
    lane: JobLane,
    force: bool,
) -> Option<JobSnapshot> {
    if force
        || !center
            .has_active_job_of_kind(vault, path, JobKind::RecognizeMetadata)
            .await
    {
        return None;
    }
    log::info!(
        target: "agentero::jobs",
        "{kind:?} enqueue deferred on paper {path}: RecognizeMetadata is active"
    );
    Some(JobSnapshot::skipped(
        kind,
        vault.to_string_lossy().to_string(),
        Some(path.to_string()),
        lane,
        "deferred: recognition active",
    ))
}

#[tauri::command]
pub async fn job_parse_refs_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if !is_paper_scope_async(&vault, &path).await {
        return Ok(JobSnapshot::skipped(
            JobKind::ParseRefs,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        ));
    }
    if let Some(snapshot) =
        deferred_if_recognizing(&center, &vault, &path, JobKind::ParseRefs, lane, args.force).await
    {
        return Ok(snapshot);
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_parse_refs(&vault, &path, lane, args.force)
        })
        .await)
}

#[tauri::command]
pub async fn job_parse_body_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobParseBodyEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if let Some(snapshot) =
        deferred_if_recognizing(&center, &vault, &path, JobKind::ParseBody, lane, args.force).await
    {
        return Ok(snapshot);
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_parse_body(&vault, &path, lane, args.force, args.task_id)
        })
        .await)
}

#[tauri::command]
pub async fn job_layout_analyze_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLayoutAnalyzeEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    if let Some(snapshot) = deferred_if_recognizing(
        &center,
        &vault,
        &path,
        JobKind::LayoutAnalyze,
        parse_lane(args.lane),
        args.force,
    )
    .await
    {
        return Ok(snapshot);
    }
    // A forced reparse replaces this paper's layout. Cancel translation first
    // so it cannot write a sidecar for the layout that is about to be replaced.
    if args.force {
        let active = center.list(Some(&vault), Some(&path)).await;
        for kind in [JobKind::LayoutTranslate, JobKind::LayoutAnalyze] {
            for job in active.iter().filter(|job| job.kind == kind) {
                if !matches!(job.state, JobState::Queued | JobState::Running) {
                    continue;
                }
                if let Some(snapshot) = center.cancel(&job.id).await {
                    emit_job_changed(&app, snapshot);
                }
            }
        }
    }
    // Callers that should follow the setting pass `auto_translate`. The Host
    // still reads the setting, so the renderer does not mirror it.
    let auto_translate = args.auto_translate
        && app
            .state::<crate::features::system::settings::AppSettingsStore>()
            .auto_translate_import();
    center.refresh_layout_backend().await;
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            &vault,
            &path,
            parse_lane(args.lane),
            args.force,
            auto_translate,
        )
        .await;
    if let Some(translate) = translate {
        // Queued behind the layout job; its own `job:changed` carries the row.
        emit_job_changed(&app, translate.clone());
        // Layout may have settled between the two enqueues (dedupe hit on a
        // running job); the finish event would then never wake the dependent.
        start_enqueued_job(&app, &center, &translate).await;
    }
    Ok(center.announce_and_start(&app, layout).await)
}

#[tauri::command]
pub async fn job_download_assets_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_download_assets(&vault, &path, lane, args.force)
        })
        .await)
}

/// A reader needs both the page walk and the index consumed by `paper regions`.
/// An intact layout with a missing index only needs the analyzer's cache path.
fn paper_read_needs_layout(vault: &Path, path: &str) -> bool {
    let dir = vault.join(path);
    if !agentero_core::features::paper::capabilities::has_local_pdf(&dir) {
        return false;
    }
    if read_layout_input_readiness(&dir).needs_layout_analysis() {
        return true;
    }
    let Ok(index) =
        agentero_core::features::pdf::layout_index::list_regions(vault, path, &[], None)
    else {
        return true;
    };
    index.items.iter().any(|item| {
        item.image.as_deref().is_none_or(|image| {
            !agentero_core::features::pdf::layout_images::existing_region_image_file(&dir, image)
        })
    })
}

/// Desktop and CLI reads share the same dependency and never trigger automatic translation.
pub(crate) async fn submit_paper_read(
    app: &tauri::AppHandle,
    center: &JobCenter,
    vault: &Path,
    path: &str,
    lane: JobLane,
    force: bool,
) -> JobSnapshot {
    let active = center.list_filtered(Some(vault), Some(path), true).await;
    if let Some(read) = active.iter().find(|job| job.kind == JobKind::PaperRead) {
        return read.clone();
    }

    // A forced reparse can leave a valid old index on disk. Wait for it
    // regardless of its force flag, without announcing the same job twice.
    let dependency = if let Some(layout) = active
        .into_iter()
        .find(|job| job.kind == JobKind::LayoutAnalyze)
    {
        Some(JobId(layout.id))
    } else {
        let root = vault.to_owned();
        let rel = path.to_owned();
        let needs_layout =
            tokio::task::spawn_blocking(move || paper_read_needs_layout(&root, &rel))
                .await
                .unwrap_or(true);
        if needs_layout {
            center.refresh_layout_backend().await;
            let layout = center
                .enqueue_layout_analyze(vault, path, lane, false)
                .await;
            let id = JobId(layout.id.clone());
            emit_job_changed(app, layout);
            Some(id)
        } else {
            None
        }
    };
    center
        .submit_and_spawn(app, || {
            center.enqueue_paper_read(vault, path, lane, force, dependency)
        })
        .await
}

#[tauri::command]
pub async fn job_paper_read_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    Ok(submit_paper_read(&app, &center, &vault, &path, lane, args.force).await)
}

#[tauri::command]
pub async fn job_jev_smart_highlights_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_jev_smart_highlights(&vault, &path, lane, args.force)
        })
        .await)
}
