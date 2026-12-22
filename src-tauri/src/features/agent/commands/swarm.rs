//! Tauri command shells for Agentero Agent Swarm mode.

use crate::core::error::CommandError;
use crate::features::agent::remote_host::RemoteAgentHosts;
use crate::features::agent::runtime::gates::AskUserGate;
use crate::features::agent::swarm::manager::SwarmManager;
use crate::features::agent::swarm::types::{
    SwarmAddMemberRequest, SwarmSendRequest, SwarmSnapshot, SwarmStartRequest,
};
use crate::features::agent::tauri_host::TauriAgentHost;
use crate::features::agent::{AgentRegistry, AgentRunController, ElicitationGate, PermissionGate};
use std::sync::Arc;
use tauri::{Manager, State};

/// Start a new Agent Swarm with a coordinator harness and optional worker/role hints.
#[tauri::command]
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
) -> Result<SwarmSnapshot, CommandError> {
    match swarms
        .inner()
        .start(
            TauriAgentHost::shared(window.app_handle().clone()),
            window.label().to_string(),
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
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Send a user follow-up message to the coordinator or a named member in a Swarm.
#[tauri::command]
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
) -> Result<SwarmSnapshot, CommandError> {
    match swarms
        .inner()
        .send(
            TauriAgentHost::shared(window.app_handle().clone()),
            window.label().to_string(),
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
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// List all persisted and active Swarms sorted newest-first.
#[tauri::command]
pub async fn agent_swarm_list(
    swarms: State<'_, Arc<SwarmManager>>,
) -> Result<Vec<SwarmSnapshot>, CommandError> {
    match swarms.inner().list() {
        Ok(list) => Ok(list),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Fetch the full snapshot for a single Swarm.
#[tauri::command]
pub async fn agent_swarm_get(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<SwarmSnapshot, CommandError> {
    match swarms.inner().get(&swarm_id) {
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Manually add a worker member to an active or waiting Swarm.
#[tauri::command]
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
) -> Result<SwarmSnapshot, CommandError> {
    match swarms
        .inner()
        .add_member(
            TauriAgentHost::shared(window.app_handle().clone()),
            window.label().to_string(),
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
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Stop and kill a single worker member in a Swarm.
#[tauri::command]
pub async fn agent_swarm_kill_member(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
    member_name: String,
) -> Result<SwarmSnapshot, CommandError> {
    match swarms.inner().kill_member(&swarm_id, &member_name) {
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Interrupt all running turns in a Swarm and pause automatic wakeups.
#[tauri::command]
pub async fn agent_swarm_interrupt(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<SwarmSnapshot, CommandError> {
    match swarms.inner().interrupt(&swarm_id) {
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Permanently stop a Swarm and cancel all active member turns.
#[tauri::command]
pub async fn agent_swarm_stop(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<SwarmSnapshot, CommandError> {
    match swarms.inner().stop(&swarm_id) {
        Ok(snapshot) => Ok(snapshot),
        Err(e) => Err(CommandError::from(e)),
    }
}

/// Delete a Swarm from memory and disk, cancelling active turns if any.
#[tauri::command]
pub async fn agent_swarm_delete(
    swarms: State<'_, Arc<SwarmManager>>,
    swarm_id: String,
) -> Result<bool, CommandError> {
    match swarms.inner().delete(&swarm_id) {
        Ok(deleted) => Ok(deleted),
        Err(e) => Err(CommandError::from(e)),
    }
}
