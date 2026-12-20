//! Single-turn ACP run orchestration (prompt → session → stream → complete).

use crate::acp::client::{
    acp_err, acp_terminals, agent_spawn_cwd, cancelled_payload, client_initialize_request,
    close_acp_session_best_effort, timed_acp_initialize, timed_acp_load_session,
    timed_acp_new_session, timed_acp_resume_session, to_acp_agent, wait_for_cancellation,
};
use crate::acp::interaction::PermissionPolicy;
use crate::acp::probe::sync_steering_capability;
use crate::acp::terminal::AcpTerminalManager;
use crate::acp::updates::{
    agent_cost_from_acp, emit_rich_session_update, emit_session_config_options,
    extract_acp_tool_file_signals, is_pi_startup_banner, models_from_config_options,
    normalized_available_command_names, should_drop_codex_instruction_warning, stream_from_update,
    ToolUpdateState,
};
use crate::budget::ACP_TIMEOUT;
use crate::context_turn::{insert_context_block, insert_resume_transcript, prepare_context};
use crate::hosted_turn::{HostedTurn, TurnLease};
use crate::models::{
    is_builtin_template, AgentCost, AgentDescriptor, AgentFailedEvent, AgentResultPayload,
    AgentStatusEvent, AgentSteerOutcome, AgentStreamEvent, AgentStreamKind, AgentTemplate,
    AgentTurnFileChange, AgentTurnTelemetry, PromptImage,
};
use crate::prompt::envelope::{
    acp_system_prompt, build_prompt, build_slim_user_prompt, build_static_system_prompt,
    format_turn_footer, system_prompt_fingerprint, StaticCliContext, TURN_RECEIPT_KEY,
    TURN_TAG_CLOSE, TURN_TAG_OPEN,
};
use crate::prompt::skills::{
    load_skill_instructions, plan_skill_dispatch, skill_activation_prefix, skill_mention_style,
};
use crate::registry::templates::{agent_policy, AgentPolicy};
use crate::runtime::events::AgentEventEmitter;
use crate::runtime::gates::{AskUserGate, ElicitationGate, PermissionGate};
use crate::runtime::stream::{StreamCoalescer, STREAM_COALESCE_WINDOW};
use crate::runtime::{AgentRunController, SteerRequest};
use crate::session::config::RunPreferences;
use crate::session::handlers::{
    agentero_turn_builder, clear_turn, install_turn, new_registry, ActiveTurn,
};
use crate::session::pool::{
    command_scope_key, pool_key, AgentWarmPool, CommandScopeKey, PooledSlot,
};
use crate::session::warm::discard_unprompted_session;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, ImageContent, LoadSessionRequest, NewSessionRequest,
    PromptRequest, ResumeSessionRequest, SessionId, SessionNotification, SessionUpdate,
    TextContent,
};
use agent_client_protocol::{v1::ConnectionTo, Agent, UntypedMessage};
use agentero_core::error::AppError;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

/// Input for one `run_once` turn. Collapses the previous 24 positional params.
/// Clone so a failed pooled attempt can fall back to the cold path unchanged.
#[derive(Clone)]
pub struct RunOnceParams {
    pub app: AgentEventEmitter,
    pub desc: AgentDescriptor,
    pub session_id: String,
    pub message_id: String,
    pub prompt: String,
    pub is_acp_command: bool,
    pub images: Vec<PromptImage>,
    pub workflow: Option<String>,
    pub target: Option<String>,
    pub vault_path: Option<String>,
    pub preferred_model_id: Option<String>,
    /// Explicit user pick: send one `set_config_option` even when the agent
    /// reports the same model as current (Fix #1087).
    pub force_model: bool,
    pub preferred_collaboration_mode_id: Option<String>,
    pub preferred_reasoning_effort: Option<String>,
    pub prefer_highest_reasoning_effort: bool,
    pub fast_mode: Option<bool>,
    pub skill_ids: Vec<String>,
    pub permission_policy: PermissionPolicy,
    pub permission_gate: PermissionGate,
    pub elicitation_gate: ElicitationGate,
    pub ask_user_gate: AskUserGate,
    pub response_language: Option<String>,
    pub personal_prompt: Option<String>,
    pub cancellation: watch::Receiver<bool>,
    pub run_controller: Option<AgentRunController>,
    pub remote: Option<Arc<dyn crate::remote_host::RemoteAgentLaunch>>,
    pub resume_session_id: Option<String>,
    /// Pool of warm connections consulted before the cold spawn chain.
    pub warm_pool: Option<Arc<AgentWarmPool>>,
    /// Vault anchors for this turn. Empty means the historical prompt path.
    pub context: Option<agentero_core::features::context::ContextRequest>,
    /// Earlier chat turns. Used only when the context fingerprint refuses to
    /// resume `resume_session_id`, so the new session still sees the conversation.
    pub resume_transcript: Option<String>,
}

/// Static session prompt and the two per-turn `user` prompt renderings
/// (capability-routed after `initialize` reports `sessionCapabilities.systemPrompt`).
#[derive(Clone, Debug)]
struct TurnPrompts {
    static_system_prompt: Option<String>,
    slim_user_prompt: String,
    fallback_user_prompt: String,
}

impl TurnPrompts {
    fn select_user_prompt(&self, supports_system_prompt: bool) -> String {
        if supports_system_prompt && self.static_system_prompt.is_some() {
            self.slim_user_prompt.clone()
        } else {
            self.fallback_user_prompt.clone()
        }
    }
}

/// Resolve the local turn CLI executable when the agent/vault combination can
/// invoke hosted CLI commands. Shared by `run_once`, `warm_agent`, and `fork_session`
/// so session-level `system_prompt` text and fingerprints stay identical.
pub(crate) fn resolve_turn_cli(
    host: &dyn crate::host::AgentHost,
    desc: &AgentDescriptor,
    vault_path: Option<&str>,
    remote: Option<&dyn crate::remote_host::RemoteAgentLaunch>,
    is_acp_command: bool,
) -> Option<PathBuf> {
    if remote.is_none()
        && !is_acp_command
        && vault_path.is_some()
        && !is_builtin_template(&desc.template)
        && (desc.template != AgentTemplate::Custom || desc.supports_shell)
    {
        crate::install::turn_cli(host)
    } else {
        None
    }
}

/// Build the session-level static `system_prompt` text for an ACP session.
/// Shared by `run_once`, `warm_agent`, and `fork_session` so warm-pool keys
/// and session lifecycle requests always agree.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_session_static_prompt(
    desc: &AgentDescriptor,
    workflow: Option<&str>,
    skill_ids: &[String],
    response_language: Option<&str>,
    personal_prompt: Option<&str>,
    vault_path: Option<&str>,
    cli: Option<&Path>,
    is_acp_command: bool,
) -> Option<String> {
    if is_acp_command {
        return None;
    }
    let skill_style = skill_mention_style(&desc.template);
    let canonical_vault = vault_path
        .map(Path::new)
        .map(agentero_core::fs::canonicalize_best_effort);
    // Built-in Agentero Harness bridges research ops & desktop tools directly
    // in-process; omit the external-CLI shell invocation boilerplate so the
    // model uses native tools instead of shelling out to `agentero-cli`.
    let cli_ctx = if desc.template == crate::models::AgentTemplate::Agentero {
        None
    } else {
        match (cli, canonical_vault.as_deref()) {
            (Some(cli_exe), Some(vault_path)) => Some(StaticCliContext {
                cli_exe,
                vault_path,
            }),
            _ => None,
        }
    };
    build_static_system_prompt(
        workflow,
        skill_style,
        skill_ids,
        response_language,
        personal_prompt,
        cli_ctx,
    )
}

pub(crate) fn build_new_session_request(
    cwd: PathBuf,
    mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    supports_system_prompt: bool,
    static_system_prompt: Option<&str>,
) -> NewSessionRequest {
    let mut request = NewSessionRequest::new(cwd).mcp_servers(mcp_servers);
    if supports_system_prompt {
        if let Some(sp) = acp_system_prompt(static_system_prompt) {
            request = request.system_prompt(sp);
        }
    }
    request
}

fn build_resume_session_request(
    rid: &str,
    cwd: PathBuf,
    mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    supports_system_prompt: bool,
    static_system_prompt: Option<&str>,
) -> ResumeSessionRequest {
    let mut request = ResumeSessionRequest::new(SessionId::new(rid), cwd).mcp_servers(mcp_servers);
    if supports_system_prompt {
        if let Some(sp) = acp_system_prompt(static_system_prompt) {
            request = request.system_prompt(sp);
        }
    }
    request
}

fn build_load_session_request(
    rid: &str,
    cwd: PathBuf,
    mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    supports_system_prompt: bool,
    static_system_prompt: Option<&str>,
) -> LoadSessionRequest {
    let mut request = LoadSessionRequest::new(SessionId::new(rid), cwd).mcp_servers(mcp_servers);
    if supports_system_prompt {
        if let Some(sp) = acp_system_prompt(static_system_prompt) {
            request = request.system_prompt(sp);
        }
    }
    request
}

/// Prompt/cwd prepared before any ACP I/O.
#[derive(Clone)]
struct RunTurnPrep {
    prompts: TurnPrompts,
    prompt_images: Vec<PromptImage>,
    cwd: PathBuf,
    mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    /// Provider session to continue after the context fingerprint check.
    resume_session_id: Option<String>,
    context_fingerprint: Option<String>,
    prefetched_sources: Vec<String>,
    context_vault: Option<PathBuf>,
    active_context: Option<serde_json::Value>,
    skip_warm_pool: bool,
    turn: Option<Arc<TurnLease>>,
    turn_cli_dir: Option<PathBuf>,
}

/// Everything the connection turn needs beyond the shared state.
struct RunTurnInput {
    prompts: TurnPrompts,
    prompt_images: Vec<PromptImage>,
    cwd: PathBuf,
    /// Provider session id to continue (resume/load) instead of `session/new`.
    resume_session_id: Option<String>,
    mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    preferences: RunPreferences,
}

/// Session established by the connect phase of a turn.
#[derive(Clone)]
struct ConnectedSession {
    acp_session_id: SessionId,
    config_options: Vec<agent_client_protocol::v1::schema::SessionConfigOption>,
    /// Resolved provider resume id when continuing an earlier session
    /// (drives the history-replay buffer clear before the prompt).
    resume_id: Option<String>,
    supports_steering: bool,
    supports_system_prompt: bool,
}

/// Outcome of a cancellable phase of the run turn.
#[allow(clippy::large_enum_variant)]
enum TurnPhase<T> {
    /// The phase completed; the turn continues with this value.
    Ready(T),
    /// The run was cancelled; `agent:completed` was already emitted.
    Cancelled(AgentResultPayload),
}

/// True when `session/prompt` never left the process. The pooled connection
/// is dead; the turn must be retried on a fresh process via `session/load`
/// instead of failing and dropping the conversation.
pub(crate) fn prompt_was_not_delivered(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("connection is no longer running")
        || lower.contains("failed to send outgoing request")
}

/// Error from the prompt phase tagged by whether the `PromptRequest` was
/// already dispatched: only pre-prompt failures let the pooled path hand off
/// to the cold retry; post-prompt failures are terminal.
struct PromptPhaseError {
    pre_prompt: bool,
    error: agent_client_protocol::Error,
}

