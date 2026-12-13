use crate::app::command_util::try_vault_ok;
use crate::core::error::{map_err, ApiResult, AppError};
use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

use super::{
    emit_job_changed, layout_readiness::read_layout_input_readiness, parse_lane,
    start_enqueued_job, JobCenter, JobKind, JobLane, JobSnapshot, JobState, StartOutcome,
};

/// Validate the command's (vault, paper) pair or early-return the IPC error
/// object. Module-local: only job commands validate against the catalog.
macro_rules! try_job_paper {
    ($args:expr) => {
        match $crate::features::jobs::validate_job_paper(&$args.vault_path, &$args.path) {
            Ok(valid) => valid,
            Err(err) => return Ok($crate::core::error::map_err(err)),
        }
    };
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

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobFocusPaperArgs {
    pub vault_path: String,
    pub path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobListArgs {
    #[serde(default)]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReorderArgs {
    pub job_ids: Vec<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReportArgs {
    pub job_id: String,
    #[serde(default)]
    pub progress: Option<f32>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub state: Option<JobState>,
    #[serde(default)]
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
}

/// Announce an enqueued job (`job:changed`) and start it when its kind has a
/// free slot and its dependencies are ready. Returns the enqueued snapshot.
async fn start_or_hold(
    app: &tauri::AppHandle,
    center: &JobCenter,
    snapshot: JobSnapshot,
) -> JobSnapshot {
    emit_job_changed(app, snapshot.clone());
    match center.try_start(&snapshot.id).await {
        StartOutcome::Started(started) => center.spawn_runner(app, started),
        StartOutcome::Skipped(skipped) => emit_job_changed(app, skipped),
        StartOutcome::Waiting => {}
    }
    snapshot
}

/// Shared enqueue tail: await the enqueue future, then announce the snapshot
/// and start it when its kind has a free slot and dependencies are ready.
async fn start_enqueued(
    app: &tauri::AppHandle,
    center: &JobCenter,
    enqueue: impl std::future::Future<Output = JobSnapshot>,
) -> ApiResult<JobSnapshot> {
    ApiResult::ok(start_or_hold(app, center, enqueue.await).await)
}

/// While metadata recognition is queued or running for a paper, non-forced
/// parse / layout enqueues are deferred: recognition may rename the paper
/// folder, and the recognize runner re-orchestrates those jobs against the
/// final path once it lands. Returns the skipped snapshot to surface, or None
/// when the enqueue may proceed.
async fn deferred_if_recognizing(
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
#[specta::specta]
pub async fn job_parse_refs_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    let lane = parse_lane(args.lane);
    if !agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path) {
        return Ok(ApiResult::ok(JobSnapshot::skipped(
            JobKind::ParseRefs,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        )));
    }
    if let Some(snapshot) =
        deferred_if_recognizing(&center, &vault, &path, JobKind::ParseRefs, lane, args.force).await
    {
        return Ok(ApiResult::ok(snapshot));
    }
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_parse_refs(&vault, &path, lane, args.force),
    )
    .await)
}

/// Enqueue a tier-2 claim entailment check: every in-text claim is verified
/// against the cited paper's full text through the configured decision
/// provider; verdicts merge into the citation-check sidecar.
#[tauri::command]
#[specta::specta]
pub async fn job_claim_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    let lane = parse_lane(args.lane);
    if !agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path) {
        return Ok(ApiResult::ok(JobSnapshot::skipped(
            JobKind::ClaimCheck,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        )));
    }
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_claim_check(&vault, &path, lane, args.force),
    )
    .await)
}

