//! Session run / list / load / warm / cancel Tauri commands.
//!
//! Thin shells over `features::agent::service` (shared with the desktop
//! bridge RPC). Async commands return `Result<T, CommandError>` so
//! `State` borrows are valid (same pattern as `agent_probe`).

use crate::core::error::CommandError;
use crate::features::agent::models::{
    AgentSteerOutcome, RunOnceAccepted, RunOnceRequest, WarmRequest, WarmResult,
};
use crate::features::agent::remote_host::RemoteAgentHosts;
use crate::features::agent::runtime::gates::AskUserGate;
use crate::features::agent::service;
use crate::features::agent::tauri_host::TauriAgentHost;
use crate::features::agent::{
    AgentQueryPool, AgentRegistry, AgentRunController, AgentWarmGate, AgentWarmPool,
    ElicitationGate, PermissionGate,
};
use std::sync::Arc;
use tauri::{Manager, State};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_run_once(
    window: tauri::WebviewWindow,
    registry: State<'_, AgentRegistry>,
    runs: State<'_, AgentRunController>,
    gate: State<'_, PermissionGate>,
    elicitation_gate: State<'_, ElicitationGate>,
    ask_user_gate: State<'_, AskUserGate>,
    warm_gate: State<'_, AgentWarmGate>,
    warm_pool: State<'_, Arc<AgentWarmPool>>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    request: RunOnceRequest,
) -> Result<RunOnceAccepted, CommandError> {
    match service::accept_run_once(
        TauriAgentHost::shared(window.app_handle().clone()),
        window.label(),
        registry.inner(),
        runs.inner(),
        gate.inner(),
        elicitation_gate.inner(),
        ask_user_gate.inner(),
        warm_gate.inner(),
        Arc::clone(warm_pool.inner()),
        remote_registry.inner().as_ref(),
        request,
    )
    .await
    {
        Ok(accepted) => Ok(accepted),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// List ACP sessions for an agent via `session/list`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_list_sessions(
    registry: State<'_, AgentRegistry>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    warm_gate: State<'_, AgentWarmGate>,
    pool: State<'_, Arc<AgentWarmPool>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    agent_id: Option<String>,
    vault_path: Option<String>,
    cursor: Option<String>,
) -> Result<crate::features::agent::models::AcpListSessionsResult, CommandError> {
    match service::list_sessions(
        registry.inner(),
        remote_registry.inner().as_ref(),
        warm_gate.inner(),
        pool.inner(),
        queries.inner(),
        agent_id,
        vault_path,
        cursor,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Fork an ACP session via `session/fork` when supported by the agent.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_fork_session(
    app: tauri::AppHandle,
    registry: State<'_, AgentRegistry>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
    before_user: Option<Vec<String>>,
    response_language: Option<String>,
    personal_prompt: Option<String>,
) -> Result<crate::features::agent::models::AcpForkSessionResult, CommandError> {
    let host = TauriAgentHost::new(app);
    match service::fork_session(
        &host,
        registry.inner(),
        remote_registry.inner().as_ref(),
        queries.inner(),
        agent_id,
        session_id,
        vault_path,
        before_user,
        response_language,
        personal_prompt,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Remove one session from history.
///
/// Always hides the id from later `session/list` results. Sends ACP
/// `session/delete` only when the agent advertises that capability.
#[tauri::command]
pub async fn agent_delete_session(
    registry: State<'_, AgentRegistry>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    pool: State<'_, Arc<AgentWarmPool>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
) -> Result<crate::features::agent::models::AcpDeleteSessionResult, CommandError> {
    match service::delete_session(
        registry.inner(),
        remote_registry.inner().as_ref(),
        pool.inner(),
        queries.inner(),
        agent_id,
        session_id,
        vault_path,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Load an ACP session's history via `session/load`.
#[tauri::command]
pub async fn agent_load_session(
    registry: State<'_, AgentRegistry>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    pool: State<'_, Arc<AgentWarmPool>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
) -> Result<crate::features::agent::models::AcpLoadSessionResult, CommandError> {
    match service::load_session(
        registry.inner(),
        remote_registry.inner().as_ref(),
        pool.inner(),
        queries.inner(),
        agent_id,
        session_id,
        vault_path,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Retarget the handed-off agent runs that emit to `source_label` so later events
/// go to `target_label`. The frontend calls this only after the target window
/// acknowledges the session snapshot; until then emitters keep the source label.
#[tauri::command]
pub fn agent_rebind_event_window(
    window: tauri::WebviewWindow,
    source_label: String,
    target_label: String,
    session_ids: Vec<String>,
) -> Result<bool, CommandError> {
    if window.label() != source_label || window.get_webview_window(&target_label).is_none() {
        return Ok(false);
    }
    let rebound = crate::features::agent::runtime::events::rebind_agent_event_window(
        &source_label,
        &target_label,
        &session_ids,
    );
    if rebound {
        let host = TauriAgentHost::shared(window.app_handle().clone());
        // Requests registered before the handoff can only have reached the source.
        // New registrations already use the target. Its request-id guard dedupes both.
        for event in window
            .state::<PermissionGate>()
            .pending_for(&target_label, &session_ids)
            .into_iter()
            .chain(
                window
                    .state::<ElicitationGate>()
                    .pending_for(&target_label, &session_ids),
            )
            .chain(
                window
                    .state::<AskUserGate>()
                    .pending_for(&target_label, &session_ids),
            )
        {
            host.emit_window_event(&target_label, event);
        }
    }
    Ok(rebound)
}

/// Request cooperative cancellation for a currently streaming ACP session.
#[tauri::command]
pub fn agent_cancel_run(
    runs: State<'_, AgentRunController>,
    session_id: String,
) -> Result<bool, CommandError> {
    match service::cancel_run(runs.inner(), &session_id) {
        Ok(cancelled) => Ok(cancelled),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Send a mid-turn ACP `_session/steering` message to a currently running session.
#[tauri::command]
pub async fn agent_steer_run(
    runs: State<'_, AgentRunController>,
    session_id: String,
    prompt: String,
) -> Result<AgentSteerOutcome, CommandError> {
    match service::steer_run(runs.inner(), &session_id, prompt).await {
        Ok(outcome) => Ok(outcome),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Background ACP start when Chat opens — loads models/context without a user prompt.
#[tauri::command]
pub async fn agent_warm(
    window: tauri::WebviewWindow,
    registry: State<'_, AgentRegistry>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    warm_gate: State<'_, AgentWarmGate>,
    pool: State<'_, Arc<AgentWarmPool>>,
    request: WarmRequest,
) -> Result<WarmResult, CommandError> {
    Ok(service::warm_session(
        TauriAgentHost::shared(window.app_handle().clone()),
        window.label(),
        registry.inner(),
        remote_registry.inner().as_ref(),
        warm_gate.inner(),
        Arc::clone(pool.inner()),
        request,
    )
    .await)
}