impl PromptPhaseError {
    fn pre_prompt(error: agent_client_protocol::Error) -> Self {
        Self {
            pre_prompt: true,
            error,
        }
    }

    fn post_prompt(error: agent_client_protocol::Error) -> Self {
        Self {
            pre_prompt: false,
            error,
        }
    }
}

/// Emit `agent:failed` for a run that could not start or complete.
fn emit_run_failed(app: &AgentEventEmitter, session_id: &str, error: &impl std::fmt::Display) {
    app.emit(crate::host::AgentWindowEvent::Failed(AgentFailedEvent {
        session_id: session_id.to_string(),
        error: error.to_string(),
    }));
}

/// Prompt-assembly phase: resolve skill instructions, template the prompt, and
/// pick the working directory. Emits `agent:failed` and errors when a selected
/// local skill cannot be loaded or the spawn cwd cannot be resolved.
async fn prepare_run_turn(params: &RunOnceParams) -> Result<RunTurnPrep, AppError> {
    let cwd = match agent_spawn_cwd(params.remote.as_deref(), params.vault_path.as_deref()) {
        Ok(cwd) => cwd,
        Err(error) => {
            emit_run_failed(&params.app, &params.session_id, &error);
            return Err(error);
        }
    };
    let skill_style = skill_mention_style(&params.desc.template);
    let (native_skill_ids, skill_instructions) = if params.is_acp_command {
        (Vec::new(), String::new())
    } else {
        let scope = command_scope_key(&params.desc.id, &cwd, params.remote.as_ref());
        let available_commands = params
            .warm_pool
            .as_ref()
            .map(|pool| pool.available_commands(&scope))
            .unwrap_or_default();
        let dispatch =
            match plan_skill_dispatch(&params.skill_ids, skill_style, &available_commands) {
                Ok(plan) => plan,
                Err(error) => {
                    emit_run_failed(&params.app, &params.session_id, &error);
                    return Err(error);
                }
            };
        let instructions = if dispatch.injected_ids.is_empty() {
            String::new()
        } else {
            // Skills: local vault path, or remote work_root after materializing SKILL.md from SFTP.
            let skill_vault = if let Some(ref r) = params.remote {
                if let Err(e) = r.materialize_skills().await {
                    log::warn!(target: "agentero::agent", "materialize remote skills: {e}");
                }
                Some(r.work_root().to_string_lossy().into_owned())
            } else {
                params.vault_path.clone()
            };
            match load_skill_instructions(&dispatch.injected_ids, skill_vault.as_deref()) {
                Ok(instructions) => instructions,
                Err(error) => {
                    emit_run_failed(&params.app, &params.session_id, &error);
                    return Err(error);
                }
            }
        };
        (dispatch.native_ids, instructions)
    };
    let activated_user_prompt = if params.is_acp_command {
        params.prompt.clone()
    } else {
        let user_prompt = if params.prompt.trim().is_empty() && !params.images.is_empty() {
            // Shared fallback for visual crops and general composer attachments.
            "Please analyze the attached image(s).".to_string()
        } else {
            params.prompt.clone()
        };
        // Prefix native skill triggers (e.g. Codex `$id`) only for skills this
        // agent advertised in `available_commands`; fallback-injected skills
        // carry their instructions inside `<agentero_skill>` without a bogus trigger.
        let activation = skill_activation_prefix(&native_skill_ids, skill_style);
        format!("{activation}{user_prompt}")
    };
    let cli = resolve_turn_cli(
        params.app.host().as_ref(),
        &params.desc,
        params.vault_path.as_deref(),
        params.remote.as_deref(),
        params.is_acp_command,
    );
    let turn_cli_dir = cli
        .as_ref()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let static_system_prompt = resolve_session_static_prompt(
        &params.desc,
        params.workflow.as_deref(),
        &params.skill_ids,
        params.response_language.as_deref(),
        params.personal_prompt.as_deref(),
        params.vault_path.as_deref(),
        cli.as_deref(),
        params.is_acp_command,
    );
    let mut prepared = if params.is_acp_command {
        prepare_context(
            &params.session_id,
            None,
            None,
            None,
            params.resume_session_id.clone(),
        )
    } else {
        prepare_context(
            &params.session_id,
            params.vault_path.as_deref(),
            cli.as_deref(),
            params.context.as_ref(),
            params.resume_session_id.clone(),
        )
    };
    let resumed_chat_fallback = prepared.resume_session_id.is_some()
        && !params.is_acp_command
        && static_system_prompt.is_some()
        && matches!(params.workflow.as_deref(), None | Some("free" | "qa"));
    let mut fallback_instruction: Option<String> = None;
    let mut turn_footer: Option<String> = None;
    let is_agentero_native = params.desc.template == AgentTemplate::Agentero;
    let turn = if let (Some(exe), Some(vault)) = (cli.as_ref(), params.vault_path.as_deref()) {
        let lease = HostedTurn::begin(
            Path::new(vault),
            params.app.window_binding(),
            params.cancellation.clone(),
            prepared.grant,
        );
        let binding = if lease.0.grant.is_some() {
            agentero_core::features::context::CLI_GRANT_ENV
        } else {
            agentero_core::features::context::TURN_ENV
        };
        // Hosted CLI calls drop their request into `<vault>/.agentero/ipc`, so
        // the CLI has to know the vault without guessing from its own cwd: an
        // isolated shell (the agent sandbox) often starts elsewhere, and the
        // config-dir fallback is exactly what a sandbox cannot reach (#1234).
        let vault_env = agentero_core::features::context::VAULT_ENV;
        let vault_path = lease.0.vault().display().to_string();
        let short_cmd = exe
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("agentero-cli");
        let instructions = if is_agentero_native {
            if lease.0.grant.is_some() && prepared.whole_paper {
                prepared.block.push_str(
                    "\nFor paper questions, use your native `evidence_read` / `paper_get` \
                     (and `pdf_render_page` for figures, charts or tables) directly.",
                );
            }
            "Use your native research and desktop tools directly; call `app_present` after writing a requested deliverable.".to_owned()
        } else {
            let first_command =
                lease
                    .0
                    .grant
                    .as_ref()
                    .filter(|_| prepared.whole_paper)
                    .map(|grant| {
                        super::super::context_turn::first_read(
                            exe,
                            &vault_path,
                            &lease.0.token,
                            &grant.allowed[0].path,
                        )
                    });
            if let Some(cmd) = first_command {
                prepared.block.push_str(&format!(
                    "\nFor paper questions start here (keep turn handles private):\n{cmd}"
                ));
                "After writing a requested deliverable, call app present FILE.".to_owned()
            } else {
                format!(
                    "Use `{short_cmd}` (full path `{}`; env is pre-loaded; in isolated shells set {binding}={} and {vault_env}={vault_path}). Keep the handle private. After writing a requested deliverable, call app present FILE.",
                    exe.display(),
                    lease.0.token
                )
            }
        };
        fallback_instruction = Some(format!(
            "{instructions}\n{}{}",
            super::receipts::MARKER,
            params.message_id
        ));
        turn_footer = Some(if is_agentero_native {
            format_receipt_only_turn_footer(&params.message_id)
        } else {
            format_turn_footer(binding, &lease.0.token, &params.message_id)
        });
        Some(lease)
    } else {
        None
    };
    let effective_resume_transcript =
        if params.resume_session_id.is_some() && prepared.resume_session_id.is_none() {
            params
                .resume_transcript
                .as_deref()
                .filter(|text| !text.trim().is_empty())
        } else {
            None
        };
    let fallback_user_prompt = if resumed_chat_fallback {
        let mut ctx_parts = Vec::new();
        if !prepared.block.trim().is_empty() {
            ctx_parts.push(prepared.block.trim().to_owned());
        }
        if let Some(inst) = fallback_instruction.as_deref() {
            ctx_parts.push(inst.to_owned());
        }
        build_slim_user_prompt(
            &activated_user_prompt,
            params.target.as_deref(),
            &ctx_parts.join("\n\n"),
            None,
            &skill_instructions,
            None,
        )
    } else {
        let mut prompt = if params.is_acp_command {
            params.prompt.clone()
        } else {
            format!(
                "{}{}",
                build_prompt(
                    params.workflow.as_deref(),
                    &activated_user_prompt,
                    params.target.as_deref(),
                    skill_style,
                    &params.skill_ids,
                    params.response_language.as_deref(),
                    params.personal_prompt.as_deref(),
                ),
                skill_instructions
            )
        };
        if let Some(inst) = fallback_instruction.as_deref() {
            prompt = insert_context_block(&prompt, inst);
        }
        prompt = insert_context_block(&prompt, &prepared.block);
        if let Some(transcript) = effective_resume_transcript {
            prompt = insert_resume_transcript(&prompt, transcript);
        }
        prompt
    };
    let slim_user_prompt = if params.is_acp_command || static_system_prompt.is_none() {
        fallback_user_prompt.clone()
    } else {
        build_slim_user_prompt(
            &activated_user_prompt,
            params.target.as_deref(),
            &prepared.block,
            effective_resume_transcript,
            &skill_instructions,
            turn_footer.as_deref(),
        )
    };
    let prompts = TurnPrompts {
        static_system_prompt,
        slim_user_prompt,
        fallback_user_prompt,
    };
    let active_context = if is_agentero_native {
        summarize_active_context(params.context.as_ref(), Some(&prepared.block))
    } else {
        None
    };
    let prompt_images = params.images.clone();
    let mcp_servers = Vec::new();
    Ok(RunTurnPrep {
        prompts,
        prompt_images,
        cwd,
        mcp_servers,
        resume_session_id: prepared.resume_session_id,
        context_fingerprint: prepared.fingerprint,
        prefetched_sources: prepared.prefetched_sources,
        turn,
        turn_cli_dir,
        context_vault: prepared.vault,
        active_context,
        // Built-in Agentero Harness receives `turnToken` per-prompt via `_meta.agentero`
        // and runs research tools in-process, so it can safely reuse warm connections.
        skip_warm_pool: prepared.skip_warm_pool && !is_agentero_native,
    })
}

/// Shared state for one `run_once` turn, cloned into the ACP notification /
/// permission / elicitation handlers and the connection turn future.
#[derive(Clone)]
pub(crate) struct RunOnceContext {
    pub(crate) app: AgentEventEmitter,
    pub(crate) session_id: String,
    message_id: String,
    agent_id: String,
    is_agentero_native: bool,
    /// Per-template stream policy: startup-banner and instruction-warning
    /// chunks that must not reach the transcript (`registry::templates`).
    policy: AgentPolicy,
    content_buf: Arc<Mutex<String>>,
    thought_buf: Arc<Mutex<String>>,
    coalescer: StreamCoalescer,
    /// session/load (and some resume paths) replay history as SessionNotification.
    /// Until we open the gate, drop stream/tool/plan so turn N does not re-paint
    /// turn N-1 into the new streaming bubble (Grok multi-turn).
    live_stream: Arc<AtomicBool>,
    /// Set immediately before `session/prompt` is sent. Cancel-before-send
    /// leaves this false so an unused warm session stays hidden.
    prompt_sent: Arc<AtomicBool>,
    stop_reason: Arc<Mutex<Option<String>>>,
    tools: Arc<Mutex<ToolUpdateState>>,
    /// Terminal capability: headless command execution on behalf of the agent.
    terminals: Arc<tokio::sync::Mutex<AcpTerminalManager>>,
    context_fingerprint: Option<String>,
    prefetched_sources: Vec<String>,
    context_vault: Option<PathBuf>,
    active_context: Option<serde_json::Value>,
    turn: Option<Arc<HostedTurn>>,
    workflow: String,
    vault_path: Option<String>,
    target: Option<String>,
    telemetry: Arc<Mutex<TurnTelemetryTracker>>,
    turn_changes: Arc<Mutex<TurnChangeTracker>>,
    run_controller: Option<AgentRunController>,
    warm_pool: Option<Arc<AgentWarmPool>>,
    command_scope: CommandScopeKey,
}

