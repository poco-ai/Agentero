//! Service facade for the Agent feature.
//!
//! Shared by the thin `commands` shells (Tauri IPC) and the desktop bridge
//! RPC (`integration::bridge::host`), so the bridge consumes service-level
//! APIs instead of command shells. Command paths stay
//! `features::agent::commands::*` for `app/handlers.rs`.

use crate::acp::client::agent_spawn_cwd;
use crate::host::{AgentGlobalEvent, AgentHost, AgentWindowEvent, ExternalAgentRunRequest};
use crate::models::{
    AcpDeleteSessionResult, AcpForkSessionResult, AcpListSessionsResult, AcpLoadSessionResult,
    AgentFailedEvent, AgentListResponse, AgentOnly, AgentRegistryState, AgentStatusEvent,
    AgentSteerOutcome, AskUserResponseRequest, CatalogScanResponse, ElicitationResponseRequest,
    PermissionResponded, PermissionResponseRequest, ProbeResult, RunOnceAccepted, RunOnceRequest,
    WarmRequest, WarmResult,
};
use crate::remote_host::RemoteAgentHosts;
use crate::runtime::gates::{
    AskUserAnswer, AskUserGate, ElicitationAnswer, ElicitationGate, PermissionGate,
};
use crate::{
    delete_acp_session, fork_acp_session, list_acp_sessions, load_acp_session, new_ids,
    probe_agent, run_once, warm_agent, AgentEventEmitter, AgentQueryPool, AgentRegistry,
    AgentRunController, AgentWarmGate, AgentWarmPool, PermissionPolicy, RunOnceParams,
    WarmPromptConfig,
};
use agentero_core::error::AppError;
use agentero_core::log_util::{trunc, OpTimer};
use std::sync::Arc;

pub fn list_from_state(state: AgentRegistryState) -> AgentListResponse {
    AgentListResponse {
        agents: state.agents,
        default_id: state.default_id,
        enabled: state.enabled,
    }
}

/// Mounted Agent panels cache their agent list; notify every window after a
/// registry mutation (probe / install / upsert / remove / default) so they
/// refresh without a remount.
pub fn emit_registry_changed(host: &dyn AgentHost) {
    host.emit_global_event(AgentGlobalEvent::RegistryChanged);
}

/// Service for `agent_list_agents`.
pub fn list_agents(registry: &AgentRegistry) -> Result<AgentListResponse, AppError> {
    registry.snapshot().map(list_from_state)
}

/// Service for `agent_scan_catalog`.
pub fn scan_catalog(registry: &AgentRegistry) -> Result<CatalogScanResponse, AppError> {
    registry.scan_catalog()
}

/// Service for `agent_ensure_catalog`.
pub fn ensure_catalog(
    host: &dyn AgentHost,
    registry: &AgentRegistry,
    template_id: &str,
    set_default: bool,
) -> Result<AgentOnly, AppError> {
    let agent = registry.ensure_catalog_agent(template_id, set_default)?;
    emit_registry_changed(host);
    Ok(AgentOnly { agent })
}

/// Service for `agent_probe_catalog`: ensure the catalog agent is registered,
/// then run the ACP initialize probe.
pub async fn probe_catalog(
    host: &dyn AgentHost,
    registry: &AgentRegistry,
    template_id: &str,
) -> Result<ProbeResult, AppError> {
    let desc = registry.ensure_catalog_agent(template_id, false)?;
    if !desc.available {
        let result = ProbeResult {
            agent_id: desc.id.clone(),
            available: false,
            steering_supported: false,
            agent_name: None,
            protocol_version: None,
            error: desc
                .last_error
                .or_else(|| Some(format!("command `{}` not found on PATH", desc.command))),
            session_capabilities: None,
        };
        let _ = registry.apply_probe_result(&desc.id, &result);
        emit_registry_changed(host);
        return Ok(result);
    }
    let result = probe_agent(&desc, None).await;
    let _ = registry.apply_probe_result(&desc.id, &result);
    emit_registry_changed(host);
    Ok(result)
}

