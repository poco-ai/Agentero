//! Tauri command surface for remote experiments.
//!
//! Thin wrappers over the service body following the repo's envelope
//! pattern: `Ok(ApiResult::ok(..))` / `Ok(map_err(e))`, so `State` borrows
//! stay valid. The board reads the local mirror (`experiments_list` /
//! `experiments_events`) which the poller keeps current; mutations go
//! through the node factory.

use super::service::{
    self, cancel_experiment, local_board, refresh_node, start_poller, submit_experiment,
    ExperimentSubmitArgs, NodeClientFactory, TaskEventWire, TaskRecordWire,
};
use crate::core::error::{map_err, ApiResult, AppError};
use std::sync::Arc;
use tauri::State;

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentRefreshArgs {
    /// Local vault root of the board.
    pub vault: String,
    /// Remote session id to refresh.
    pub target: String,
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentCancelArgs {
    #[serde(default)]
    pub vault: Option<String>,
    pub id: String,
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentEventArgs {
    pub vault: String,
    pub id: String,
}

/// Attached remote vaults usable as experiment nodes.
#[tauri::command]
#[specta::specta]
pub async fn experiments_nodes(
    factory: State<'_, Arc<dyn NodeClientFactory>>,
) -> Result<ApiResult<Vec<service::NodeTarget>>, String> {
    match factory.list_nodes().await {
        Ok(nodes) => Ok(ApiResult::ok(nodes)),
        Err(e) => Ok(map_err(e)),
    }
}

/// `GET /v1/info` of one node's daemon; `null` means the session is attached
/// but no daemon answered (the board's "connect the daemon" state).
#[tauri::command]
#[specta::specta]
pub async fn experiments_node_status(
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    session_id: String,
) -> Result<ApiResult<Option<service::NodeInfo>>, String> {
    let client = match factory.client_for(&session_id).await {
        Ok(client) => client,
        Err(e) => return Ok(map_err(e)),
    };
    match client.info().await {
        Ok(info) => Ok(ApiResult::ok(Some(info))),
        Err(_) => Ok(ApiResult::ok(None)),
    }
}

/// Live resource snapshot of one node (CPU/memory/disk/GPU occupancy).
#[tauri::command]
#[specta::specta]
pub async fn experiments_node_snapshot(
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    session_id: String,
) -> Result<ApiResult<service::NodeSnapshot>, String> {
    let client = match factory.client_for(&session_id).await {
        Ok(client) => client,
        Err(e) => return Ok(map_err(e)),
    };
    match client.snapshot().await {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Submit an experiment to a node.
#[tauri::command]
#[specta::specta]
pub async fn experiments_submit(
    app: tauri::AppHandle,
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    args: ExperimentSubmitArgs,
) -> Result<ApiResult<TaskRecordWire>, String> {
    match submit_experiment(&app, &factory, &args).await {
        Ok(record) => Ok(ApiResult::ok(record.into())),
        Err(e) => Ok(map_err(e)),
    }
}

/// Local board records (the vault mirror the poller refreshes).
#[tauri::command]
#[specta::specta]
pub async fn experiments_list(vault: String) -> Result<ApiResult<Vec<TaskRecordWire>>, String> {
    let records = match tokio::task::spawn_blocking(move || local_board(&vault)).await {
        Ok(Ok(records)) => records,
        Ok(Err(e)) => return Ok(map_err(e)),
        Err(e) => return Ok(map_err(AppError::message(e.to_string()))),
    };
    Ok(ApiResult::ok(records.into_iter().map(Into::into).collect()))
}

/// Events of one task from the local mirror.
#[tauri::command]
#[specta::specta]
pub async fn experiments_events(
    args: ExperimentEventArgs,
) -> Result<ApiResult<Vec<TaskEventWire>>, String> {
    let events = match tokio::task::spawn_blocking(move || {
        let store = agentero_core::features::tasks::TaskVaultStore::new(std::path::PathBuf::from(
            &args.vault,
        ));
        store.events_after(&args.id, 0)
    })
    .await
    {
        Ok(Ok(events)) => events,
        Ok(Err(e)) => return Ok(map_err(e)),
        Err(e) => return Ok(map_err(AppError::message(e.to_string()))),
    };
    Ok(ApiResult::ok(events.into_iter().map(Into::into).collect()))
}

/// Cancel a task (searches the attached nodes).
#[tauri::command]
#[specta::specta]
pub async fn experiments_cancel(
    app: tauri::AppHandle,
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    args: ExperimentCancelArgs,
) -> Result<ApiResult<TaskRecordWire>, String> {
    match cancel_experiment(&app, &factory, &args.vault, &args.id).await {
        Ok(record) => Ok(ApiResult::ok(record.into())),
        Err(e) => Ok(map_err(e)),
    }
}

/// One manual refresh pass over a node.
#[tauri::command]
#[specta::specta]
pub async fn experiments_refresh(
    app: tauri::AppHandle,
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    args: ExperimentRefreshArgs,
) -> Result<ApiResult<Vec<TaskRecordWire>>, String> {
    let mut cursors = service::poller_cursors().lock().await;
    match refresh_node(
        &app,
        &factory,
        &Some(args.vault),
        &args.target,
        &mut cursors,
    )
    .await
    {
        Ok(records) => Ok(ApiResult::ok(records.into_iter().map(Into::into).collect())),
        Err(e) => Ok(map_err(e)),
    }
}

/// Start the background refresh poller for a vault (idempotent per vault).
#[tauri::command]
#[specta::specta]
pub async fn experiments_start_polling(
    app: tauri::AppHandle,
    factory: State<'_, Arc<dyn NodeClientFactory>>,
    vault: String,
) -> Result<ApiResult<()>, String> {
    start_poller(app, Arc::clone(&factory), vault);
    Ok(ApiResult::ok(()))
}