#[derive(Default)]
struct TurnChangeTracker {
    local_vault: Option<PathBuf>,
    before_map: Option<
        std::collections::HashMap<String, agentero_core::features::vault::review::TurnFileSnapshot>,
    >,
    acp_signals: Vec<agentero_core::features::vault::review::AcpFileSignal>,
    finalized: Option<Vec<AgentTurnFileChange>>,
}

impl TurnChangeTracker {
    fn new(local_vault: Option<PathBuf>) -> Self {
        Self {
            local_vault,
            ..Self::default()
        }
    }

    fn begin(&mut self) {
        let Some(vault) = self.local_vault.as_deref() else {
            return;
        };
        match agentero_core::features::vault::review::capture_turn_start(vault) {
            Ok(map) => {
                self.before_map = Some(map);
                self.acp_signals.clear();
                self.finalized = None;
            }
            Err(error) => {
                log::warn!(target: "agentero::agent", "capture turn start snapshot: {error}");
            }
        }
    }

    fn note_acp_signals(
        &mut self,
        signals: Vec<agentero_core::features::vault::review::AcpFileSignal>,
    ) {
        if signals.is_empty() {
            return;
        }
        if let Some(vault) = self.local_vault.as_deref() {
            for sig in &signals {
                if sig.old_text.is_some() {
                    let _ = agentero_core::features::vault::review::record_acp_pre_edit_baseline(
                        vault,
                        &sig.path,
                        sig.old_text.as_deref(),
                    );
                }
            }
        }
        self.acp_signals.extend(signals);
    }

    fn finish(&mut self) -> Vec<AgentTurnFileChange> {
        if let Some(existing) = &self.finalized {
            return existing.clone();
        }
        let Some(vault) = self.local_vault.as_deref() else {
            return Vec::new();
        };
        let Some(before) = self.before_map.as_ref() else {
            return Vec::new();
        };
        let changes = match agentero_core::features::vault::review::finalize_turn_changes(
            vault,
            before,
            &self.acp_signals,
        ) {
            Ok(list) => list
                .into_iter()
                .map(|item| AgentTurnFileChange {
                    path: item.rel_path,
                    status: item.status.as_str().to_string(),
                    added_lines: item.added_lines,
                    removed_lines: item.removed_lines,
                    added_words: Some(item.added_words),
                    removed_words: Some(item.removed_words),
                    before_snapshot_id: Some(item.before_snapshot_id),
                    after_snapshot_id: Some(item.after_snapshot_id),
                })
                .collect(),
            Err(error) => {
                log::warn!(target: "agentero::agent", "finalize turn file changes: {error}");
                Vec::new()
            }
        };
        self.finalized = Some(changes.clone());
        changes
    }
}

const MAX_PLAUSIBLE_TPS: f64 = 5000.0;

#[derive(Default)]
struct TurnTelemetryTracker {
    started_at: Option<std::time::Instant>,
    first_token_at: Option<std::time::Instant>,
    active_tools: std::collections::HashMap<String, std::time::Instant>,
    tool_intervals: Vec<(u64, u64)>,
    cost: Option<AgentCost>,
    model_id: Option<String>,
    usage: Option<agent_client_protocol::v1::schema::Usage>,
}

impl TurnTelemetryTracker {
    fn start(&mut self, model_id: Option<String>) {
        self.started_at = Some(std::time::Instant::now());
        self.first_token_at = None;
        self.active_tools.clear();
        self.tool_intervals.clear();
        self.usage = None;
        if model_id.is_some() {
            self.model_id = model_id;
        }
    }

    fn note_first_token(&mut self) {
        if self.started_at.is_some() && self.first_token_at.is_none() {
            self.first_token_at = Some(std::time::Instant::now());
        }
    }

    fn note_tool_start(&mut self, tool_call_id: &str) {
        if self.started_at.is_some() {
            self.active_tools
                .entry(tool_call_id.to_string())
                .or_insert_with(std::time::Instant::now);
        }
    }

    fn note_tool_end(&mut self, tool_call_id: &str) {
        let Some(started) = self.started_at else {
            return;
        };
        if let Some(tool_start) = self.active_tools.remove(tool_call_id) {
            let now = std::time::Instant::now();
            let s = tool_start.saturating_duration_since(started).as_millis() as u64;
            let e = now.saturating_duration_since(started).as_millis() as u64;
            if e > s {
                self.tool_intervals.push((s, e));
            }
        }
    }

    fn build(&mut self) -> Option<AgentTurnTelemetry> {
        let started = self.started_at?;
        let now = std::time::Instant::now();
        let elapsed_ms = now.saturating_duration_since(started).as_millis() as u64;
        // Close any tools that did not emit a terminal status before prompt end.
        for (_, tool_start) in self.active_tools.drain() {
            let s = tool_start.saturating_duration_since(started).as_millis() as u64;
            if elapsed_ms > s {
                self.tool_intervals.push((s, elapsed_ms));
            }
        }
        let tool_ms = merge_intervals_ms(&self.tool_intervals);
        let llm_ms = elapsed_ms.saturating_sub(tool_ms);
        let ttft_ms = self
            .first_token_at
            .map(|t| t.saturating_duration_since(started).as_millis() as u64);

        let (
            input_tokens,
            output_tokens,
            thought_tokens,
            cached_read_tokens,
            cached_write_tokens,
            total_tokens,
        ) = match self.usage.as_ref() {
            Some(u) => (
                Some(u.input_tokens),
                Some(u.output_tokens),
                u.thought_tokens,
                u.cached_read_tokens,
                u.cached_write_tokens,
                Some(u.total_tokens),
            ),
            None => (None, None, None, None, None, None),
        };

        let generated = output_tokens.unwrap_or(0) + thought_tokens.unwrap_or(0);
        let tokens_per_second = if generated > 0 && llm_ms > 0 {
            let rate = generated as f64 / (llm_ms as f64 / 1000.0);
            (rate.is_finite() && rate > 0.0 && rate <= MAX_PLAUSIBLE_TPS)
                .then_some((rate * 10.0).round() / 10.0)
        } else {
            None
        };

        Some(AgentTurnTelemetry {
            input_tokens,
            output_tokens,
            thought_tokens,
            cached_read_tokens,
            cached_write_tokens,
            total_tokens,
            cost: self.cost.clone(),
            elapsed_ms: Some(elapsed_ms),
            ttft_ms,
            tool_ms: Some(tool_ms),
            llm_ms: Some(llm_ms),
            tokens_per_second,
            model_id: self.model_id.clone(),
        })
    }
}

fn merge_intervals_ms(intervals: &[(u64, u64)]) -> u64 {
    if intervals.is_empty() {
        return 0;
    }
    let mut sorted = intervals.to_vec();
    sorted.sort_unstable_by_key(|(start, _)| *start);
    let mut total = 0u64;
    let mut cur_start = sorted[0].0;
    let mut cur_end = sorted[0].1;
    for &(start, end) in &sorted[1..] {
        if start <= cur_end {
            cur_end = cur_end.max(end);
        } else {
            total += cur_end.saturating_sub(cur_start);
            cur_start = start;
            cur_end = end;
        }
    }
    total + cur_end.saturating_sub(cur_start)
}

fn format_receipt_only_turn_footer(receipt_id: &str) -> String {
    format!("{TURN_TAG_OPEN}{TURN_RECEIPT_KEY}{receipt_id}{TURN_TAG_CLOSE}")
}

fn quote_embedded_in_block(block: &str, quote: &str) -> bool {
    if block.trim().is_empty() {
        return false;
    }
    let snippet: String = quote.chars().take(400).collect();
    if snippet.is_empty() {
        return false;
    }
    if block.contains(&snippet) {
        return true;
    }
    let markdown_quoted = snippet
        .lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    !markdown_quoted.is_empty() && block.contains(&markdown_quoted)
}

fn build_agentero_prompt_meta(
    is_agentero_native: bool,
    turn: Option<&HostedTurn>,
    active_context: Option<&serde_json::Value>,
) -> Option<serde_json::Value> {
    if !is_agentero_native || (turn.is_none() && active_context.is_none()) {
        return None;
    }
    let mut agentero_meta = serde_json::Map::new();
    if let Some(turn) = turn {
        agentero_meta.insert("turnToken".into(), serde_json::json!(turn.token));
        agentero_meta.insert(
            "vault".into(),
            serde_json::json!(turn.vault().display().to_string()),
        );
    }
    if let Some(active_ctx) = active_context {
        agentero_meta.insert("activeContext".into(), active_ctx.clone());
    }
    Some(serde_json::json!({
        "agentero": agentero_meta,
    }))
}

/// Build a compact JSON payload of the desktop's active viewport anchors
/// (`surface`, open paper/file paths, page, section, line range, truncated quote)
/// passed via `PromptRequest._meta.agentero.activeContext` for KV-cache-safe
/// `<system-reminder>` injection in Agentero Harness.
///
/// Omits `quote` when `embedded_block` already includes the selection text so we
/// preserve Tier-0 path rules and viewport co-presence without paying double input tokens.
fn summarize_active_context(
    req: Option<&agentero_core::features::context::ContextRequest>,
    embedded_block: Option<&str>,
) -> Option<serde_json::Value> {
    let req = req.filter(|r| !r.anchors.is_empty())?;
    let anchors: Vec<serde_json::Value> = req
        .anchors
        .iter()
        .take(6)
        .map(|a| {
            let mut obj = serde_json::Map::new();
            if let Ok(kind) = serde_json::to_value(a.kind) {
                obj.insert("kind".into(), kind);
            }
            if let Some(p) = &a.paper_path {
                obj.insert("paperPath".into(), serde_json::json!(p));
            }
            if let Some(f) = &a.file_path {
                obj.insert("filePath".into(), serde_json::json!(f));
            }
            if let Some(pg) = a.page {
                obj.insert("page".into(), serde_json::json!(pg));
            }
            if let Some(s) = &a.section {
                obj.insert("section".into(), serde_json::json!(s));
            }
            if let Some(lf) = a.line_from {
                obj.insert("lineFrom".into(), serde_json::json!(lf));
            }
            if let Some(lt) = a.line_to {
                obj.insert("lineTo".into(), serde_json::json!(lt));
            }
            if let Some(q) = a.quote.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !embedded_block.is_some_and(|block| quote_embedded_in_block(block, q)) {
                    let snippet: String = q.chars().take(400).collect();
                    obj.insert("quote".into(), serde_json::json!(snippet));
                }
            }
            serde_json::Value::Object(obj)
        })
        .collect();
    if anchors.is_empty() {
        return None;
    }
    let surface = serde_json::to_value(req.surface).ok();
    Some(serde_json::json!({
        "surface": surface,
        "anchors": anchors,
    }))
}