/// Service for `agent_cancel_run`.
pub fn cancel_run(runs: &AgentRunController, session_id: &str) -> Result<bool, AppError> {
    runs.cancel(session_id)?;
    Ok(true)
}

/// Service for `agent_steer_run`.
pub async fn steer_run(
    runs: &AgentRunController,
    session_id: &str,
    prompt: String,
) -> Result<AgentSteerOutcome, AppError> {
    runs.steer(session_id, prompt).await
}

/// Service for `agent_respond_permission`.
pub fn respond_permission(
    caller: Option<&str>,
    gate: &PermissionGate,
    request: PermissionResponseRequest,
) -> PermissionResponded {
    let resolved = gate.resolve(&request.request_id, request.option_id, caller);
    PermissionResponded { resolved }
}

/// Service for `agent_respond_elicitation`.
pub fn respond_elicitation(
    caller: Option<&str>,
    gate: &ElicitationGate,
    request: ElicitationResponseRequest,
) -> PermissionResponded {
    let answer = match request.action.as_str() {
        "accept" => ElicitationAnswer::Accept(request.content.unwrap_or_default()),
        "decline" => ElicitationAnswer::Decline,
        _ => ElicitationAnswer::Cancel,
    };
    let resolved = gate.resolve(&request.request_id, answer, caller);
    PermissionResponded { resolved }
}

/// Service for `agent_respond_ask_user`.
pub fn respond_ask_user(
    caller: Option<&str>,
    gate: &AskUserGate,
    request: AskUserResponseRequest,
) -> PermissionResponded {
    let answer = match request.action.as_str() {
        "accept" => AskUserAnswer::Accepted {
            answers: request.answers.unwrap_or_default(),
        },
        _ => AskUserAnswer::Cancelled,
    };
    let resolved = gate.resolve(&request.request_id, answer, caller);
    PermissionResponded { resolved }
}

