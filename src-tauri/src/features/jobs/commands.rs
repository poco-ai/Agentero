//! Generic scheduler IPC commands and enqueue wrappers.

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use serde::Deserialize;
use std::path::PathBuf;
use tauri::{Manager, State};

use super::types::is_terminal_state;
use super::{
    emit_job_changed, parse_lane, validate_job_paper, JobCenter, JobKind, JobLane, JobSnapshot,
    JobState,
};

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
    pub job_id: Option<String>,
    #[serde(default)]
    pub active_only: bool,
    #[serde(default)]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReportArgs {
    pub instance: String,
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
    #[serde(default)]
    #[specta(type = Option<crate::core::json::Json>)]
    pub result: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobRendererClaimArgs {
    pub instance: String,
    pub job_id: String,
}

#[derive(serde::Serialize, specta::Type)]
pub struct JobRendererClaim {
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
}

#[tauri::command]
pub async fn job_renderer_claim(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    holders: State<'_, crate::core::vault_session::VaultHolders>,
    args: JobRendererClaimArgs,
) -> Result<Option<JobRendererClaim>, CommandError> {
    center
        .reap_stale_renderer_instances(window.app_handle(), window.label(), &args.instance)
        .await;
    Ok(center
        .claim_renderer(
            &args.job_id,
            super::RendererId {
                label: window.label().to_owned(),
                instance: args.instance,
            },
            &holders,
        )
        .await)
}

#[tauri::command]
pub async fn job_read_result(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    holders: State<'_, crate::core::vault_session::VaultHolders>,
    job_id: String,
) -> Result<JobRendererClaim, CommandError> {
    let inner = center.inner.lock().await;
    let job = inner
        .jobs
        .get(&super::JobId(job_id))
        .filter(|job| {
            job.kind == JobKind::JevSmartHighlights
                && job.state == JobState::Succeeded
                && holders.holds(&job.vault_path.to_string_lossy(), window.label())
        })
        .ok_or_else(|| CommandError::message("Job result no longer available"))?;
    Ok(JobRendererClaim {
        params: job.params.clone(),
    })
}

#[tauri::command]
pub async fn job_renderer_release(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    instance: String,
) -> Result<(), CommandError> {
    center
        .release_renderer(window.app_handle(), window.label(), Some(&instance))
        .await;
    Ok(())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobWindowEnqueueArgs {
    pub kind: JobKind,
    pub instance: String,
    pub vault_path: String,
    /// Import destination or review manuscript relative to the vault.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Dialogs, drafts and completion callbacks belong to the originating WebView.
#[tauri::command]
pub async fn job_window_enqueue(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    args: JobWindowEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let path = match args.kind {
        JobKind::PaperReview => Some(agentero_core::features::open_request::normalize_vault_rel(
            args.path.as_deref().unwrap_or_default(),
        )?),
        JobKind::Import => args.path.filter(|s| !s.is_empty()),
        JobKind::CitingScan | JobKind::LibraryIo | JobKind::MetadataRefresh
            if args.path.is_none() =>
        {
            None
        }
        _ => {
            return Err(CommandError::from(AppError::message(
                "invalid window job or scope",
            )))
        }
    };
    let vault = if args.kind == JobKind::Import
        && crate::core::remote::parse_remote_handle(&args.vault_path).is_some()
    {
        // The import command resolves the remote session, never a local directory.
        PathBuf::from(args.vault_path.trim())
    } else {
        try_vault!(&args.vault_path)
    };
    center
        .reap_stale_renderer_instances(window.app_handle(), window.label(), &args.instance)
        .await;
    let owner = super::RendererId {
        label: window.label().into(),
        instance: args.instance,
    };
    let snapshot = center
        .enqueue_window_job(
            owner.clone(),
            args.kind,
            vault,
            path,
            parse_lane(args.lane),
            args.force,
            args.params,
        )
        .await;
    // Dedupe can find another window's job. Never wait on a result held in its WebView.
    let id = super::JobId(snapshot.id.clone());
    if center.inner.lock().await.renderer_owners.get(&id) != Some(&owner) {
        return Err(CommandError::from(AppError::domain(
            "job_owner",
            "This operation is already running in another window",
        )));
    }
    Ok(center
        .announce_and_start(window.app_handle(), snapshot)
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
pub async fn job_model_download_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobModelDownloadEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || center.enqueue_model_download(lane, args.force))
        .await)
}

#[tauri::command]
pub async fn job_focus_paper(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobFocusPaperArgs,
) -> Result<Vec<JobSnapshot>, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let promoted = center.promote_paper(&vault, &path).await;
    for snapshot in &promoted {
        emit_job_changed(&app, snapshot.clone());
    }
    Ok(promoted)
}

#[tauri::command]
pub async fn job_cancel(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    job_id: String,
) -> Result<bool, CommandError> {
    let Some(snapshot) = center.request_cancel(&job_id).await else {
        return Ok(false);
    };
    let settled = snapshot.state == JobState::Cancelled;
    emit_job_changed(&app, snapshot);
    if settled {
        center.drain_and_spawn(&app).await;
    }
    Ok(true)
}

#[tauri::command]
pub async fn job_report(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobReportArgs,
) -> Result<JobSnapshot, CommandError> {
    let job_id = args.job_id.clone();
    let terminal_report = args.state.is_some_and(is_terminal_state);
    match center.report_renderer(window.label(), args).await {
        Some(snapshot) => {
            emit_job_changed(&app, snapshot.clone());
            // Terminal transitions notify `renderer_offer_runner`'s waiter,
            // and `run_job` runs `wake_and_spawn_dependents` -> `drain_and_spawn`.
            Ok(snapshot)
        }
        None => {
            // The Host can settle or request cancellation before the WebView
            // receives job:changed. Keep these stale reports distinguishable
            // from invalid reports and live ownership violations.
            if center.snapshot(&job_id).await.is_some_and(|job| {
                is_terminal_state(job.state)
                    || (!terminal_report && job.phase.as_deref() == Some("cancelling"))
            }) {
                return Err(CommandError::new(
                    "job_report_stale",
                    "job is settling or settled",
                ));
            }
            Err(CommandError::message(
                "job not running or owned by another renderer",
            ))
        }
    }
}

#[derive(serde::Serialize, specta::Type)]
pub struct ActiveJobSnapshot {
    pub watermark: u64,
    pub jobs: Vec<JobSnapshot>,
}

#[tauri::command]
pub async fn job_active_snapshot(
    center: State<'_, JobCenter>,
) -> Result<ActiveJobSnapshot, CommandError> {
    let inner = center.inner.lock().await;
    Ok(ActiveJobSnapshot {
        watermark: inner.next_seq,
        jobs: inner
            .jobs
            .values()
            .filter(|job| !super::types::is_terminal_state(job.state))
            .map(super::types::Job::snapshot)
            .collect(),
    })
}

#[tauri::command]
pub async fn job_list(
    center: State<'_, JobCenter>,
    args: JobListArgs,
) -> Result<Vec<JobSnapshot>, CommandError> {
    if let Some(id) = args.job_id {
        return Ok(center.snapshot(&id).await.into_iter().collect());
    }
    let vault = args
        .vault_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    Ok(center
        .list_filtered(vault.as_deref(), args.path.as_deref(), args.active_only)
        .await)
}