impl RunOnceContext {
    fn new(params: &RunOnceParams, cwd: std::path::PathBuf) -> Self {
        // Merge token-storm chunks into ~25 emits/s (Windows webview jank source).
        // Payload shape is unchanged: same event, longer `chunk`, lower rate.
        let coalescer = StreamCoalescer::new(STREAM_COALESCE_WINDOW, {
            let app = params.app.clone();
            let session_id = params.session_id.clone();
            move |chunk, kind| {
                app.emit(crate::host::AgentWindowEvent::Stream(AgentStreamEvent {
                    session_id: session_id.clone(),
                    chunk,
                    kind,
                }));
            }
        });
        let command_scope = command_scope_key(&params.desc.id, &cwd, params.remote.as_ref());
        Self {
            app: params.app.clone(),
            session_id: params.session_id.clone(),
            message_id: params.message_id.clone(),
            agent_id: params.desc.id.clone(),
            is_agentero_native: params.desc.template == AgentTemplate::Agentero,
            policy: agent_policy(&params.desc.template),
            content_buf: Arc::new(Mutex::new(String::new())),
            thought_buf: Arc::new(Mutex::new(String::new())),
            coalescer,
            live_stream: Arc::new(AtomicBool::new(params.resume_session_id.is_none())),
            prompt_sent: Arc::new(AtomicBool::new(false)),
            stop_reason: Arc::new(Mutex::new(None)),
            tools: Arc::new(Mutex::new(ToolUpdateState::default())),
            terminals: acp_terminals(Some(cwd)),
            context_fingerprint: None,
            prefetched_sources: Vec::new(),
            context_vault: None,
            active_context: None,
            turn: None,
            workflow: params
                .workflow
                .clone()
                .filter(|workflow| !workflow.trim().is_empty())
                .unwrap_or_else(|| "free".to_string()),
            vault_path: params.vault_path.clone(),
            target: params.target.clone(),
            telemetry: Arc::new(Mutex::new(TurnTelemetryTracker::default())),
            turn_changes: Arc::new(Mutex::new(TurnChangeTracker::new(
                if params.remote.is_none() {
                    params.vault_path.as_deref().map(PathBuf::from)
                } else {
                    None
                },
            ))),
            run_controller: params.run_controller.clone(),
            warm_pool: params.warm_pool.clone(),
            command_scope,
        }
    }

    fn bind_context(&mut self, prep: &RunTurnPrep) {
        self.context_fingerprint = prep.context_fingerprint.clone();
        self.prefetched_sources = prep.prefetched_sources.clone();
        self.turn = prep.turn.as_ref().map(|lease| lease.0.clone());
        self.context_vault = prep.context_vault.clone();
        self.active_context = prep.active_context.clone();
        if prep.resume_session_id.is_none() {
            self.live_stream.store(true, Ordering::SeqCst);
        }
    }

    /// Pooled-path constructor: share the terminal manager (and cwd default)
    /// of the warm connection the run is about to reuse, so terminal requests
    /// from the agent route to the manager this run's UI can observe.
    pub(crate) fn with_terminals(
        params: &RunOnceParams,
        cwd: std::path::PathBuf,
        terminals: Arc<tokio::sync::Mutex<AcpTerminalManager>>,
    ) -> Self {
        let mut ctx = Self::new(params, cwd);
        ctx.terminals = terminals;
        ctx
    }

    /// Relay one `SessionNotification`: buffer + coalesce stream chunks, and
    /// forward rich updates (tool/plan/usage/config/commands) to the webview.
    pub(crate) fn relay_session_notification(&self, notification: &SessionNotification) {
        if let SessionUpdate::AvailableCommandsUpdate(upd) = &notification.update {
            if let Some(pool) = self.warm_pool.as_ref() {
                pool.record_available_commands(
                    self.command_scope.clone(),
                    normalized_available_command_names(upd),
                );
                pool.record_available_command_specs(
                    self.command_scope.clone(),
                    crate::acp::updates::agent_commands_from_acp(upd),
                );
            }
        }
        if !self.live_stream.load(Ordering::SeqCst) {
            // Still allow usage / command / config during load settle.
            match &notification.update {
                SessionUpdate::AvailableCommandsUpdate(_)
                | SessionUpdate::ConfigOptionUpdate(_)
                | SessionUpdate::UsageUpdate(_)
                | SessionUpdate::Notice(_)
                | SessionUpdate::SessionInfoUpdate(_) => {
                    let acp_signals = extract_acp_tool_file_signals(&notification.update);
                    if !acp_signals.is_empty() {
                        if let Ok(mut tracker) = self.turn_changes.lock() {
                            tracker.note_acp_signals(acp_signals);
                        }
                    }
                    emit_rich_session_update(
                        &self.app,
                        &self.session_id,
                        &self.agent_id,
                        notification,
                        Some(&self.tools),
                    );
                }
                _ => {}
            }
            return;
        }
        if let Some((chunk, kind)) = stream_from_update(&notification.update) {
            let content_empty = self
                .content_buf
                .lock()
                .is_ok_and(|buffer| buffer.is_empty());
            let drop_banner = self.policy.drop_startup_banner
                && matches!(kind, AgentStreamKind::Message)
                && is_pi_startup_banner(&chunk)
                && content_empty;
            let drop_codex_warning = should_drop_codex_instruction_warning(
                self.policy.drop_instruction_warning,
                kind,
                &chunk,
                content_empty,
            );
            if drop_codex_warning {
                log::info!(
                    target: "agentero::agent",
                    "codex instruction warning kept out of the transcript: {chunk}"
                );
                self.app.emit(crate::host::AgentWindowEvent::Status(
                    AgentStatusEvent::codex_instruction_budget(self.session_id.as_str()),
                ));
            }
            if !drop_banner && !drop_codex_warning {
                if let Ok(mut tracker) = self.telemetry.lock() {
                    tracker.note_first_token();
                }
                match kind {
                    AgentStreamKind::Message => {
                        if let Ok(mut buf) = self.content_buf.lock() {
                            buf.push_str(&chunk);
                        }
                    }
                    AgentStreamKind::Thought => {
                        if let Ok(mut buf) = self.thought_buf.lock() {
                            buf.push_str(&chunk);
                        }
                    }
                }
                self.coalescer.push(&chunk, kind);
            }
        } else {
            // Non-chunk update (tool/plan/…): flush buffered text first
            // so the transcript order stays text → tool/plan.
            self.coalescer.flush();
        }
        if let Ok(mut tracker) = self.telemetry.lock() {
            match &notification.update {
                SessionUpdate::ToolCall(tc) => {
                    let id = tc.tool_call_id.to_string();
                    match tc.status {
                        agent_client_protocol::v1::schema::ToolCallStatus::Completed
                        | agent_client_protocol::v1::schema::ToolCallStatus::Failed => {
                            tracker.note_tool_end(&id);
                        }
                        _ => tracker.note_tool_start(&id),
                    }
                }
                SessionUpdate::ToolCallUpdate(upd) => {
                    let id = upd.tool_call_id.to_string();
                    if let Some(status) = upd.fields.status {
                        match status {
                            agent_client_protocol::v1::schema::ToolCallStatus::Completed
                            | agent_client_protocol::v1::schema::ToolCallStatus::Failed => {
                                tracker.note_tool_end(&id);
                            }
                            _ => tracker.note_tool_start(&id),
                        }
                    }
                }
                SessionUpdate::UsageUpdate(u) => {
                    if let Some(cost) = agent_cost_from_acp(u.cost.as_ref()) {
                        tracker.cost = Some(cost);
                    }
                }
                SessionUpdate::ConfigOptionUpdate(upd) => {
                    if let Some(ev) = models_from_config_options(
                        &self.session_id,
                        &self.agent_id,
                        &upd.config_options,
                    ) {
                        if !ev.current_id.is_empty() {
                            tracker.model_id = Some(ev.current_id);
                        }
                    }
                }
                _ => {}
            }
        }
        let acp_signals = extract_acp_tool_file_signals(&notification.update);
        if !acp_signals.is_empty() {
            if let Ok(mut tracker) = self.turn_changes.lock() {
                tracker.note_acp_signals(acp_signals);
            }
        }
        emit_rich_session_update(
            &self.app,
            &self.session_id,
            &self.agent_id,
            notification,
            Some(&self.tools),
        );
    }

    /// Grok Build's vendor model-catalog push (`_x.ai/models/update`): forward
    /// the refreshed list so a live picker stops showing the stale snapshot
    /// `session/new` returned.
    pub(crate) fn relay_grok_models_update(
        &self,
        params: &crate::acp::grok_models::GrokModelsUpdateParams,
    ) {
        if let Some(event) =
            crate::acp::updates::models_from_grok_update(&self.session_id, &self.agent_id, params)
        {
            self.app.emit(crate::host::AgentWindowEvent::Models(event));
        }
    }

    /// Flush buffered stream text, then emit `agent:completed` (ordered after text).
    fn emit_completed(&self, mut payload: AgentResultPayload) -> AgentResultPayload {
        self.coalescer.flush();
        let changed_files = self
            .turn_changes
            .lock()
            .ok()
            .map(|mut tracker| tracker.finish())
            .unwrap_or_default();
        payload.changed_files = changed_files;
        if let Some(turn) = &self.turn {
            (payload.sources, payload.artifacts) =
                turn.receipt(&payload.content, &payload.changed_files);
        } else if !payload.changed_files.is_empty() {
            if let (Some(vault), Some(provider_session)) = (
                self.vault_path.as_deref(),
                payload.provider_session_id.as_deref(),
            ) {
                if let Ok(file) = super::receipts::ReceiptFile::new(
                    Path::new(vault),
                    &self.agent_id,
                    provider_session,
                    &self.message_id,
                ) {
                    if let Err(error) = file.write(
                        &payload.content,
                        &payload.sources,
                        &payload.artifacts,
                        &payload.changed_files,
                    ) {
                        log::warn!(target: "agentero::agent", "save turn change receipt: {error}");
                    }
                }
            }
        }
        if !payload.changed_files.is_empty() {
            if let Some(vault) = self.vault_path.as_deref() {
                let touched: Vec<String> = payload
                    .changed_files
                    .iter()
                    .map(|f| f.path.clone())
                    .collect();
                let pending_count =
                    agentero_core::features::vault::review::list_changes(Path::new(vault))
                        .map(|s| s.pending.len() as u32)
                        .unwrap_or(touched.len() as u32);
                self.app.host().emit_global_event(
                    crate::host::AgentGlobalEvent::VaultReviewChanged {
                        vault_path: vault.to_string(),
                        pending_count,
                        touched,
                    },
                );
            }
        }
        self.app
            .emit(crate::host::AgentWindowEvent::Completed(payload.clone()));
        payload
    }

    /// Build the cancelled payload, flush, and emit `agent:completed`.
    fn cancel_completed(&self, provider_session_id: Option<String>) -> AgentResultPayload {
        let payload = cancelled_payload(
            self.session_id.clone(),
            self.message_id.clone(),
            provider_session_id,
            &self.content_buf,
            &self.thought_buf,
        );
        self.emit_completed(payload)
    }