/// Service for `agent_run_once`: validate, register the run, then spawn the
/// streaming turn in the background and return the accepted ids.
#[allow(clippy::too_many_arguments)]
pub async fn accept_run_once(
    host: Arc<dyn AgentHost>,
    window_label: &str,
    registry: &AgentRegistry,
    runs: &AgentRunController,
    gate: &PermissionGate,
    elicitation_gate: &ElicitationGate,
    ask_user_gate: &AskUserGate,
    warm_gate: &AgentWarmGate,
    warm_pool: Arc<AgentWarmPool>,
    remote_hosts: &dyn RemoteAgentHosts,
    request: RunOnceRequest,
) -> Result<RunOnceAccepted, AppError> {
    let op = OpTimer::start_with(
        "agent_run_once",
        format!(
            "agent_id={} prompt_len={} images={}",
            request.agent_id.as_deref().unwrap_or("default"),
            request.prompt.chars().count(),
            request.images.len()
        ),
    );
    if request.prompt.trim().is_empty() && request.images.is_empty() {
        let err = AppError::message("prompt or images are required");
        op.finish_err(&err);
        return Err(err);
    }

    let desc = match registry.resolve_default(request.agent_id.as_deref()) {
        Ok(d) => d,
        Err(e) => {
            op.finish_err(&e);
            return Err(e);
        }
    };

    // Built-in agents are Host-internal (no external ACP process, no remote
    // host). Skip remote resolution entirely so a local-only agent never fails
    // on a remote-vault target.
    let builtin = crate::models::is_builtin_template(&desc.template);
    let remote_target_early = if builtin {
        None
    } else {
        match remote_hosts
            .resolve_target(request.vault_path.as_deref())
            .await
        {
            Ok(t) => t,
            Err(e) => {
                op.finish_err(&e);
                return Err(e);
            }
        }
    };
    let (session_id, message_id) = new_ids();
    let accepted = RunOnceAccepted {
        session_id: session_id.clone(),
        message_id: message_id.clone(),
        agent_id: desc.id.clone(),
    };

    let cancellation = match runs.register(&session_id) {
        Ok(cancellation) => cancellation,
        Err(error) => {
            op.finish_err(&error);
            return Err(error);
        }
    };

    let events = AgentEventEmitter::for_run(host.clone(), window_label, &session_id);
    // `starting` lands before the accepted ids return, so the webview can paint
    // a loading state for the placeholder line at t=0 (before any stream event).
    events.emit(AgentWindowEvent::Status(AgentStatusEvent::starting(
        session_id.as_str(),
    )));
    // Built-in agents bypass the ACP spawn/stream chain entirely: the Host
    // runs them itself through `ExternalAgentProvider` and emits the same
    // `agent:*` events the panel consumes.
    if builtin {
        let provider = host.builtin_provider(&desc.template);
        let run_controller = runs.clone();
        let log_session_id = session_id.clone();
        let log_agent_id = desc.id.clone();
        let finish_id = session_id.clone();
        let session_for_log = log_session_id.clone();
        let agent_for_log = log_agent_id.clone();
        tokio::spawn(async move {
            if let Some(provider) = provider {
                let context = super::context_turn::prepare_context(
                    &session_id,
                    request.vault_path.as_deref(),
                    None,
                    request.context.as_ref(),
                    request.session_id.clone(),
                );
                provider
                    .run_once(ExternalAgentRunRequest {
                        events,
                        session_id,
                        message_id,
                        agent_id: desc.id,
                        prompt: super::context_turn::insert_context_block(
                            &request.prompt,
                            &context.block,
                        ),
                        prompt_only: context.fingerprint.is_some(),
                        sources: context.prefetched_sources,
                        resume_session_id: request.session_id,
                        model_id: request.model_id,
                        cancellation,
                    })
                    .await;
            } else {
                events.emit(AgentWindowEvent::Failed(AgentFailedEvent {
                    session_id,
                    error: format!("built-in agent provider unavailable for `{}`", desc.id),
                }));
            }
            let _ = run_controller.finish(&finish_id);
            log::info!(
                target: "agentero::op",
                "op end agent_run_session session_id={} agent_id={}",
                trunc(&session_for_log, 48),
                trunc(&agent_for_log, 48)
            );
        });
        op.finish_ok_extra(format!(
            "session_id={} agent_id={} accepted=true builtin=true",
            trunc(&log_session_id, 48),
            trunc(&log_agent_id, 48)
        ));
        return Ok(accepted);
    }

    let permission_gate = gate.clone();
    let elicitation_gate = elicitation_gate.clone();
    let ask_user_gate = ask_user_gate.clone();
    let warm_gate = warm_gate.clone();
    let permission_policy = match request.permission_mode.as_deref() {
        Some("auto") => PermissionPolicy::Auto,
        Some("ask") => PermissionPolicy::Ask,
        // Back-compat: older clients only send `auto_approve`.
        _ if request.auto_approve => PermissionPolicy::Auto,
        _ => PermissionPolicy::Restricted,
    };
    let log_session_id = session_id.clone();
    let log_agent_id = desc.id.clone();
    let session_agent_id = log_agent_id.clone();
    let remote_for_spawn = remote_target_early;
    let run_controller = runs.clone();
    let finish_controller = runs.clone();
    tokio::spawn(async move {
        if desc.template == crate::models::AgentTemplate::Agentero {
            crate::harness::ensure_credits_for_turn(&warm_pool).await;
        }
        let run_result = run_once(RunOnceParams {
            app: events.clone(),
            desc,
            session_id: session_id.clone(),
            message_id,
            prompt: request.prompt,
            is_acp_command: request.is_acp_command,
            images: request.images,
            workflow: request.workflow,
            target: request.target.clone(),
            vault_path: request.vault_path,
            preferred_model_id: request.model_id,
            force_model: request.force_model,
            preferred_collaboration_mode_id: request.collaboration_mode_id,
            preferred_reasoning_effort: request.reasoning_effort,
            prefer_highest_reasoning_effort: request.prefer_highest_reasoning_effort,
            fast_mode: request.fast_mode,
            skill_ids: request.skill_ids,
            permission_policy,
            permission_gate: permission_gate.clone(),
            elicitation_gate: elicitation_gate.clone(),
            ask_user_gate: ask_user_gate.clone(),
            response_language: request.response_language,
            personal_prompt: request.personal_prompt,
            cancellation,
            run_controller: Some(run_controller),
            remote: remote_for_spawn,
            resume_session_id: request.session_id.clone(),
            warm_pool: Some(warm_pool),
            context: request.context,
            resume_transcript: request.resume_transcript,
        })
        .await;
        if run_result.is_ok() {
            warm_gate.clear(&session_agent_id);
        }
        let _ = finish_controller.finish(&session_id);
        log::info!(
            target: "agentero::op",
            "op end agent_run_session session_id={} agent_id={}",
            trunc(&session_id, 48),
            trunc(&session_agent_id, 48)
        );
    });

    op.finish_ok_extra(format!(
        "session_id={} agent_id={} accepted=true",
        trunc(&log_session_id, 48),
        trunc(&log_agent_id, 48)
    ));
    Ok(accepted)
}