/// Enqueue a citation existence check: every parsed reference is resolved
/// against Semantic Scholar / Crossref / OpenAlex and the verdicts persist
/// to `source/agentero-citation-check.json`.
#[tauri::command]
#[specta::specta]
pub async fn job_citation_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    let lane = parse_lane(args.lane);
    if !agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path) {
        return Ok(ApiResult::ok(JobSnapshot::skipped(
            JobKind::CitationCheck,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        )));
    }
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_citation_check(&vault, &path, lane, args.force),
    )
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn job_parse_body_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobParseBodyEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    if let Some(snapshot) = deferred_if_recognizing(
        &center,
        &vault,
        &path,
        JobKind::ParseBody,
        parse_lane(args.lane),
        args.force,
    )
    .await
    {
        return Ok(ApiResult::ok(snapshot));
    }
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_parse_body(
            &vault,
            &path,
            parse_lane(args.lane),
            args.force,
            args.task_id,
        ),
    )
    .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReconcilePaperArgs {
    pub vault_path: String,
    pub path: String,
}

/// Shared backfill: enqueue a job via `enqueue` on `lane` and start it if a
/// slot is free. Returns the enqueued snapshot.
async fn enqueue_backfill<F, Fut>(
    app: &tauri::AppHandle,
    center: &JobCenter,
    lane: JobLane,
    enqueue: F,
) -> JobSnapshot
where
    F: FnOnce(JobLane) -> Fut,
    Fut: std::future::Future<Output = JobSnapshot>,
{
    let snapshot = enqueue(lane).await;
    start_or_hold(app, center, snapshot).await
}

/// Per-paper reconcile (pipeline-orchestration §7.4 入口②): backfill a
/// `ParseBody` job when the paper has a PDF but no TeX and no `PAPER.md`, and
/// a `ParseRefs` job when the cite sidecar is absent. Returns the enqueued
/// jobs (empty when nothing needs doing).
#[tauri::command]
#[specta::specta]
pub async fn job_reconcile_paper(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: JobReconcilePaperArgs,
) -> Result<ApiResult<Vec<JobSnapshot>>, String> {
    let (vault, path) = try_job_paper!(args);
    if !agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path) {
        return Ok(ApiResult::ok(Vec::new()));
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
        return Ok(ApiResult::ok(Vec::new()));
    }
    // This command is also the recovery path for imports made by another
    // process. The watcher normally invalidates CapsCache, but an external
    // copy can race the debounced event or happen before the watcher starts.
    // Reconcile must inspect the current filesystem state unconditionally.
    caps.invalidate(&vault, &path);
    let paper_caps = caps.caps_for(&vault, &path);
    let mut enqueued = Vec::new();
    if paper_caps.needs_paper_md()
        || crate::features::paper::catalog::papers::get_by_path(&vault, &path)
            .ok()
            .flatten()
            .is_some_and(|paper| {
                agentero_core::features::paper::source::needs_preparation(&vault, &paper)
            })
    {
        enqueued.push(
            enqueue_backfill(&app, &center, parse_lane(None), |lane| {
                center.enqueue_parse_body(&vault, &path, lane, false, None)
            })
            .await,
        );
    }
    // Backfill references when the refs domain's registered probe flags the
    // paper (cite sidecar absent).
    if center
        .backfill_needed(JobKind::ParseRefs, &vault, &path)
        .await
    {
        enqueued.push(
            enqueue_backfill(&app, &center, parse_lane(None), |lane| {
                center.enqueue_parse_refs(&vault, &path, lane, false)
            })
            .await,
        );
    }
    Ok(ApiResult::ok(enqueued))
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobBackfillPreviewArgs {
    pub vault_path: String,
}