    /// Build the ACP client (stream + permission/elicitation/ask-user handlers),
    /// connect to the agent process, and run one prompt turn on the connection.
    async fn run(
        &self,
        acp: agent_client_protocol::AcpAgent,
        params: RunOnceParams,
        prep: RunTurnPrep,
    ) -> Result<AgentResultPayload, agent_client_protocol::Error> {
        let RunOnceParams {
            permission_policy,
            permission_gate,
            elicitation_gate,
            ask_user_gate,
            cancellation,
            preferred_model_id,
            force_model,
            preferred_collaboration_mode_id,
            preferred_reasoning_effort,
            prefer_highest_reasoning_effort,
            fast_mode,
            workflow,
            ..
        } = params;
        let turn = RunTurnInput {
            prompts: prep.prompts,
            prompt_images: prep.prompt_images,
            cwd: prep.cwd.clone(),
            resume_session_id: prep.resume_session_id.clone(),
            mcp_servers: prep.mcp_servers.clone(),
            preferences: RunPreferences::for_workflow(
                workflow.as_deref(),
                preferred_model_id,
                force_model,
                preferred_collaboration_mode_id,
                preferred_reasoning_effort,
                prefer_highest_reasoning_effort,
                fast_mode,
            ),
        };

        // Cold path: the turn registry is pre-filled for the whole connection
        // lifetime, so the shared handlers behave exactly like the previous
        // inline closures. Idle hooks are unused (no pool owns this socket).
        let registry = new_registry();
        let _replaced = install_turn(
            &registry,
            ActiveTurn {
                ctx: self.clone(),
                permission_policy,
                permission_gate,
                elicitation_gate,
                ask_user_gate,
                activity: None,
            },
        );
        agentero_turn_builder!(self.terminals.clone(), registry, None)
            .connect_with(acp, {
                let state = self.clone();
                move |connection: ConnectionTo<Agent>| async move {
                    state.run_turn(connection, cancellation, turn).await
                }
            })
            .await
    }

    /// Run one prompt turn on an established connection:
    /// initialize → open/resume session → apply preferences → prompt → finalize.
    async fn run_turn(
        &self,
        connection: ConnectionTo<Agent>,
        mut cancellation: watch::Receiver<bool>,
        turn: RunTurnInput,
    ) -> Result<AgentResultPayload, agent_client_protocol::Error> {
        let RunTurnInput {
            prompts,
            prompt_images,
            cwd,
            resume_session_id,
            mcp_servers,
            preferences,
        } = turn;

        let session = match self
            .connect_session(
                &connection,
                &mut cancellation,
                resume_session_id,
                &cwd,
                mcp_servers,
                prompts.static_system_prompt.as_deref(),
            )
            .await?
        {
            TurnPhase::Ready(session) => session,
            TurnPhase::Cancelled(payload) => return Ok(payload),
        };
        let full_prompt = prompts.select_user_prompt(session.supports_system_prompt);
        self.prompt_phase(
            &connection,
            &mut cancellation,
            session,
            &preferences,
            full_prompt,
            prompt_images,
        )
        .await
        .map_err(|e| e.error)
    }

    /// Prompt phase shared by the cold and pooled paths: apply preferences,
    /// emit `agent:status` (waiting-model), dispatch the prompt, finalize.
    /// Errors carry a pre/post-prompt marker so the pooled path can choose
    /// between a cold handoff and a terminal `agent:failed`.
    #[allow(clippy::too_many_arguments)]
    async fn prompt_phase(
        &self,
        connection: &ConnectionTo<Agent>,
        cancellation: &mut watch::Receiver<bool>,
        session: ConnectedSession,
        preferences: &RunPreferences,
        full_prompt: String,
        prompt_images: Vec<PromptImage>,
    ) -> Result<AgentResultPayload, PromptPhaseError> {
        let Some(config_options) = preferences
            .apply(
                connection,
                &self.session_id,
                &self.agent_id,
                &session.acp_session_id,
                session.config_options,
                self.policy.dsh_account_model_fallback,
                Some(cancellation),
            )
            .await
        else {
            return Ok(self.cancel_completed(Some(session.acp_session_id.to_string())));
        };
        emit_session_config_options(&self.app, &self.session_id, &self.agent_id, &config_options);

        if *cancellation.borrow() {
            let _ = connection
                .send_notification(CancelNotification::new(session.acp_session_id.clone()));
            return Ok(self.cancel_completed(Some(session.acp_session_id.to_string())));
        }

        // After session/load|resume, drop any history-replay chunks that
        // arrived before this turn's prompt so completed.content and the
        // UI stream only reflect the new answer.
        if session.resume_id.is_some() {
            if let Ok(mut buf) = self.content_buf.lock() {
                buf.clear();
            }
            if let Ok(mut buf) = self.thought_buf.lock() {
                buf.clear();
            }
        }
        if let Some(turn) = &self.turn {
            turn.bind_history(
                &self.agent_id,
                &session.acp_session_id.to_string(),
                &self.message_id,
            )
            .map_err(|e| PromptPhaseError::pre_prompt(acp_err(e.to_string())))?;
        }
        self.live_stream.store(true, Ordering::SeqCst);
        self.prompt_sent.store(true, Ordering::SeqCst);

        let mut content_blocks: Vec<ContentBlock> =
            vec![ContentBlock::Text(TextContent::new(full_prompt))];
        for img in &prompt_images {
            if img.data.trim().is_empty() || img.mime_type.trim().is_empty() {
                continue;
            }
            content_blocks.push(ContentBlock::Image(ImageContent::new(
                img.data.clone(),
                img.mime_type.clone(),
            )));
        }

        let session_id = session.acp_session_id.clone();
        if let Ok(mut tracker) = self.telemetry.lock() {
            let active_model =
                models_from_config_options(&self.session_id, &self.agent_id, &config_options)
                    .and_then(|ev| (!ev.current_id.is_empty()).then_some(ev.current_id))
                    .or_else(|| preferences.model_id.clone());
            tracker.start(active_model);
        }
        if let Ok(mut tracker) = self.turn_changes.lock() {
            tracker.begin();
        }
        // Status: the prompt is on the wire; the next signal is model output.
        self.app.emit(crate::host::AgentWindowEvent::Status(
            AgentStatusEvent::waiting_model(self.session_id.as_str()),
        ));
        let (mut steer_guard, mut steer_rx) = if session.supports_steering {
            match self.run_controller.as_ref() {
                Some(controller) => SteerPhaseGuard::bind(controller, &self.session_id, &self.app),
                None => (None, None),
            }
        } else {
            (None, None)
        };
        let mut prompt_req = PromptRequest::new(session_id.clone(), content_blocks.clone());
        if let Some(meta_val) = build_agentero_prompt_meta(
            self.is_agentero_native,
            self.turn.as_deref(),
            self.active_context.as_ref(),
        ) {
            let meta = serde_json::from_value(meta_val).ok();
            prompt_req = prompt_req.meta(meta);
        }
        let prompt_fut = connection.send_request(prompt_req).block_task();
        tokio::pin!(prompt_fut);
        let mut in_flight_steer: Option<Pin<Box<dyn Future<Output = ()> + Send + '_>>> = None;

        let prompt_response = loop {
            tokio::select! {
                response = &mut prompt_fut => {
                    drop(in_flight_steer.take());
                    drop(steer_guard.take());
                    drain_pending_steers(steer_rx.as_mut());
                    break response.map_err(|e| {
                        let wrapped = format!("prompt: {e}");
                        // Send failed before the agent saw the turn. Hand off so a
                        // new process can session/load and deliver the same prompt.
                        if prompt_was_not_delivered(&wrapped) {
                            PromptPhaseError::pre_prompt(acp_err(wrapped))
                        } else {
                            PromptPhaseError::post_prompt(acp_err(wrapped))
                        }
                    });
                }
                () = wait_for_cancellation(cancellation) => {
                    drop(in_flight_steer.take());
                    drop(steer_guard.take());
                    drain_pending_steers(steer_rx.as_mut());
                    let _ = connection
                        .send_notification(CancelNotification::new(session_id.clone()));
                    return Ok(self.cancel_completed(Some(session_id.to_string())));
                }
                () = async {
                    if let Some(fut) = in_flight_steer.as_mut() {
                        fut.await;
                    }
                }, if in_flight_steer.is_some() => {
                    in_flight_steer = None;
                }
                maybe_req = recv_steer_opt(&mut steer_rx), if in_flight_steer.is_none() && steer_rx.is_some() => {
                    match maybe_req {
                        Some(req) => {
                            let sid = session_id.clone();
                            in_flight_steer = Some(Box::pin(async move {
                                let outcome = send_steering_request(connection, &sid, &req.prompt).await;
                                let _ = req.reply.send(outcome);
                            }));
                        }
                        None => {
                            steer_rx = None;
                        }
                    }
                }
            }
        }?;

        if let Ok(mut s) = self.stop_reason.lock() {
            *s = Some(format!("{:?}", prompt_response.stop_reason));
        }
        if let Some(usage) = prompt_response.usage.as_ref() {
            if let Ok(mut tracker) = self.telemetry.lock() {
                tracker.usage = Some(usage.clone());
            }
            super::tokens::record_turn_tokens(
                self.app.host().as_ref(),
                &self.session_id,
                self.vault_path.as_deref(),
                self.target.as_deref(),
                &self.workflow,
                usage.total_tokens,
            );
        }

        Ok(self.finalize(&session_id))
    }

    /// Connect phase: `initialize`, then open a session via `session/resume`,
    /// `session/load`, or `session/new` (capability-aware).
    async fn connect_session(
        &self,
        connection: &ConnectionTo<Agent>,
        cancellation: &mut watch::Receiver<bool>,
        resume_session_id: Option<String>,
        cwd: &Path,
        mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
        static_system_prompt: Option<&str>,
    ) -> Result<TurnPhase<ConnectedSession>, agent_client_protocol::Error> {
        let init = tokio::select! {
            result = timed_acp_initialize(
                connection
                    .send_request(client_initialize_request())
                    .block_task(),
            ) => result?,
            () = wait_for_cancellation(&mut *cancellation) => {
                return Ok(TurnPhase::Cancelled(self.cancel_completed(None)));
            }
        };

        // Capability-aware continue (Grok advertises loadSession but not
        // session/resume — calling resume yields Method not found).
        let session_caps = &init.agent_capabilities.session_capabilities;
        let can_resume = session_caps.resume.is_some();
        let can_load = init.agent_capabilities.load_session;
        let supports_system_prompt = session_caps.system_prompt.is_some();
        let supports_steering =
            sync_steering_capability(self.app.host().as_ref(), &self.agent_id, init.meta.as_ref());

        let resume_id = if let Some(rid) = &resume_session_id {
            if can_resume || can_load {
                resume_session_id
            } else {
                return Err(acp_err(format!(
                    "Agent does not support continuing session {rid} \
                     (no session/resume or session/load capability)"
                )));
            }
        } else {
            None
        };

        let (acp_session_id, config_options) = if let Some(ref rid) = resume_id {
            let session = match self
                .open_resume_on(
                    connection,
                    cancellation,
                    rid,
                    cwd,
                    can_resume,
                    supports_steering,
                    supports_system_prompt,
                    static_system_prompt,
                    mcp_servers.clone(),
                )
                .await?
            {
                TurnPhase::Ready(session) => session,
                TurnPhase::Cancelled(payload) => return Ok(TurnPhase::Cancelled(payload)),
            };
            (session.acp_session_id, session.config_options)
        } else {
            return self
                .open_new_on(
                    connection,
                    cancellation,
                    cwd,
                    supports_steering,
                    supports_system_prompt,
                    static_system_prompt,
                    mcp_servers,
                )
                .await;
        };

        Ok(TurnPhase::Ready(ConnectedSession {
            acp_session_id,
            config_options,
            resume_id,
            supports_steering,
            supports_system_prompt,
        }))
    }

