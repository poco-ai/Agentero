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
use crate::features::agent::{
    warm_agent, AgentEventEmitter, AgentQueryPool, AgentRegistry, AgentRunController,
    AgentWarmGate, AgentWarmPool, ElicitationGate, PermissionGate, WarmPromptConfig,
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
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    request: RunOnceRequest,
) -> Result<RunOnceAccepted, CommandError> {
    match service::accept_run_once(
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
    match service::fork_session(
        &app,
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
    source_label: String,
    target_label: String,
    session_ids: Vec<String>,
) -> Result<bool, CommandError> {
    let rebound = crate::features::agent::runtime::events::rebind_agent_event_window(
        &source_label,
        &target_label,
        &session_ids,
    );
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
    let desc = match registry.resolve_default(request.agent_id.as_deref()) {
        Ok(d) => d,
        Err(e) => {
            return Ok(WarmResult {
                agent_id: request.agent_id.unwrap_or_default(),
                ok: false,
                models: None,
                collaboration: None,
                usage_used: None,
                usage_size: None,
                error: Some(e.to_string()),
            });
        }
    };

    // Built-in agents have nothing to spawn; publish their model catalog and
    // slash commands so the config bar / composer render without a run.
    if crate::features::agent::models::is_builtin_template(&desc.template) {
        let events = AgentEventEmitter::new(window.app_handle().clone(), window.label());
        crate::features::zhihu::emit_warm_events(&events, &desc.id, request.model_id.as_deref());
        let current = request
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or(crate::features::zhihu::ZHIHU_MODEL_ID);
        return Ok(WarmResult {
            agent_id: desc.id.clone(),
            ok: true,
            models: Some(crate::features::zhihu::models_event(
                &desc.id, "warm", current,
            )),
            collaboration: None,
            usage_used: None,
            usage_size: None,
            error: None,
        });
    }

    if let Some(error) = warm_gate.blocked(&desc.id) {
        return Ok(WarmResult {
            agent_id: desc.id,
            ok: false,
            models: None,
            collaboration: None,
            usage_used: None,
            usage_size: None,
            error: Some(error),
        });
    }

    let remote = match remote_registry
        .resolve_target(request.vault_path.as_deref())
        .await
    {
        Ok(t) => t,
        Err(e) => {
            return Ok(WarmResult {
                agent_id: desc.id,
                ok: false,
                models: None,
                collaboration: None,
                usage_used: None,
                usage_size: None,
                error: Some(e.to_string()),
            });
        }
    };

    let events = AgentEventEmitter::new(window.app_handle().clone(), window.label());
    let agent_id = desc.id.clone();
    let result = warm_agent(
        events,
        desc,
        request.vault_path,
        request.model_id,
        request.force_model,
        request.collaboration_mode_id,
        WarmPromptConfig {
            workflow: request.workflow,
            response_language: request.response_language,
            personal_prompt: request.personal_prompt,
        },
        remote,
        pool.inner().clone(),
    )
    .await;
    if result.ok {
        warm_gate.clear(&agent_id);
    } else if result.error.as_deref()
        != Some(crate::features::agent::session::warm::WARM_CANCELLED_ERROR)
    {
        warm_gate.record_failure(
            &agent_id,
            result.error.as_deref().unwrap_or("agent warm failed"),
        );
    }
    Ok(result)
}
