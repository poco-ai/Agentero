//! Task supervision helpers, renderer-offer runner, event emission, and
//! post-import follow-up job spawners.

use super::scheduler::{canonicalize_async, JobCenter};
use super::types::{
    JobChangedPayload, JobId, JobLane, JobOfferPayload, JobSnapshot, JobState, RunOutcome,
    StartOutcome, StartedJob, RENDERER_JOB_TIMEOUT,
};
use std::path::Path;
use tauri::Manager;

/// Built-in runner for renderer-executed kinds ([`ExecHost::Renderer`], e.g.
/// `LayoutAnalyze` / `Import`): offer the job to the frontend and wait for a
/// terminal `job_report`. The renderer runs the work (ONNX model, or the
/// multi-command import orchestration) and calls back with progress / success /
/// failure. Lives in the scheduler (not a business domain) because it is the
/// renderer-offer protocol itself.
pub(super) fn renderer_offer_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let snapshot = started.snapshot;
        let job_id = snapshot.id;
        let canonical_vault = snapshot.vault_path;
        let offer = JobOfferPayload {
            job_id: job_id.clone(),
            kind: snapshot.kind,
            // UI drafts use the caller's spelling. Dedupe still uses the canonical root.
            vault_path: snapshot.vault_id,
            paper_path: snapshot.paper_path,
            force: snapshot.force,
            params: snapshot.params,
        };
        let target = center
            .inner
            .lock()
            .await
            .renderer_owners
            .get(&JobId(job_id.clone()))
            .cloned();
        let event = crate::app::events_contract::JobOfferEvent(offer);
        let offered: Result<(), String> = match target {
            Some(owner) => crate::app::events_contract::emit_window(&app, &owner.label, &event)
                .map_err(|e| e.to_string()),
            None if canonical_vault.is_empty() => {
                crate::app::events_contract::emit_global(&app, &event).map_err(|e| e.to_string())
            }
            None => {
                let holders = app.state::<crate::core::vault_session::VaultHolders>();
                let mut labels = holders.workspace_holders_for(&canonical_vault);
                if labels.is_empty() && holders.has_pending() {
                    // Wait for an in-flight `vault_hold` transition to complete on cold boot.
                    let _transition = holders.lock_transition().await;
                    labels = holders.workspace_holders_for(&canonical_vault);
                }
                if labels.is_empty() {
                    log::info!(
                        target: "agentero::jobs",
                        "cancelling unowned renderer job {job_id} ({:?}): no workspace window holding vault {canonical_vault}",
                        snapshot.kind
                    );
                    return RunOutcome::Cancelled;
                }
                let mut delivered = false;
                let mut last_error = None;
                for label in labels {
                    match crate::app::events_contract::emit_window(&app, &label, &event) {
                        Ok(()) => delivered = true,
                        Err(error) => last_error = Some(error.to_string()),
                    }
                }
                if delivered {
                    Ok(())
                } else {
                    Err(last_error.unwrap_or_else(|| "failed to emit job offer".into()))
                }
            }
        };
        if let Err(error) = offered {
            return RunOutcome::Failed(Some(error));
        }

        match center
            .wait_for_terminal(&job_id, RENDERER_JOB_TIMEOUT)
            .await
        {
            // The renderer has already committed the immutable result, including
            // its diagnostics. The supervisor's finish is a no-op for terminals.
            Some(JobState::Succeeded | JobState::Skipped) => RunOutcome::Succeeded,
            Some(JobState::Failed) => RunOutcome::Failed(None),
            Some(JobState::Cancelled) => RunOutcome::Cancelled,
            _ => RunOutcome::Failed(Some("renderer job report timeout".into())),
        }
    })
}

pub fn emit_job_changed(app: &tauri::AppHandle, job: JobSnapshot) {
    let payload = JobChangedPayload { job };
    let _ = crate::app::events_contract::emit_global(
        app,
        &crate::app::events_contract::JobChangedEvent(payload.clone()),
    );
    crate::features::lifecycle::emit_job_terminal(app, &payload.job);
}

/// Byte/count progress for a projected job row. Host-side emitters (model
/// download runner, citing-scan command) go through this; `agentero-core`
/// emitters (asset downloads, import batches) share the event-name constant
/// because core cannot reach the JobCenter.
pub fn emit_job_progress(
    app: &tauri::AppHandle,
    payload: &agentero_core::features::paper::import::download::AssetDownloadProgress,
) {
    let _ = crate::app::events_contract::emit_global(
        app,
        &crate::app::events_contract::JobProgressEvent(payload.clone()),
    );
}

/// Start an already-enqueued job right away. No-op while its dependencies are
/// pending; `Skipped` snapshots are re-emitted. Dependent jobs are normally
/// woken by their dependency's finish, but that finish can land between the two
/// enqueues, so import pipelines call this once after registering the pair.
pub async fn start_enqueued_job(
    app: &tauri::AppHandle,
    center: &JobCenter,
    snapshot: &JobSnapshot,
) {
    match center.try_start(&snapshot.id).await {
        StartOutcome::Started(started) => center.spawn_runner(app, started),
        StartOutcome::Skipped(skipped) => emit_job_changed(app, skipped),
        StartOutcome::Waiting => {}
    }
}

/// Import follow-up for entry points that write the PDF outside the
/// `DownloadAssets` runner (plaza, Connector attachments): enqueue and start
/// layout analysis and, when Settings → Translate → auto-translate-after-import
/// is on, its dependent background translation. No-op without an app handle
/// (headless / CLI) or when the vault is no longer held.
pub fn spawn_layout_after_import(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        let key = canonicalize_async(&vault)
            .await
            .to_string_lossy()
            .into_owned();
        let settings = app.state::<crate::features::system::settings::AppSettingsStore>();
        let backend = settings.layout_backend();
        let auto_translate = settings.auto_translate_import();
        center.apply_layout_backend(&backend).await;
        let pair = {
            let holders = app.state::<crate::core::vault_session::VaultHolders>();
            let _transition = holders.lock_transition().await;
            if !holders.is_held(&key) {
                return;
            }
            center
                .enqueue_layout_analysis_with_translate(
                    &vault,
                    &path_rel,
                    JobLane::Normal,
                    false,
                    auto_translate,
                )
                .await
        };
        let (layout, translate) = pair;
        emit_job_changed(&app, layout.clone());
        if let Some(translate) = translate {
            emit_job_changed(&app, translate.clone());
            // The layout job may already have settled (dedupe hit); wake the
            // dependent here instead of relying on a finish event.
            start_enqueued_job(&app, &center, &translate).await;
        }
        start_enqueued_job(&app, &center, &layout).await;
    });
}

pub fn spawn_parse_body_after_assets(
    app: Option<&tauri::AppHandle>,
    vault: &Path,
    path_rel: &str,
    force: bool,
) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        center
            .submit_if_held_and_spawn(&app, &vault, || {
                center.enqueue_parse_body(&vault, &path_rel, JobLane::Normal, force, None)
            })
            .await;
    });
}

/// Enqueue + try-start one deferred-recognition job for a freshly committed
/// local PDF import (see `import_one_local_pdf`).
pub fn spawn_recognize_metadata(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        center
            .submit_if_held_and_spawn(&app, &vault, || {
                center.enqueue_recognize_metadata(&vault, &path_rel, JobLane::Normal, false)
            })
            .await;
    });
}