    /// Open a fresh session on an established connection via `session/new`.
    /// Shared by the cold connect phase and the pooled run path when a reused
    /// warm slot already served an earlier conversation.
    #[allow(clippy::too_many_arguments)]
    async fn open_new_on(
        &self,
        connection: &ConnectionTo<Agent>,
        cancellation: &mut watch::Receiver<bool>,
        cwd: &Path,
        supports_steering: bool,
        supports_system_prompt: bool,
        static_system_prompt: Option<&str>,
        mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    ) -> Result<TurnPhase<ConnectedSession>, agent_client_protocol::Error> {
        let request = build_new_session_request(
            cwd.to_path_buf(),
            mcp_servers,
            supports_system_prompt,
            static_system_prompt,
        );
        let new_session = tokio::select! {
            result = timed_acp_new_session(
                connection
                    .send_request(request)
                    .block_task(),
            ) => result?,
            () = wait_for_cancellation(&mut *cancellation) => {
                return Ok(TurnPhase::Cancelled(self.cancel_completed(None)));
            }
        };
        Ok(TurnPhase::Ready(ConnectedSession {
            acp_session_id: new_session.session_id,
            config_options: new_session.config_options.unwrap_or_default(),
            resume_id: None,
            supports_steering,
            supports_system_prompt,
        }))
    }

    /// Continue `rid` on an established connection: `session/resume` when
    /// advertised, else `session/load` (Grok-style agents). Shared by the
    /// cold connect phase and the pooled run path.
    #[allow(clippy::too_many_arguments)]
    async fn open_resume_on(
        &self,
        connection: &ConnectionTo<Agent>,
        cancellation: &mut watch::Receiver<bool>,
        rid: &str,
        cwd: &Path,
        can_resume: bool,
        supports_steering: bool,
        supports_system_prompt: bool,
        static_system_prompt: Option<&str>,
        mcp_servers: Vec<agent_client_protocol::v1::schema::McpServer>,
    ) -> Result<TurnPhase<ConnectedSession>, agent_client_protocol::Error> {
        if can_resume {
            let request = build_resume_session_request(
                rid,
                cwd.to_path_buf(),
                mcp_servers,
                supports_system_prompt,
                static_system_prompt,
            );
            let resp = tokio::select! {
                result = timed_acp_resume_session(
                    connection
                        .send_request(request)
                        .block_task(),
                ) => result?,
                () = wait_for_cancellation(&mut *cancellation) => {
                    return Ok(TurnPhase::Cancelled(self.cancel_completed(Some(rid.to_string()))));
                }
            };
            Ok(TurnPhase::Ready(ConnectedSession {
                acp_session_id: SessionId::new(rid),
                config_options: resp.config_options.unwrap_or_default(),
                resume_id: Some(rid.to_string()),
                supports_steering,
                supports_system_prompt,
            }))
        } else {
            // Called only when can_resume || can_load. Grok and similar:
            // continue across process restarts via session/load (requires
            // mcpServers; schema defaults to []).
            let request = build_load_session_request(
                rid,
                cwd.to_path_buf(),
                mcp_servers,
                supports_system_prompt,
                static_system_prompt,
            );
            let resp = tokio::select! {
                result = timed_acp_load_session(
                    &self.agent_id,
                    rid,
                    connection
                        .send_request(request)
                        .block_task(),
                ) => result?,
                () = wait_for_cancellation(&mut *cancellation) => {
                    return Ok(TurnPhase::Cancelled(self.cancel_completed(Some(rid.to_string()))));
                }
            };
            Ok(TurnPhase::Ready(ConnectedSession {
                acp_session_id: SessionId::new(rid),
                config_options: resp.config_options.unwrap_or_default(),
                resume_id: Some(rid.to_string()),
                supports_steering,
                supports_system_prompt,
            }))
        }
    }

    /// Finalize phase: snapshot the streamed buffers into the result payload and
    /// emit `agent:completed`.
    fn finalize(&self, acp_session_id: &SessionId) -> AgentResultPayload {
        let content = self
            .content_buf
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let reasoning = self
            .thought_buf
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        if let (Some(vault), Some(fingerprint)) = (
            self.context_vault.as_deref(),
            self.context_fingerprint.as_deref(),
        ) {
            if let Err(error) = agentero_core::features::context::remember_session_fingerprint(
                vault,
                &acp_session_id.to_string(),
                fingerprint,
            ) {
                log::warn!(target: "agentero::agent", "remember context fingerprint: {error}");
            }
        }
        let telemetry = self
            .telemetry
            .lock()
            .ok()
            .and_then(|mut tracker| tracker.build())
            .map(Box::new);
        let payload = AgentResultPayload {
            session_id: self.session_id.clone(),
            message_id: self.message_id.clone(),
            content,
            reasoning: if reasoning.is_empty() {
                None
            } else {
                Some(reasoning)
            },
            prompt_only: self.context_fingerprint.is_some()
                && self.turn.as_ref().is_none_or(|turn| turn.grant.is_none()),
            sources: self.prefetched_sources.clone(),
            artifacts: Vec::new(),
            changed_files: Vec::new(),
            stop_reason: self.stop_reason.lock().ok().and_then(|g| g.clone()),
            provider_session_id: Some(acp_session_id.to_string()),
            telemetry,
        };
        self.emit_completed(payload)
    }
}

struct SteerPhaseGuard {
    controller: AgentRunController,
    session_id: String,
    app: AgentEventEmitter,
}

impl SteerPhaseGuard {
    fn bind(
        controller: &AgentRunController,
        session_id: &str,
        app: &AgentEventEmitter,
    ) -> (Option<Self>, Option<mpsc::Receiver<SteerRequest>>) {
        match controller.bind_steering(session_id) {
            Ok(rx) => {
                app.emit(crate::host::AgentWindowEvent::Status(
                    AgentStatusEvent::steering(session_id, true),
                ));
                (
                    Some(Self {
                        controller: controller.clone(),
                        session_id: session_id.to_string(),
                        app: app.clone(),
                    }),
                    Some(rx),
                )
            }
            Err(error) => {
                log::debug!(
                    target: "agentero::agent",
                    "steering bind skipped for session {session_id}: {error}"
                );
                (None, None)
            }
        }
    }
}

impl Drop for SteerPhaseGuard {
    fn drop(&mut self) {
        self.controller.unbind_steering(&self.session_id);
        self.app.emit(crate::host::AgentWindowEvent::Status(
            AgentStatusEvent::steering(&self.session_id, false),
        ));
    }
}

async fn recv_steer_opt(rx: &mut Option<mpsc::Receiver<SteerRequest>>) -> Option<SteerRequest> {
    match rx.as_mut() {
        Some(receiver) => receiver.recv().await,
        None => std::future::pending().await,
    }
}

fn drain_pending_steers(rx: Option<&mut mpsc::Receiver<SteerRequest>>) {
    let Some(receiver) = rx else {
        return;
    };
    while let Ok(req) = receiver.try_recv() {
        let _ = req.reply.send(AgentSteerOutcome::PromptRequired);
    }
}

async fn send_steering_request(
    connection: &ConnectionTo<Agent>,
    session_id: &SessionId,
    prompt: &str,
) -> AgentSteerOutcome {
    let message = match steering_message(session_id, prompt) {
        Ok(msg) => msg,
        Err(error) => {
            log::warn!(
                target: "agentero::agent",
                "acp steering request encode failed: {error}"
            );
            return AgentSteerOutcome::Failed;
        }
    };
    match tokio::time::timeout(ACP_TIMEOUT, connection.send_request(message).block_task()).await {
        Ok(Ok(response)) => steering_outcome(&response),
        Ok(Err(error)) => {
            log::warn!(target: "agentero::agent", "acp steering failed: {error}");
            AgentSteerOutcome::Failed
        }
        Err(_) => {
            log::warn!(target: "agentero::agent", "acp steering timed out");
            AgentSteerOutcome::Failed
        }
    }
}

fn steering_message(
    session_id: &SessionId,
    prompt: &str,
) -> Result<UntypedMessage, agent_client_protocol::Error> {
    UntypedMessage::new(
        "_session/steering",
        serde_json::json!({
            "sessionId": session_id.to_string(),
            "prompt": [{ "type": "text", "text": prompt }],
            "_meta": { "steering": { "idleBehavior": "promptRequired" } },
        }),
    )
}

fn steering_outcome(response: &serde_json::Value) -> AgentSteerOutcome {
    match response.get("outcome").and_then(serde_json::Value::as_str) {
        Some("injected") => AgentSteerOutcome::Injected,
        Some("promptRequired") => AgentSteerOutcome::PromptRequired,
        _ => AgentSteerOutcome::Failed,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PooledSessionAction<'a> {
    ReuseWarm,
    OpenNew,
    Resume(&'a str),
}

fn choose_pooled_session_action<'a>(
    resume_session_id: Option<&'a str>,
    warm_id: &str,
    warm_unused: bool,
) -> PooledSessionAction<'a> {
    match resume_session_id {
        Some(rid) if rid != warm_id => PooledSessionAction::Resume(rid),
        Some(_) => PooledSessionAction::ReuseWarm,
        None if warm_unused => PooledSessionAction::ReuseWarm,
        None => PooledSessionAction::OpenNew,
    }
}

/// Terminal outcome of a pooled run: `Done` finishes the run (result or
/// post-prompt error → `agent:failed` upstream); `Handoff` marks a pre-prompt
/// failure that should fall back to the cold path.
#[allow(clippy::large_enum_variant)]
enum PooledOutcome {
    Done(Result<AgentResultPayload, agent_client_protocol::Error>),
    Handoff,
}

