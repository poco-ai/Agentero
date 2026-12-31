//! Task supervision helpers, renderer-offer runner, event emission.

use super::scheduler::JobCenter;
use super::types::{
    JobChangedPayload, JobId, JobKind, JobOfferPayload, JobSnapshot, JobState, RunOutcome,
    StartOutcome, StartedJob, RENDERER_JOB_TIMEOUT,
};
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
            kind: snapshot.kind.try_into().expect("renderer runner kind"),
            // UI drafts use the caller's spelling. Dedupe still uses the canonical root.
            vault_path: snapshot.vault_id,
            paper_path: snapshot.paper_path,
            force: snapshot.force,
            params: None,
        };
        let target = center
            .inner
            .lock()
            .await
            .renderer_owners
            .get(&JobId(job_id.clone()))
            .cloned();
        let event = crate::features::events_contract::JobOfferEvent(offer);
        let offered: Result<(), String> = match target {
            Some(owner) => crate::features::events_contract::emit_window(&app, &owner.label, &event)
                .map_err(|e| e.to_string()),
            None if canonical_vault.is_empty() => {
                crate::features::events_contract::emit_global(&app, &event).map_err(|e| e.to_string())
            }
            None => {
                let holders = app.state::<crate::core::vault_session::VaultHolders>();
                let labels = holders.ready_workspace_holders(&canonical_vault).await;
                if labels.is_empty() {
                    log::info!(
                        target: "agentero::jobs",
                        "cancelling unowned renderer job {job_id} ({:?}): no workspace window holding vault {canonical_vault}",
                        snapshot.kind
                    );
                    return RunOutcome::Cancelled;
                }
                crate::features::events_contract::emit_windows(&app, labels, &event)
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
            _ => {
                // Expiry settles under the scheduler lock so late success
                // reports cannot overtake the timeout.
                if let Some(job) = center.snapshot(&job_id).await {
                    emit_job_changed(&app, job);
                }
                RunOutcome::Failed(None)
            },
        }
    })
}

pub fn emit_job_changed(app: &tauri::AppHandle, job: JobSnapshot) {
    if job.kind == JobKind::LayoutAnalyze {
        record_layout_job_status(app, &job);
    }
    let payload = JobChangedPayload { job };
    let _ = crate::features::events_contract::emit_global(
        app,
        &crate::features::events_contract::JobChangedEvent(payload.clone()),
    );
    crate::features::lifecycle::emit_job_terminal(app, &payload.job);
}

fn record_layout_job_status(app: &tauri::AppHandle, job: &JobSnapshot) {
    let Some(paper_rel) = job.paper_path.as_deref() else {
        return;
    };
    let vault = std::path::Path::new(&job.vault_path);
    if !vault.join(".agentero/catalog.sqlite").is_file() {
        return;
    }
    let settings = app.try_state::<crate::features::system::settings::AppSettingsStore>();
    let provider = settings.as_ref().map(|s| s.layout_backend());
    let model = settings
        .as_ref()
        .zip(provider.as_deref())
        .and_then(|(s, p)| s.layout_model(p));
    match job.state {
        JobState::Queued => {
            let _ = agentero_core::features::paper::catalog::layout_status::set_layout_status(
                vault,
                paper_rel,
                "queued",
                provider.as_deref(),
                model.as_deref(),
                None,
            );
        }
        JobState::Running => {
            let _ = agentero_core::features::paper::catalog::layout_status::set_layout_status(
                vault,
                paper_rel,
                "running",
                provider.as_deref(),
                model.as_deref(),
                None,
            );
        }
        JobState::Failed => {
            let _ = agentero_core::features::paper::catalog::layout_status::set_layout_status(
                vault,
                paper_rel,
                "failed",
                provider.as_deref(),
                model.as_deref(),
                job.error.as_deref(),
            );
        }
        JobState::Succeeded | JobState::Skipped => {
            let _ = agentero_core::features::paper::catalog::layout_status::clear_layout_status(
                vault, paper_rel,
            );
        }
        JobState::Cancelled => {
            let _ = agentero_core::features::paper::catalog::layout_status::set_layout_status(
                vault,
                paper_rel,
                "failed",
                provider.as_deref(),
                model.as_deref(),
                Some(job.error.as_deref().unwrap_or("cancelled")),
            );
        }
    }
}

/// Byte/count progress for a projected job row. Host-side emitters (model
/// download runner, citing-scan command) go through this; `agentero-core`
/// emitters (asset downloads, import batches) share the event-name constant
/// because core cannot reach the JobCenter.
pub fn emit_job_progress(
    app: &tauri::AppHandle,
    payload: &agentero_core::features::paper::import::download::AssetDownloadProgress,
) {
    let _ = crate::features::events_contract::emit_global(
        app,
        &crate::features::events_contract::JobProgressEvent(payload.clone()),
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
