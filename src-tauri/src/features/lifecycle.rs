//! Semantic lifecycle events emitted at key backend milestones.
//!
//! The tauri-free paper fact events live in `agentero_core::features::lifecycle`
//! and are re-exported here so `crate::features::lifecycle::X` paths stay
//! stable. This file keeps the desktop job events, which depend on the
//! JobCenter snapshot types.

pub use agentero_core::features::lifecycle::*;

#[cfg(feature = "desktop")]
use crate::app::events_contract::{
    emit_global, JobCompletedEvent, JobFailedEvent, JobTerminalPayload,
};
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Manager};
#[cfg(feature = "desktop")]
use tauri_specta::Event as _;

/// Derive `job:completed` / `job:failed` when a job snapshot is terminal.
#[cfg(feature = "desktop")]
pub fn emit_job_terminal(app: &AppHandle, job: &crate::features::jobs::JobSnapshot) {
    use crate::features::jobs::JobState;
    let (succeeded, error) = match job.state {
        JobState::Succeeded => (true, None),
        JobState::Failed => (false, job.error.clone()),
        _ => return,
    };
    let paper_path = job
        .paper_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let paper_id = paper_path
        .as_deref()
        .and_then(|p| p.rsplit(['/', '\\']).next())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let notify_window = if !job.vault_path.is_empty() {
        app.state::<crate::core::vault_session::VaultHolders>()
            .primary_workspace_for(&job.vault_path)
    } else if app.get_webview_window("main").is_some() {
        Some("main".to_string())
    } else {
        app.webview_windows()
            .keys()
            .filter(|label| crate::core::vault_session::is_workspace_label(label))
            .min()
            .cloned()
    };
    let payload = JobTerminalPayload {
        job_id: job.id.clone(),
        kind: job.kind,
        vault_id: job.vault_id.clone(),
        paper_id,
        paper_path,
        notify_window,
        timestamp: now_ms(),
        error,
    };
    if succeeded {
        if let Err(e) = emit_global(app, &JobCompletedEvent(payload)) {
            log::warn!(
                target: "agentero::lifecycle",
                "emit {} failed: {e}",
                JobCompletedEvent::NAME
            );
        }
    } else if let Err(e) = emit_global(app, &JobFailedEvent(payload)) {
        log::warn!(
            target: "agentero::lifecycle",
            "emit {} failed: {e}",
            JobFailedEvent::NAME
        );
    }
}