/// Run one turn on a pooled warm connection: install the turn into the slot's
/// registry, resolve the session (slot's own, or resume/load on the same
/// connection), then reuse the shared prompt phase. Every exit path clears
/// the registry — a stale turn would route later notifications to a dead
/// emitter. Ok/cancel release the slot back to the pool (the connection
/// survives to serve the next turn); errors evict it.
async fn run_on_pooled(
    pool: &Arc<AgentWarmPool>,
    mut slot: PooledSlot,
    params: &RunOnceParams,
    prep: &RunTurnPrep,
) -> PooledOutcome {
    let registry = slot.registry.clone();
    let mut cancellation = params.cancellation.clone();
    let mut state =
        RunOnceContext::with_terminals(params, prep.cwd.clone(), slot.terminals.clone());
    state
        .terminals
        .lock()
        .await
        .bind_turn(prep.turn.as_ref().map(|t| crate::acp::terminal::TurnEnv {
            token: t.0.token.clone(),
            scoped: t.0.grant.is_some(),
        }));
    state.bind_context(prep);

    let prev = install_turn(
        &registry,
        ActiveTurn {
            ctx: state.clone(),
            permission_policy: params.permission_policy,
            permission_gate: params.permission_gate.clone(),
            elicitation_gate: params.elicitation_gate.clone(),
            ask_user_gate: params.ask_user_gate.clone(),
            activity: Some(slot.activity.clone()),
        },
    );
    if prev.is_some() {
        log::warn!(
            target: "agentero::agent",
            "agent={} pooled turn registry was not empty; replacing",
            params.desc.id
        );
    }
    slot.bump();

    let warm_id = slot.acp_session_id.clone();
    let warm_id_str = warm_id.to_string();
    let warm_unused = !slot.used.load(Ordering::SeqCst);

    // Resolve the session:
    // - Reuse the pooled session directly only for a fresh unused warm slot
    //   (`None && warm_unused`) or when continuing the exact session already
    //   bound to this slot (`Some(rid) if rid == warm_id_str`).
    // - When `resume_session_id` is `None` and the slot was already used by an
    //   earlier conversation, close the previous session and open a fresh one
    //   via `session/new` so conversations never cross-contaminate.
    // - A different resume id continues via `session/resume|load` on the same
    //   connection.
    let session = match choose_pooled_session_action(
        prep.resume_session_id.as_deref(),
        &warm_id_str,
        warm_unused,
    ) {
        PooledSessionAction::Resume(rid) => {
            if !slot.can_resume && !slot.can_load {
                // Neither continue capability: hand off so the cold path raises
                // the user-facing "agent does not support continuing" error.
                // The connection itself is healthy — release, don't evict.
                clear_turn(&registry);
                pool.release(slot);
                return PooledOutcome::Handoff;
            }
            match state
                .open_resume_on(
                    &slot.connection,
                    &mut cancellation,
                    rid,
                    &prep.cwd,
                    slot.can_resume,
                    slot.supports_steering,
                    slot.supports_system_prompt,
                    prep.prompts.static_system_prompt.as_deref(),
                    prep.mcp_servers.clone(),
                )
                .await
            {
                Ok(TurnPhase::Ready(session)) => {
                    // The warm session never received this turn. Drop it before
                    // the slot adopts the resumed id, so teardown cannot delete
                    // the conversation the user is continuing.
                    if warm_unused {
                        discard_unprompted_session(
                            &slot.connection,
                            &warm_id,
                            slot.supports_delete,
                            pool,
                        )
                        .await;
                    } else {
                        // Release the previous session before adopting the new
                        // id so this warm process stops holding its exclusive
                        // writer lock (e.g. Codex's `thread_active_writer`).
                        close_acp_session_best_effort(
                            &slot.connection,
                            &params.desc.id,
                            &warm_id,
                            slot.supports_close,
                        )
                        .await;
                    }
                    slot.mark_used();
                    slot.acp_session_id = session.acp_session_id.clone();
                    slot.config_options = session.config_options.clone();
                    session
                }
                Ok(TurnPhase::Cancelled(payload)) => {
                    // Resume never finished. Keep the unused warm session.
                    clear_turn(&registry);
                    pool.release(slot);
                    return PooledOutcome::Done(Ok(payload));
                }
                Err(error) => {
                    // Pre-prompt failure on a warm socket: the connection is
                    // suspect — evict and let the cold path retry cleanly.
                    log::debug!(
                        target: "agentero::agent",
                        "agent={} pooled session/load failed: {error}",
                        params.desc.id
                    );
                    clear_turn(&registry);
                    pool.evict(&slot);
                    return PooledOutcome::Handoff;
                }
            }
        }
        PooledSessionAction::OpenNew => {
            close_acp_session_best_effort(
                &slot.connection,
                &params.desc.id,
                &warm_id,
                slot.supports_close,
            )
            .await;
            match state
                .open_new_on(
                    &slot.connection,
                    &mut cancellation,
                    &prep.cwd,
                    slot.supports_steering,
                    slot.supports_system_prompt,
                    prep.prompts.static_system_prompt.as_deref(),
                    prep.mcp_servers.clone(),
                )
                .await
            {
                Ok(TurnPhase::Ready(session)) => {
                    slot.acp_session_id = session.acp_session_id.clone();
                    slot.config_options = session.config_options.clone();
                    slot.mark_used();
                    session
                }
                Ok(TurnPhase::Cancelled(payload)) => {
                    clear_turn(&registry);
                    pool.release(slot);
                    return PooledOutcome::Done(Ok(payload));
                }
                Err(error) => {
                    log::debug!(
                        target: "agentero::agent",
                        "agent={} pooled session/new failed: {error}",
                        params.desc.id
                    );
                    clear_turn(&registry);
                    pool.evict(&slot);
                    return PooledOutcome::Handoff;
                }
            }
        }
        PooledSessionAction::ReuseWarm => ConnectedSession {
            acp_session_id: slot.acp_session_id.clone(),
            config_options: slot.config_options.clone(),
            resume_id: None,
            supports_steering: slot.supports_steering,
            supports_system_prompt: slot.supports_system_prompt,
        },
    };
    let used_session_id = session.acp_session_id.clone();

    let preferences = RunPreferences::for_workflow(
        params.workflow.as_deref(),
        params.preferred_model_id.clone(),
        params.force_model,
        params.preferred_collaboration_mode_id.clone(),
        params.preferred_reasoning_effort.clone(),
        params.prefer_highest_reasoning_effort,
        params.fast_mode,
    );
    let full_prompt = prep
        .prompts
        .select_user_prompt(session.supports_system_prompt);
    let result = state
        .prompt_phase(
            &slot.connection,
            &mut cancellation,
            session,
            &preferences,
            full_prompt,
            prep.prompt_images.clone(),
        )
        .await;

    clear_turn(&registry);
    let prompted = state.prompt_sent.load(Ordering::SeqCst);
    match result {
        Ok(payload) => {
            // The client may resume this id even when send was cancelled
            // first. Keep the session, but only show it once a prompt was sent.
            slot.mark_used();
            if prompted {
                pool.forget_unprompted(&used_session_id.to_string());
            }
            slot.acp_session_id = used_session_id;
            pool.release(slot);
            PooledOutcome::Done(Ok(payload))
        }
        Err(e) => {
            if !e.pre_prompt {
                slot.mark_used();
                pool.forget_unprompted(&used_session_id.to_string());
                slot.acp_session_id = used_session_id;
            }
            pool.evict(&slot);
            if e.pre_prompt {
                PooledOutcome::Handoff
            } else {
                // Flush any buffered stream text before the failure lands.
                state.coalescer.flush();
                PooledOutcome::Done(Err(e.error))
            }
        }
    }
}

/// One-shot prompt: spawn → initialize → session → prompt → stream events → completed/failed.
/// A healthy pooled warm connection short-circuits the spawn chain.
pub async fn run_once(mut params: RunOnceParams) -> Result<AgentResultPayload, AppError> {
    // Phase 1 — prompt: skill instructions + template envelope + cwd.
    let prep = prepare_run_turn(&params).await?;

    // Phase 1.5 — pooled warm connection: skip spawn → initialize →
    // session/new entirely when a healthy slot matches this run.
    if reuse_warm_pool(
        prep.skip_warm_pool,
        params.resume_session_id.as_deref(),
        prep.resume_session_id.as_deref(),
    ) {
        if let Some(pool) = params.warm_pool.clone() {
            // Pi only reads its project-trust decision while starting up; a
            // slot created under another decision must not serve this turn.
            let variant = if params.remote.is_none() {
                crate::pi_trust::pool_variant(&params.desc, &prep.cwd)
            } else {
                None
            };
            let prompt_hash =
                system_prompt_fingerprint(prep.prompts.static_system_prompt.as_deref());
            let key = pool_key(
                &params.desc.id,
                prep.cwd.clone(),
                params.remote.as_ref(),
                variant,
                prompt_hash,
            );
            if let Some(slot) = pool.take(&key).await {
                match run_on_pooled(&pool, slot, &params, &prep).await {
                    PooledOutcome::Done(result) => {
                        return match result {
                            Ok(payload) => Ok(payload),
                            Err(e) => {
                                let msg = e.to_string();
                                emit_run_failed(&params.app, &params.session_id, &msg);
                                Err(AppError::domain("acp", format!("acp: {msg}")))
                            }
                        };
                    }
                    PooledOutcome::Handoff => {
                        log::warn!(
                            target: "agentero::agent",
                            "agent={} pooled connection failed pre-prompt; retrying cold",
                            params.desc.id
                        );
                    }
                }
            }
        }
    }

    // Cold path: if this turn will resume an existing session on a freshly
    // spawned process (e.g. `skip_warm_pool` for a CLI-scoped context turn, or
    // a warm pool miss), close and retire any idle warm slot still holding the
    // same session so exclusive writer locks (such as Codex's
    // `thread_active_writer`) do not block the cold `session/resume`.
    if let (Some(pool), Some(rid)) = (params.warm_pool.as_ref(), prep.resume_session_id.as_deref())
    {
        pool.release_idle_session(&params.desc.id, rid).await;
    }

    if let Some(turn) = &prep.turn {
        params.desc.env.insert(
            agentero_core::features::context::TURN_ENV.into(),
            turn.0.token.clone(),
        );
        if turn.0.grant.is_some() {
            params.desc.env.insert(
                agentero_core::features::context::CLI_GRANT_ENV.into(),
                turn.0.token.clone(),
            );
        }
        // The CLI resolves its vault-mailbox path from this, so a hosted call
        // doesn't depend on the agent shell's cwd or on reaching the
        // config-dir endpoint (a file sandbox denies both, see #1234).
        params.desc.env.insert(
            agentero_core::features::context::VAULT_ENV.into(),
            turn.0.vault().display().to_string(),
        );
        // Prepend the bundled CLI directory to PATH so hosted shell calls can
        // invoke `agentero-cli` directly without repeating the full app path.
        if let Some(cli_dir) = &prep.turn_cli_dir {
            let mut entries = vec![cli_dir.clone()];
            if let Some(existing) = params.desc.env.get("PATH") {
                for entry in std::env::split_paths(existing) {
                    if !entry.as_os_str().is_empty() && !entries.iter().any(|p| p == &entry) {
                        entries.push(entry);
                    }
                }
            }
            if let Ok(joined) = std::env::join_paths(&entries) {
                params
                    .desc
                    .env
                    .insert("PATH".into(), joined.to_string_lossy().into_owned());
            }
        }
    }

    // Phase 2 — spawn the ACP agent process (local, or SSH wrapper for remote).
    let acp = match to_acp_agent(&params.desc, Some(&prep.cwd), params.remote.as_deref()) {
        Ok(agent) => agent,
        Err(error) => {
            emit_run_failed(&params.app, &params.session_id, &error);
            return Err(error);
        }
    };

    // Phase 3 — connect, stream one turn, and finalize.
    let warm_pool = params.warm_pool.clone();
    let mut state = RunOnceContext::new(&params, prep.cwd.clone());
    state
        .terminals
        .lock()
        .await
        .bind_turn(prep.turn.as_ref().map(|t| crate::acp::terminal::TurnEnv {
            token: t.0.token.clone(),
            scoped: t.0.grant.is_some(),
        }));
    state.bind_context(&prep);
    let run_result = state.run(acp, params, prep).await;

    match run_result {
        Ok(payload) => {
            // A cold resume can deliver the first prompt on a session that
            // warm created and then lost. Show it once that prompt landed.
            if payload.stop_reason.as_deref() != Some("cancelled") {
                if let Some(id) = payload.provider_session_id.as_deref() {
                    if let Some(pool) = warm_pool.as_ref() {
                        pool.forget_unprompted(id);
                    }
                }
            }
            Ok(payload)
        }
        Err(e) => {
            let msg = e.to_string();
            state.coalescer.flush();
            emit_run_failed(&state.app, &state.session_id, &msg);
            Err(AppError::domain("acp", format!("acp: {msg}")))
        }
    }
}