/// Preview vault-wide backfill and inline local catalog repairs. Never enqueues work.
#[tauri::command]
#[specta::specta]
pub async fn job_backfill_preview(
    args: JobBackfillPreviewArgs,
) -> Result<ApiResult<agentero_core::features::paper::source::backfill::BackfillPreview>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    match tauri::async_runtime::spawn_blocking(move || {
        agentero_core::features::paper::source::backfill::preview(&vault)
    })
    .await
    {
        Ok(Ok(preview)) => Ok(ApiResult::ok(preview)),
        Ok(Err(error)) => Ok(map_err(error)),
        Err(error) => Err(error.to_string()),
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
#[specta::specta]
pub async fn job_backfill_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobBackfillEnqueueArgs,
) -> Result<ApiResult<u32>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    let mut paths = std::collections::BTreeSet::new();
    // Validate the whole selection before starting any work.
    for path in args.paths {
        match super::validate_job_paper(&args.vault_path, &path) {
            Ok((_, path)) => {
                paths.insert(path);
            }
            Err(error) => return Ok(map_err(error)),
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
        enqueue_backfill(&app, &center, JobLane::Idle, |lane| {
            center.enqueue_parse_body(&vault, &path, lane, false, None)
        })
        .await;
        enqueued += 1;
    }
    Ok(ApiResult::ok(enqueued))
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobPapersNeedingAssetsArgs {
    pub vault_path: String,
}

/// Vault-relative paths of papers still missing local assets, per §8.4 CapsCache
/// (replaces the frontend `collectPapersNeedingAssetDownload` tree walk). A
/// paper needs a download when it has no PDF, or its body is unknown (no
/// catalog `body_source`) and it has neither TeX nor `PAPER.md`.
#[tauri::command]
#[specta::specta]
pub async fn job_papers_needing_assets(
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: JobPapersNeedingAssetsArgs,
) -> Result<ApiResult<Vec<String>>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    let caps_handle = (*caps).clone();
    let scan_vault = vault.clone();
    let needing = tauri::async_runtime::spawn_blocking(move || {
        let Ok(papers) = crate::features::paper::catalog::papers::list_all(&scan_vault) else {
            return Vec::new();
        };
        papers
            .into_iter()
            .filter(|paper| {
                let caps = caps_handle.caps_for(&scan_vault, &paper.path);
                caps.needs_asset_download(paper.body_source.as_deref())
                    || agentero_core::features::paper::source::needs_source(
                        &scan_vault.join(&paper.path),
                        agentero_core::features::paper::source::arxiv_request(paper).as_deref(),
                    )
            })
            .map(|paper| paper.path)
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    Ok(ApiResult::ok(needing))
}

/// Request a document translation through the same queue used by imports.
#[tauri::command]
#[specta::specta]
pub async fn job_layout_translate_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLayoutTranslateEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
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
    Ok(ApiResult::ok(center.snapshot(&job.id).await.unwrap_or(job)))
}

async fn enqueue_layout_translation(
    center: &JobCenter,
    vault: PathBuf,
    path: String,
    force: bool,
    force_layout: bool,
    params: Option<serde_json::Value>,
) -> (JobSnapshot, Vec<JobSnapshot>) {
    let readiness = read_layout_input_readiness(&vault.join(&path));
    let needs_layout = force_layout || readiness.needs_layout_analysis();
    let active = center.list(Some(&vault), Some(&path)).await;
    let mut changed = Vec::new();
    if force_layout {
        // An explicit reparse replaces this paper's active pipeline. Cancel
        // translation first so it cannot consume a superseded layout result.
        for kind in [JobKind::LayoutTranslate, JobKind::LayoutAnalyze] {
            for job in active.iter().filter(|job| job.kind == kind) {
                if center.cancel(&job.id).await {
                    if let Some(snapshot) = center.snapshot(&job.id).await {
                        changed.push(snapshot);
                    }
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
                super::JobId(layout.id.clone()),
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
                super::super::JobId(layout.id),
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
pub struct JobRendererClaimArgs {
    pub job_id: String,
}

/// Claim a running renderer-executed job for the calling window. Rust
/// broadcasts every `job:offer` to all windows; only the first claimer runs
/// the frontend executor, so uploads / cloud calls happen once per job.
#[tauri::command]
#[specta::specta]
pub async fn job_renderer_claim(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    args: JobRendererClaimArgs,
) -> Result<ApiResult<bool>, String> {
    Ok(ApiResult::ok(
        center.claim_renderer(&args.job_id, window.label()).await,
    ))
}

#[tauri::command]
#[specta::specta]
pub async fn job_layout_analyze_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLayoutAnalyzeEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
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
        return Ok(ApiResult::ok(snapshot));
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
                if center.cancel(&job.id).await {
                    if let Some(snapshot) = center.snapshot(&job.id).await {
                        emit_job_changed(&app, snapshot);
                    }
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
    Ok(ApiResult::ok(start_or_hold(&app, &center, layout).await))
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobLatexCompileEnqueueArgs {
    pub vault_path: String,
    /// Absolute, or vault-relative .tex source path.
    pub tex_path: String,
    /// Engine id from the picker (pdflatex / xelatex / lualatex).
    pub engine: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub build: Option<crate::features::compile::types::LatexBuildOptions>,
}

#[tauri::command]
#[specta::specta]
pub async fn job_latex_compile_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLatexCompileEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    // The .tex source is addressed by absolute path (it can live anywhere in
    // the vault, including outside papers/); resolve vault-relative input.
    let raw = Path::new(&args.tex_path);
    let tex_path = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        vault.join(raw)
    };
    if !tex_path.is_file() {
        return Ok(map_err(AppError::message(format!(
            "tex file not found: {}",
            tex_path.display()
        ))));
    }
    let tex_path = tex_path.to_string_lossy().to_string();
    let params =
        serde_json::json!({ "texPath": tex_path, "engine": args.engine, "build": args.build });
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_latex_compile(
            &vault,
            &tex_path,
            parse_lane(args.lane),
            args.force,
            Some(params),
        ),
    )
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn job_download_assets_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_download_assets(&vault, &path, parse_lane(args.lane), args.force),
    )
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn job_jev_smart_highlights_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let (vault, path) = try_job_paper!(args);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_jev_smart_highlights(&vault, &path, parse_lane(args.lane), args.force),
    )
    .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobImportEnqueueArgs {
    pub vault_path: String,
    /// Vault-relative destination folder (`parentDir`); imports have no paper
    /// dir yet, so this is not validated against the catalog.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    /// Mode + source identifiers; participates in the dedupe fingerprint.
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Enqueue a renderer-orchestrated import (magic wand / local PDF / plaza /
/// papers.cool). Only the vault is resolved — the paper folder does not exist
/// yet — and the frontend executor drives the multi-command orchestration.
#[tauri::command]
#[specta::specta]
pub async fn job_import_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobImportEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_import(
            &vault,
            args.path.unwrap_or_default(),
            parse_lane(args.lane),
            args.force,
            args.params,
        ),
    )
    .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobConnectorSyncEnqueueArgs {
    pub vault_path: String,
    /// Vault-relative paper folder the attachment lands in. Not validated
    /// against the catalog: the Connector commits the paper and starts the
    /// attachment save in the same request, so the row may not be visible yet.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    /// `connector:progress` key + title; participates in the dedupe fingerprint.
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Enqueue a Zotero Connector attachment save. The Host writes the attachment
/// and streams `connector:progress`; the renderer relays that stream into this
/// job so the task panel row comes from the JobCenter projection.
#[tauri::command]
#[specta::specta]
pub async fn job_connector_sync_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobConnectorSyncEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_connector_sync(
            &vault,
            args.path.unwrap_or_default(),
            parse_lane(args.lane),
            args.force,
            args.params,
        ),
    )
    .await)
}

/// Shared args for the vault-scope renderer kinds (`CitingScan` / `LibraryIo`
/// / `MetadataRefresh`): the target is the vault (or an operation on it), not
/// a single paper, so `path` stays empty and `params` carries the payload that
/// feeds the dedupe fingerprint.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobVaultScopeEnqueueArgs {
    pub vault_path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Enqueue the reverse-citation scan ("papers citing my library"). The
/// renderer executor drives `library_citing_scan` under the job id.
#[tauri::command]
#[specta::specta]
pub async fn job_citing_scan_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobVaultScopeEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_citing_scan(&vault, parse_lane(args.lane), args.force, args.params),
    )
    .await)
}