/// Service for `agent_list_sessions`: list ACP sessions via `session/list`.
#[allow(clippy::too_many_arguments)]
pub async fn list_sessions(
    registry: &AgentRegistry,
    remote_hosts: &dyn RemoteAgentHosts,
    warm_gate: &AgentWarmGate,
    pool: &AgentWarmPool,
    queries: &Arc<AgentQueryPool>,
    agent_id: Option<String>,
    vault_path: Option<String>,
    cursor: Option<String>,
) -> Result<AcpListSessionsResult, AppError> {
    let op = OpTimer::start_with(
        "agent_list_sessions",
        format!("agent_id={}", agent_id.as_deref().unwrap_or("default")),
    );
    let desc = match registry.resolve_default(agent_id.as_deref()) {
        Ok(desc) => desc,
        Err(error) => {
            op.finish_err(&error);
            return Err(error);
        }
    };
    // Built-in agents keep no server-side session list.
    if crate::models::is_builtin_template(&desc.template) {
        op.finish_ok_extra(format!("agent_id={} builtin=true sessions=0", desc.id));
        return Ok(AcpListSessionsResult {
            sessions: Vec::new(),
            next_cursor: None,
            supported: false,
        });
    }
    if let Some(error) = warm_gate.blocked(&desc.id) {
        let error = AppError::message(error);
        op.finish_err(&error);
        return Err(error);
    }
    let remote_target = match remote_hosts.resolve_target(vault_path.as_deref()).await {
        Ok(t) => t,
        Err(e) => {
            op.finish_err(&e);
            return Err(e);
        }
    };
    let cwd = match agent_spawn_cwd(remote_target.as_deref(), vault_path.as_deref()) {
        Ok(cwd) => cwd,
        Err(error) => {
            op.finish_err(&error);
            return Err(error);
        }
    };
    match list_acp_sessions(queries, &desc, cwd, cursor, remote_target.as_ref()).await {
        Ok(mut result) => {
            let hidden = pool.unprompted_ids();
            let dismissed = pool.dismissed_ids();
            if !hidden.is_empty() || !dismissed.is_empty() {
                result.sessions.retain(|session| {
                    !hidden.contains(&session.session_id)
                        && !dismissed.contains(&session.session_id)
                });
            }
            warm_gate.clear(&desc.id);
            op.finish_ok_extra(format!(
                "agent_id={} supported={} sessions={} truncated={}",
                trunc(&desc.id, 48),
                result.supported,
                result.sessions.len(),
                result.next_cursor.is_some()
            ));
            Ok(result)
        }
        Err(error) => {
            warm_gate.record_failure(&desc.id, &error.to_string());
            op.finish_err(&error);
            Err(error)
        }
    }
}