pub(crate) fn reuse_warm_pool(
    skip_warm_pool: bool,
    requested_resume: Option<&str>,
    granted_resume: Option<&str>,
) -> bool {
    if skip_warm_pool {
        return false;
    }
    !(requested_resume.is_some() && granted_resume.is_none())
}

pub fn new_ids() -> (String, String) {
    (Uuid::new_v4().to_string(), Uuid::new_v4().to_string())
}

#[cfg(test)]
mod cancelled_payload_tests {
    use crate::acp::client::cancelled_payload;
    use std::sync::{Arc, Mutex};

    #[test]
    fn refused_resume_does_not_reuse_the_warm_socket() {
        assert!(!super::reuse_warm_pool(false, Some("old"), None));
        assert!(!super::reuse_warm_pool(true, None, None));
        assert!(super::reuse_warm_pool(false, Some("same"), Some("same")));
        assert!(super::reuse_warm_pool(false, None, None));
    }

    #[test]
    fn undelivered_prompt_is_retryable() {
        assert!(super::prompt_was_not_delivered(
            "prompt: Internal error: \"failed to send outgoing request session/prompt: connection is no longer running\""
        ));
        assert!(!super::prompt_was_not_delivered(
            "prompt: model rejected the request"
        ));
    }

    #[test]
    fn preserves_provider_session_id_after_cancel() {
        let content = Arc::new(Mutex::new("partial answer".to_string()));
        let thought = Arc::new(Mutex::new(String::new()));
        let payload = cancelled_payload(
            "runtime-session".to_string(),
            "message".to_string(),
            Some("provider-session".to_string()),
            &content,
            &thought,
        );

        assert_eq!(payload.stop_reason.as_deref(), Some("cancelled"));
        assert_eq!(
            payload.provider_session_id.as_deref(),
            Some("provider-session")
        );
        assert_eq!(payload.content, "partial answer");
    }

    #[test]
    fn maps_steering_outcomes_without_starting_an_unexpected_turn() {
        use crate::models::AgentSteerOutcome;

        assert_eq!(
            super::steering_outcome(&serde_json::json!({ "outcome": "injected" })),
            AgentSteerOutcome::Injected
        );
        assert_eq!(
            super::steering_outcome(&serde_json::json!({ "outcome": "promptRequired" })),
            AgentSteerOutcome::PromptRequired
        );
        for outcome in ["startedNewTurn", "failed", "unknown"] {
            assert_eq!(
                super::steering_outcome(&serde_json::json!({ "outcome": outcome })),
                AgentSteerOutcome::Failed
            );
        }
    }

    #[test]
    fn steering_request_opts_into_host_owned_idle_fallback() {
        let message = super::steering_message(
            &agent_client_protocol::v1::schema::SessionId::new("session-1"),
            "Adjust the plan",
        )
        .expect("steering message");
        assert_eq!(message.method(), "_session/steering");
        assert_eq!(message.params()["sessionId"], "session-1");
        assert_eq!(
            message.params()["_meta"]["steering"]["idleBehavior"],
            "promptRequired"
        );
        assert_eq!(message.params()["prompt"][0]["text"], "Adjust the plan");
    }

    #[test]
    fn capability_routing_selects_slim_or_fallback_and_attaches_append_system_prompt() {
        use agent_client_protocol::v1::schema::{ContentBlock, SystemPromptMode};
        use std::path::PathBuf;

        let prompts = super::TurnPrompts {
            static_system_prompt: Some("Static vault instructions".to_string()),
            slim_user_prompt: "Summarize this paper".to_string(),
            fallback_user_prompt:
                "Static vault instructions\n\nUser request:\nSummarize this paper".to_string(),
        };

        // Agent supports systemPrompt -> slim user prompt + Append SystemPrompt on lifecycle RPCs.
        assert_eq!(prompts.select_user_prompt(true), "Summarize this paper");
        let new_req = super::build_new_session_request(
            PathBuf::from("/vault"),
            Vec::new(),
            true,
            prompts.static_system_prompt.as_deref(),
        );
        let resume_req = super::build_resume_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            Vec::new(),
            true,
            prompts.static_system_prompt.as_deref(),
        );
        let load_req = super::build_load_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            Vec::new(),
            true,
            prompts.static_system_prompt.as_deref(),
        );
        for sp in [
            new_req.system_prompt,
            resume_req.system_prompt,
            load_req.system_prompt,
        ] {
            let sp = sp.expect("system_prompt should be attached");
            assert_eq!(sp.mode, SystemPromptMode::Append);
            assert_eq!(
                sp.content,
                vec![ContentBlock::from("Static vault instructions")]
            );
            assert!(sp.meta.is_none());
        }

        // Agent does NOT support systemPrompt -> fallback user envelope + system_prompt: None.
        assert_eq!(
            prompts.select_user_prompt(false),
            prompts.fallback_user_prompt
        );
        assert!(super::build_new_session_request(
            PathBuf::from("/vault"),
            Vec::new(),
            false,
            prompts.static_system_prompt.as_deref(),
        )
        .system_prompt
        .is_none());
        assert!(super::build_resume_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            Vec::new(),
            false,
            prompts.static_system_prompt.as_deref(),
        )
        .system_prompt
        .is_none());
        assert!(super::build_load_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            Vec::new(),
            false,
            prompts.static_system_prompt.as_deref(),
        )
        .system_prompt
        .is_none());

        // Closed workflow (static_system_prompt = None) stays untouched even when supported.
        let translate = super::TurnPrompts {
            static_system_prompt: None,
            slim_user_prompt: "Translate this".to_string(),
            fallback_user_prompt: "Translate this".to_string(),
        };
        assert_eq!(translate.select_user_prompt(true), "Translate this");
        assert!(super::build_new_session_request(
            PathBuf::from("/vault"),
            Vec::new(),
            true,
            translate.static_system_prompt.as_deref(),
        )
        .system_prompt
        .is_none());
    }

    #[test]
    fn pooled_session_action_opens_new_session_after_slot_was_used() {
        use super::{choose_pooled_session_action, PooledSessionAction};

        assert_eq!(
            choose_pooled_session_action(None, "warm-1", true),
            PooledSessionAction::ReuseWarm
        );
        assert_eq!(
            choose_pooled_session_action(None, "warm-1", false),
            PooledSessionAction::OpenNew
        );
        assert_eq!(
            choose_pooled_session_action(Some("warm-1"), "warm-1", false),
            PooledSessionAction::ReuseWarm
        );
        assert_eq!(
            choose_pooled_session_action(Some("warm-1"), "warm-1", true),
            PooledSessionAction::ReuseWarm
        );
        assert_eq!(
            choose_pooled_session_action(Some("other-2"), "warm-1", false),
            PooledSessionAction::Resume("other-2")
        );
        assert_eq!(
            choose_pooled_session_action(Some("other-2"), "warm-1", true),
            PooledSessionAction::Resume("other-2")
        );
    }

    #[test]
    fn agentero_prompt_meta_is_gated_to_native_agent_only() {
        let active = serde_json::json!({ "surface": "pdf", "anchors": [] });
        assert!(super::build_agentero_prompt_meta(false, None, Some(&active)).is_none());
        assert!(super::build_agentero_prompt_meta(true, None, None).is_none());
        let native = super::build_agentero_prompt_meta(true, None, Some(&active))
            .expect("native harness should receive _meta.agentero");
        assert_eq!(native["agentero"]["activeContext"], active);
    }

    #[test]
    fn receipt_only_turn_footer_omits_token_and_preserves_receipt_extraction() {
        use crate::prompt::envelope::{extract_turn_receipt_id, strip_prompt_envelope_for_display};
        use uuid::Uuid;

        let msg_id = Uuid::new_v4();
        let footer = super::format_receipt_only_turn_footer(&msg_id.to_string());
        assert_eq!(
            footer,
            format!("<agentero_turn>receipt={msg_id}</agentero_turn>")
        );
        assert!(!footer.contains("AGENTERO_TURN"));
        assert!(!footer.contains("AGENTERO_GRANT"));
        assert_eq!(extract_turn_receipt_id(&footer), Some(msg_id));
        assert_eq!(
            strip_prompt_envelope_for_display(&format!("Explain section 2\n\n{footer}")),
            "Explain section 2"
        );
    }

    #[test]
    fn summarize_active_context_omits_quote_already_embedded_in_prompt_block() {
        use agentero_core::features::context::{
            ContextAnchor, ContextAnchorKind, ContextMode, ContextRequest, ContextSurface,
        };

        let quote = "First selected line\nSecond selected line";
        let req = ContextRequest {
            surface: ContextSurface::QuickChat,
            mode: ContextMode::ReadOnly,
            question: "Explain".into(),
            anchors: vec![ContextAnchor {
                kind: ContextAnchorKind::Selection,
                paper_path: Some("papers/p1".into()),
                file_path: Some("papers/p1/p1.pdf".into()),
                page: Some(3),
                section: Some("Methods".into()),
                line_from: Some(10),
                line_to: Some(14),
                quote: Some(quote.into()),
                ..Default::default()
            }],
        };

        // Without an embedded prompt block, the quote snippet is kept.
        let unembedded = super::summarize_active_context(Some(&req), Some(""))
            .expect("active context without block");
        assert_eq!(unembedded["anchors"][0]["quote"], quote);
        assert_eq!(unembedded["anchors"][0]["paperPath"], "papers/p1");
        assert_eq!(unembedded["anchors"][0]["filePath"], "papers/p1/p1.pdf");
        assert_eq!(unembedded["anchors"][0]["page"], 3);
        assert_eq!(unembedded["anchors"][0]["section"], "Methods");
        assert_eq!(unembedded["anchors"][0]["lineFrom"], 10);
        assert_eq!(unembedded["anchors"][0]["lineTo"], 14);

        // When `prepared.block` embeds the quote as markdown blockquote lines, omit `quote`
        // while keeping all location metadata intact.
        let embedded_block = "Quoted text:\n> First selected line\n> Second selected line\n";
        let deduped = super::summarize_active_context(Some(&req), Some(embedded_block))
            .expect("active context with embedded block");
        assert!(deduped["anchors"][0].get("quote").is_none());
        assert_eq!(deduped["surface"], "quick_chat");
        assert_eq!(deduped["anchors"][0]["paperPath"], "papers/p1");
        assert_eq!(deduped["anchors"][0]["filePath"], "papers/p1/p1.pdf");
        assert_eq!(deduped["anchors"][0]["page"], 3);
        assert_eq!(deduped["anchors"][0]["section"], "Methods");
        assert_eq!(deduped["anchors"][0]["lineFrom"], 10);
        assert_eq!(deduped["anchors"][0]["lineTo"], 14);
    }
}