/// Enqueue a bibliography import / export (`params.op`); dialog-driven, so the
/// renderer executor owns the flow.
#[tauri::command]
#[specta::specta]
pub async fn job_library_io_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobVaultScopeEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_library_io(&vault, parse_lane(args.lane), args.force, args.params),
    )
    .await)
}

/// Enqueue a bulk metadata refresh; `params.papers` (`[{ path, query }]`)
/// joins the dedupe fingerprint and drives the renderer executor's batch.
#[tauri::command]
#[specta::specta]
pub async fn job_metadata_refresh_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobVaultScopeEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    let vault = try_vault_ok!(&args.vault_path);
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_metadata_refresh(&vault, parse_lane(args.lane), args.force, args.params),
    )
    .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobModelDownloadEnqueueArgs {
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
}

/// Enqueue the global layout-model download (XDG cache; no vault/paper
/// target). Concurrent triggers dedupe into one active `ModelDownload` job
/// whose Host runner streams byte progress under the job id.
#[tauri::command]
#[specta::specta]
pub async fn job_model_download_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobModelDownloadEnqueueArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    Ok(start_enqueued(
        &app,
        &center,
        center.enqueue_model_download(parse_lane(args.lane), args.force),
    )
    .await)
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
#[specta::specta]
pub async fn job_paper_assets_status(
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: JobPaperAssetsStatusArgs,
) -> Result<ApiResult<PaperAssetsStatus>, String> {
    let (vault, path) = try_job_paper!(args);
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
            return Ok(map_err(AppError::message(format!(
                "paper assets status failed: {e}"
            ))))
        }
    };
    Ok(ApiResult::ok(status))
}