/// Service for `agent_load_session`: load an ACP session's history via
/// `session/load`.
pub async fn load_session(
    registry: &AgentRegistry,
    remote_hosts: &dyn RemoteAgentHosts,
    pool: &AgentWarmPool,
    queries: &Arc<AgentQueryPool>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
) -> Result<AcpLoadSessionResult, AppError> {
    let desc = registry.resolve_default(agent_id.as_deref())?;
    // Built-in agents have no ACP history to replay.
    if crate::models::is_builtin_template(&desc.template) {
        return Ok(AcpLoadSessionResult {
            session_id,
            title: None,
            lines: Vec::new(),
        });
    }
    pool.release_idle_session(&desc.id, &session_id).await;
    let remote_target = remote_hosts.resolve_target(vault_path.as_deref()).await?;
    let cwd = agent_spawn_cwd(remote_target.as_deref(), vault_path.as_deref())?;
    let mut result =
        load_acp_session(queries, &desc, session_id, cwd, remote_target.as_ref()).await?;
    if let Some(vault) = vault_path.as_deref().filter(|_| remote_target.is_none()) {
        if let Err(error) = super::session::receipts::restore(
            std::path::Path::new(vault),
            &desc.id,
            &result.session_id,
            &mut result.lines,
        ) {
            log::warn!(target: "agentero::agent", "restore turn receipts: {error}");
        }
    }
    Ok(result)
}

/// Service for `agent_fork_session`: fork an ACP session natively when the
/// agent advertises `session/fork`, or return `{ sessionId: None, native: false }`
/// so the frontend can smoothly perform a context-seeded fork.
#[allow(clippy::too_many_arguments)]
pub async fn fork_session(
    host: &dyn AgentHost,
    registry: &AgentRegistry,
    remote_hosts: &dyn RemoteAgentHosts,
    queries: &Arc<AgentQueryPool>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
    before_user: Option<Vec<String>>,
    response_language: Option<String>,
    personal_prompt: Option<String>,
) -> Result<AcpForkSessionResult, AppError> {
    let session_id = session_id.trim().to_string();
    if session_id.is_empty() {
        return Ok(AcpForkSessionResult {
            session_id: None,
            native: false,
        });
    }
    let desc = registry.resolve_default(agent_id.as_deref())?;
    if crate::models::is_builtin_template(&desc.template) {
        return Ok(AcpForkSessionResult {
            session_id: None,
            native: false,
        });
    }
    let remote_target = remote_hosts.resolve_target(vault_path.as_deref()).await?;
    let cwd = agent_spawn_cwd(remote_target.as_deref(), vault_path.as_deref())?;
    let cli = super::session::run::resolve_turn_cli(
        host,
        &desc,
        vault_path.as_deref(),
        remote_target.as_deref(),
        false,
    );
    let static_system_prompt = super::session::run::resolve_session_static_prompt(
        &desc,
        Some("free"),
        &[],
        response_language.as_deref(),
        personal_prompt.as_deref(),
        vault_path.as_deref(),
        cli.as_deref(),
        false,
    );
    match fork_acp_session(
        queries,
        &desc,
        &session_id,
        cwd,
        remote_target.as_ref(),
        before_user,
        static_system_prompt.as_deref(),
    )
    .await
    {
        Ok(Some(new_id)) => Ok(AcpForkSessionResult {
            session_id: Some(new_id),
            native: true,
        }),
        Ok(None) => Ok(AcpForkSessionResult {
            session_id: None,
            native: false,
        }),
        Err(error) => {
            log::warn!(target: "agentero::agent", "native session/fork failed, falling back: {error}");
            Ok(AcpForkSessionResult {
                session_id: None,
                native: false,
            })
        }
    }
}

