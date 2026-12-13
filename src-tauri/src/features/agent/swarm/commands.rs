//! Tauri command shells for Agentero Agent Swarm mode.

use crate::core::error::{map_err, ApiResult};
use crate::features::agent::remote_host::RemoteAgentHosts;
use crate::features::agent::runtime::gates::AskUserGate;
use crate::features::agent::swarm::manager::SwarmManager;
use crate::features::agent::swarm::types::{
    SwarmAddMemberRequest, SwarmSendRequest, SwarmSnapshot, SwarmStartRequest,
};
use crate::features::agent::{AgentRegistry, AgentRunController, ElicitationGate, PermissionGate};
use std::sync::Arc;
use tauri::State;

/// Start a new Agent Swarm with a coordinator harness and optional worker/role hints.
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn agent_swarm_start(
    window: tauri::WebviewWindow,
    registry: State<'_, AgentRegistry>,
    runs: State<'_, AgentRunController>,
    gate: State<'_, PermissionGate>,
    elicitation_gate: State<'_, ElicitationGate>,
    ask_user_gate: State<'_, AskUserGate>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    swarms: State<'_, Arc<SwarmManager>>,
    request: SwarmStartRequest,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms
        .inner()
        .start(
            &window,
            registry.inner(),
            runs.inner(),
            gate.inner(),
            elicitation_gate.inner(),
            ask_user_gate.inner(),
            remote_registry.inner().as_ref(),
            request,
        )
        .await
    {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Send a user follow-up message to the coordinator or a named member in a Swarm.
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn agent_swarm_send(
    window: tauri::WebviewWindow,
    registry: State<'_, AgentRegistry>,
    runs: State<'_, AgentRunController>,
    gate: State<'_, PermissionGate>,
    elicitation_gate: State<'_, ElicitationGate>,
    ask_user_gate: State<'_, AskUserGate>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    swarms: State<'_, Arc<SwarmManager>>,
    request: SwarmSendRequest,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms
        .inner()
        .send(
            &window,
            registry.inner(),
            runs.inner(),
            gate.inner(),
            elicitation_gate.inner(),
            ask_user_gate.inner(),
            remote_registry.inner().as_ref(),
            request,
        )
        .await
    {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// List all persisted and active Swarms sorted newest-first.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_list(
    swarms: State<'_, Arc<SwarmManager>>,
) -> Result<ApiResult<Vec<SwarmSnapshot>>, String> {
    match swarms.inner().list() {
        Ok(list) => Ok(ApiResult::ok(list)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Fetch the full snapshot for a single Swarm.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_get(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms.inner().get(&swarm_id) {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Manually add a worker member to an active or waiting Swarm.
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn agent_swarm_add_member(
    window: tauri::WebviewWindow,
    registry: State<'_, AgentRegistry>,
    runs: State<'_, AgentRunController>,
    gate: State<'_, PermissionGate>,
    elicitation_gate: State<'_, ElicitationGate>,
    ask_user_gate: State<'_, AskUserGate>,
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    swarms: State<'_, Arc<SwarmManager>>,
    request: SwarmAddMemberRequest,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms
        .inner()
        .add_member(
            &window,
            registry.inner(),
            runs.inner(),
            gate.inner(),
            elicitation_gate.inner(),
            ask_user_gate.inner(),
            remote_registry.inner().as_ref(),
            request,
        )
        .await
    {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Stop and kill a single worker member in a Swarm.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_kill_member(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
    member_name: String,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms.inner().kill_member(&swarm_id, &member_name) {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Interrupt all running turns in a Swarm and pause automatic wakeups.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_interrupt(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms.inner().interrupt(&swarm_id) {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Permanently stop a Swarm and cancel all active member turns.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_stop(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<ApiResult<SwarmSnapshot>, String> {
    match swarms.inner().stop(&swarm_id) {
        Ok(snapshot) => Ok(ApiResult::ok(snapshot)),
        Err(e) => Ok(map_err(e)),
    }
}

/// Delete a Swarm from memory and disk, cancelling active turns if any.
#[tauri::command]
#[specta::specta]
pub async fn agent_swarm_delete(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<ApiResult<bool>, String> {
    match swarms.inner().delete(&swarm_id) {
        Ok(deleted) => Ok(ApiResult::ok(deleted)),
        Err(e) => Ok(map_err(e)),
    }
}