#[tauri::command]
#[specta::specta]
pub async fn job_focus_paper(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobFocusPaperArgs,
) -> Result<ApiResult<Vec<JobSnapshot>>, String> {
    let (vault, path) = try_job_paper!(args);
    let promoted = center.promote_paper(&vault, &path).await;
    for snapshot in &promoted {
        emit_job_changed(&app, snapshot.clone());
    }
    Ok(ApiResult::ok(promoted))
}

#[tauri::command]
#[specta::specta]
pub async fn job_reorder(
    center: State<'_, JobCenter>,
    args: JobReorderArgs,
) -> Result<ApiResult<bool>, String> {
    Ok(ApiResult::ok(center.reorder_queued(&args.job_ids).await))
}

#[tauri::command]
#[specta::specta]
pub async fn job_cancel(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    job_id: String,
) -> Result<ApiResult<bool>, String> {
    let cancelled = center.cancel(&job_id).await;
    if cancelled {
        if let Some(snapshot) = center.snapshot(&job_id).await {
            emit_job_changed(&app, snapshot);
        }
        // Don't wait for the cancelled runner's wait_for_terminal loop: a
        // freed slot should start the next queued job of that kind now.
        center.drain_and_spawn(&app).await;
    }
    Ok(ApiResult::ok(cancelled))
}