/// Service for `agent_delete_session`.
///
/// The id is recorded locally before any ACP call, so a later `session/list`
/// hides it even when the agent has no `session/delete` or the RPC fails.
/// An idle warm slot bound to this id is dropped so the next turn does not
/// continue a conversation the user just removed.
pub async fn delete_session(
    registry: &AgentRegistry,
    remote_hosts: &dyn RemoteAgentHosts,
    pool: &AgentWarmPool,
    queries: &Arc<AgentQueryPool>,
    agent_id: Option<String>,
    session_id: String,
    vault_path: Option<String>,
) -> Result<AcpDeleteSessionResult, AppError> {
    let session_id = session_id.trim().to_string();
    if session_id.is_empty() {
        return Err(AppError::message("session id is required"));
    }
    let desc = registry.resolve_default(agent_id.as_deref())?;
    pool.dismiss_session(&session_id);
    pool.drop_session(&desc.id, &session_id);

    if crate::models::is_builtin_template(&desc.template) {
        return Ok(AcpDeleteSessionResult {
            session_id,
            deleted_on_agent: false,
            agent_error: None,
        });
    }

    let remote_target = remote_hosts.resolve_target(vault_path.as_deref()).await?;
    let cwd = agent_spawn_cwd(remote_target.as_deref(), vault_path.as_deref())?;
    if let Some(vault) = vault_path.as_deref().filter(|_| remote_target.is_none()) {
        super::session::receipts::forget(std::path::Path::new(vault), &desc.id, &session_id)?;
    }
    match delete_acp_session(queries, &desc, &session_id, cwd, remote_target.as_ref()).await {
        Ok(true) => Ok(AcpDeleteSessionResult {
            session_id,
            deleted_on_agent: true,
            agent_error: None,
        }),
        Ok(false) => Ok(AcpDeleteSessionResult {
            session_id,
            deleted_on_agent: false,
            agent_error: None,
        }),
        Err(error) => Ok(AcpDeleteSessionResult {
            session_id,
            deleted_on_agent: false,
            agent_error: Some(error.to_string()),
        }),
    }
}

/// Service for `agent_warm`: background ACP start (or built-in provider
/// warm-up) when Chat opens.
pub async fn warm_session(
    host: Arc<dyn AgentHost>,
    window_label: &str,
    registry: &AgentRegistry,
    remote_hosts: &dyn RemoteAgentHosts,
    warm_gate: &AgentWarmGate,
    pool: Arc<AgentWarmPool>,
    request: WarmRequest,
) -> WarmResult {
    let desc = match registry.resolve_default(request.agent_id.as_deref()) {
        Ok(d) => d,
        Err(e) => {
            return WarmResult {
                agent_id: request.agent_id.unwrap_or_default(),
                ok: false,
                models: None,
                collaboration: None,
                commands: None,
                usage_used: None,
                usage_size: None,
                error: Some(e.to_string()),
            };
        }
    };

    // Built-in agents have nothing to spawn; delegate warm-up to the host's
    // `ExternalAgentProvider` so the config bar / composer render without a run.
    if crate::models::is_builtin_template(&desc.template) {
        let events = AgentEventEmitter::new(host.clone(), window_label);
        if let Some(provider) = host.builtin_provider(&desc.template) {
            return provider.warm(&events, &desc.id, request.model_id.as_deref());
        }
        return WarmResult {
            agent_id: desc.id.clone(),
            ok: false,
            models: None,
            collaboration: None,
            commands: None,
            usage_used: None,
            usage_size: None,
            error: Some(format!(
                "built-in agent provider unavailable for `{}`",
                desc.id
            )),
        };
    }

    if let Some(error) = warm_gate.blocked(&desc.id) {
        return WarmResult {
            agent_id: desc.id,
            ok: false,
            models: None,
            collaboration: None,
            commands: None,
            usage_used: None,
            usage_size: None,
            error: Some(error),
        };
    }

    let remote = match remote_hosts
        .resolve_target(request.vault_path.as_deref())
        .await
    {
        Ok(t) => t,
        Err(e) => {
            return WarmResult {
                agent_id: desc.id,
                ok: false,
                models: None,
                collaboration: None,
                commands: None,
                usage_used: None,
                usage_size: None,
                error: Some(e.to_string()),
            };
        }
    };

    let events = AgentEventEmitter::new(host, window_label);
    if desc.template == crate::models::AgentTemplate::Agentero {
        crate::harness::ensure_credits_for_turn(pool.as_ref()).await;
    }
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
        pool,
    )
    .await;
    if result.ok {
        warm_gate.clear(&agent_id);
    } else if result.error.as_deref() != Some(crate::session::warm::WARM_CANCELLED_ERROR) {
        warm_gate.record_failure(
            &agent_id,
            result.error.as_deref().unwrap_or("agent warm failed"),
        );
    }
    result
}