#[tauri::command]
#[specta::specta]
pub async fn job_report(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobReportArgs,
) -> Result<ApiResult<JobSnapshot>, String> {
    if let Some(params) = args.params {
        center.merge_running_job_params(&args.job_id, params).await;
    }
    match center
        .job_report(
            &args.job_id,
            args.progress,
            args.phase,
            args.error,
            args.state,
        )
        .await
    {
        Some(snapshot) => {
            emit_job_changed(&app, snapshot.clone());
            if matches!(
                snapshot.state,
                JobState::Succeeded | JobState::Failed | JobState::Cancelled | JobState::Skipped
            ) {
                center.drain_and_spawn(&app).await;
            }
            Ok(ApiResult::ok(snapshot))
        }
        None => Ok(map_err(crate::core::error::AppError::message(
            "job not found or not running",
        ))),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn job_list(
    center: State<'_, JobCenter>,
    args: JobListArgs,
) -> Result<ApiResult<Vec<JobSnapshot>>, String> {
    let vault = args
        .vault_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    Ok(ApiResult::ok(
        center.list(vault.as_deref(), args.path.as_deref()).await,
    ))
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
    for job in jobs {
        if !matches!(job.state, JobState::Queued | JobState::Running) {
            continue;
        }
        if !relevant_kinds.contains(&job.kind) {
            continue;
        }
        if center.cancel(&job.id).await {
            if let Some(snapshot) = center.snapshot(&job.id).await {
                emit_job_changed(app, snapshot);
            }
        }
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
) -> Result<(u32, u32, Vec<String>), AppError> {
    if crate::core::remote::parse_remote_handle(vault_path).is_some() {
        return Err(AppError::message(
            "clearing parse results is only supported for local vaults",
        ));
    }

    let vault = crate::core::fs::resolve_vault(vault_path)?;
    center.refresh_layout_backend().await;
    cancel_related_parse_jobs(app, center, &vault, scope).await;

    let scan_vault = vault.clone();
    let papers = tauri::async_runtime::spawn_blocking(move || {
        crate::features::paper::catalog::papers::list_all(&scan_vault)
    })
    .await
    .unwrap_or_else(|_| Ok(Vec::new()))
    .unwrap_or_default();

    let papers_scanned = papers.len() as u32;
    let mut files_removed = 0u32;
    let mut affected_paths = Vec::with_capacity(papers.len());

    for paper in papers {
        let paper_dir = vault.join(&paper.path);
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
            agentero_core::features::paper::source::reconcile_body(&vault, &paper.path)?;
        }
    }

    caps.clear();
    Ok((papers_scanned, files_removed, affected_paths))
}

/// Delete generated layout/paper parse artifacts for every paper in the vault.
#[tauri::command]
#[specta::specta]
pub async fn clear_parse_results(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: ClearParseResultsArgs,
) -> Result<ApiResult<ClearParseResultsResult>, String> {
    match clear_parse_results_core(&args.vault_path, args.scope, &caps, &app, &center).await {
        Ok((papers_scanned, files_removed, _)) => Ok(ApiResult::ok(ClearParseResultsResult {
            papers_scanned,
            files_removed,
        })),
        Err(e) => Ok(map_err(e)),
    }
}

/// Delete generated parse artifacts and enqueue force reparse jobs for the
/// affected papers. Uses the idle lane so the bulk work does not starve focus.
#[tauri::command]
#[specta::specta]
pub async fn clear_and_reparse(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
    args: ClearParseResultsArgs,
) -> Result<ApiResult<ClearAndReparseResult>, String> {
    let vault = try_vault_ok!(&args.vault_path);

    let (papers_scanned, files_removed, affected_paths) =
        match clear_parse_results_core(&args.vault_path, args.scope, &caps, &app, &center).await {
            Ok(result) => result,
            Err(e) => return Ok(map_err(e)),
        };

    let mut layout_enqueued = 0u32;
    let mut paper_enqueued = 0u32;
    let auto_translate = matches!(args.scope, ParseResultScope::Layout | ParseResultScope::All)
        && app
            .state::<crate::features::system::settings::AppSettingsStore>()
            .auto_translate_import();

    for path in affected_paths {
        if matches!(args.scope, ParseResultScope::Layout | ParseResultScope::All) {
            let (layout, translate) = center
                .enqueue_layout_analysis_with_translate(
                    &vault,
                    &path,
                    JobLane::Idle,
                    true,
                    auto_translate,
                )
                .await;
            start_or_hold(&app, &center, layout).await;
            if let Some(translate) = translate {
                emit_job_changed(&app, translate.clone());
                start_enqueued_job(&app, &center, &translate).await;
            }
            layout_enqueued += 1;
        }
        if matches!(args.scope, ParseResultScope::Paper | ParseResultScope::All) {
            enqueue_backfill(&app, &center, JobLane::Idle, |lane| {
                center.enqueue_parse_body(&vault, &path, lane, true, None)
            })
            .await;
            paper_enqueued += 1;
        }
    }

    Ok(ApiResult::ok(ClearAndReparseResult {
        papers_scanned,
        files_removed,
        layout_enqueued,
        paper_enqueued,
    }))
}
