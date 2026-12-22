//! ACP v1 agent-side adapter.
//!
//! Exposes the engine as a standard ACP agent so every ACP client can drive
//! it: the Agentero desktop (through the bundled `agentero-cli agent --acp`
//! sidecar), remote hosts, the cloud runner and editors such as Zed.
//!
//! Supported: `initialize`, `session/new`, `session/load` (history replay),
//! `session/prompt` (streaming text / thoughts / tool calls / plans / usage),
//! `session/cancel`, `session/request_permission` (outbound),
//! `session/set_mode` (approval modes) and `session/set_config_option`
//! (model picker).

mod map;

use crate::agent::{
    generate_session_title, Agent, AgentConfig, AgentEvent, ApprovalMode, EventSink,
    PermissionBroker, PermissionDecision, PermissionRequest, SteeringQueue, TurnStop,
};
use crate::config::{AgentSettings, ModelConfig};
use crate::error::AgentError;
use crate::llm::{ContentPart, Message, ModelClient};
use crate::mcp::{connect_tools, McpServerSpec};
use crate::session::{Session, SessionStore};
use crate::tools::{research::research_tools, ToolContext, ToolRegistry};
use agent_client_protocol::v1::schema::{
    AgentCapabilities, AvailableCommand, AvailableCommandInput, AvailableCommandsUpdate,
    CancelNotification, CloseSessionRequest, CloseSessionResponse, ContentBlock, CurrentModeUpdate,
    DeleteSessionRequest, DeleteSessionResponse, ForkSessionRequest, ForkSessionResponse,
    Implementation, InitializeRequest, InitializeResponse, ListSessionsRequest,
    ListSessionsResponse, LoadSessionRequest, LoadSessionResponse, McpCapabilities, McpServer,
    NewSessionRequest, NewSessionResponse, PermissionOption, PermissionOptionKind,
    PromptCapabilities, PromptRequest, PromptResponse, RequestPermissionOutcome,
    RequestPermissionRequest, SessionCapabilities, SessionCloseCapabilities, SessionConfigOption,
    SessionConfigOptionCategory, SessionConfigOptionValue, SessionConfigSelectOption,
    SessionDeleteCapabilities, SessionForkCapabilities, SessionInfo, SessionInfoUpdate,
    SessionListCapabilities, SessionMode, SessionModeState, SessionNotification,
    SessionSystemPromptCapabilities, SessionUpdate, SetSessionConfigOptionRequest,
    SetSessionConfigOptionResponse, SetSessionModeRequest, SetSessionModeResponse, StopReason,
    SystemPrompt, ToolCallUpdate, ToolCallUpdateFields, UnstructuredCommandInput,
    Usage as AcpUsage,
};
use agent_client_protocol::{Client, ConnectTo, Error as AcpError, ErrorCode, UntypedMessage};
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

type Cx = agent_client_protocol::v1::ConnectionTo<Client>;

/// Builds a model client for a resolved configuration. Injectable for tests.
pub type ModelFactory =
    Arc<dyn Fn(&ModelConfig) -> crate::Result<Arc<dyn ModelClient>> + Send + Sync>;

const MODEL_CONFIG_ID: &str = "model";

#[derive(Clone)]
pub struct AcpServerOptions {
    pub default_mode: ApprovalMode,
    pub host_instructions: Option<String>,
    /// Override where sessions are stored (default: per Vault / user data dir).
    pub session_dir: Option<PathBuf>,
    pub settings: AgentSettings,
    pub model_factory: ModelFactory,
    /// Whether to fetch the provider's model list for the picker.
    pub discover_models: bool,
    /// Whether to asynchronously summarize the first turn into a concise title.
    pub generate_titles: bool,
    /// Whether to asynchronously consolidate durable memories after substantive turns.
    pub auto_memory: bool,
}

impl Default for AcpServerOptions {
    fn default() -> Self {
        let host_instructions = std::env::var("AGENTERO_HOST_INSTRUCTIONS")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            default_mode: ApprovalMode::Default,
            host_instructions,
            session_dir: None,
            settings: AgentSettings::load(),
            model_factory: Arc::new(|config: &ModelConfig| config.client()),
            discover_models: true,
            generate_titles: true,
            auto_memory: true,
        }
    }
}

struct Live {
    agent: Agent,
    session: Session,
    model_config: ModelConfig,
}

struct Slot {
    live: tokio::sync::Mutex<Live>,
    cancel: Mutex<Option<CancellationToken>>,
    steering: Arc<Mutex<SteeringQueue>>,
}

struct Server {
    options: AcpServerOptions,
    sessions: Mutex<HashMap<String, Arc<Slot>>>,
    /// Model ids offered by the provider (filled lazily).
    models: Mutex<Vec<String>>,
    /// Session id → store directory, for `session/delete` (which carries no cwd).
    known_stores: Mutex<HashMap<String, PathBuf>>,
}

fn acp_err(e: impl std::fmt::Display) -> AcpError {
    AcpError::new(ErrorCode::INTERNAL_ERROR, e.to_string())
}

/// Treat a directory as an Agentero Vault when it (or `AGENTERO_VAULT`) says so.
pub fn detect_vault(cwd: &Path) -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("AGENTERO_VAULT").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(v));
    }
    let mut dir = Some(cwd);
    while let Some(d) = dir {
        if d.join(".agentero").is_dir() {
            return Some(d.to_path_buf());
        }
        dir = d.parent();
    }
    None
}

struct BuildAgentParams<'a> {
    cwd: &'a Path,
    vault: Option<&'a Path>,
    extra_roots: &'a [PathBuf],
    mcp_servers: &'a [McpServer],
    mode: ApprovalMode,
    model_config: &'a ModelConfig,
    session_system_prompt: Option<&'a SystemPrompt>,
}

impl Server {
    fn store_for(&self, vault: Option<&Path>) -> SessionStore {
        match &self.options.session_dir {
            Some(dir) => SessionStore::new(dir.clone()),
            None => SessionStore::default_for(vault),
        }
    }

    fn remember_store(&self, id: &str, store: &SessionStore) {
        if let Ok(mut known) = self.known_stores.lock() {
            known.insert(id.to_string(), store.dir().to_path_buf());
        }
    }

    /// Sessions whose cwd is `cwd` or below it, newest first.
    fn list_sessions(&self, cwd: Option<&Path>) -> Vec<SessionInfo> {
        let vault = cwd.and_then(detect_vault);
        let store = self.store_for(vault.as_deref());
        store
            .list()
            .into_iter()
            .filter(|s| cwd.is_none_or(|c| s.cwd == c || s.cwd.starts_with(c)))
            .map(|s| {
                self.remember_store(&s.id, &store);
                SessionInfo::new(s.id, s.cwd)
                    .title(s.title)
                    .updated_at(s.updated_at)
            })
            .collect()
    }

    fn close_session(&self, id: &str) {
        if let Some(slot) = self.sessions.lock().ok().and_then(|mut s| s.remove(id)) {
            if let Some(token) = slot.cancel.lock().ok().and_then(|c| c.clone()) {
                token.cancel();
            }
        }
    }

    fn delete_session(&self, id: &str) -> crate::Result<()> {
        self.close_session(id);
        let dir = self
            .known_stores
            .lock()
            .ok()
            .and_then(|k| k.get(id).cloned());
        let store = match dir {
            Some(dir) => SessionStore::new(dir),
            None => self.store_for(None),
        };
        store.delete(id)
    }

    fn resolve_model(&self, model: Option<&str>) -> crate::Result<ModelConfig> {
        let mut config = ModelConfig::resolve(&self.options.settings, model)?;
        if config.model.trim().is_empty() {
            if let Some(first) = self.models.lock().ok().and_then(|m| m.first().cloned()) {
                config = ModelConfig::resolve(&self.options.settings, Some(&first))?;
            }
        }
        Ok(config)
    }

    async fn build_agent(&self, params: BuildAgentParams<'_>) -> crate::Result<Agent> {
        let BuildAgentParams {
            cwd,
            vault,
            extra_roots,
            mcp_servers,
            mode,
            model_config,
            session_system_prompt,
        } = params;
        let model = match (self.options.model_factory)(model_config) {
            Ok(m) => m,
            Err(AgentError::Config(_)) => {
                (self.options.model_factory)(&model_config.clone().placeholder())?
            }
            Err(other) => return Err(other),
        };
        let mut tools = ToolRegistry::with_builtins();
        if vault.is_some() {
            for t in research_tools() {
                tools.register(t);
            }
        }
        if crate::tools::desktop::desktop_available() {
            for t in crate::tools::desktop::desktop_tools() {
                tools.register(t);
            }
        }
        let specs = acp_mcp_specs(mcp_servers, &self.options.settings);
        if !specs.is_empty() {
            for t in connect_tools(&specs, cwd).await {
                tools.register(t);
            }
        }
        let mut ctx = ToolContext::new(cwd.to_path_buf(), vault.map(Path::to_path_buf));
        ctx.session_dir = Some(self.store_for(vault).dir().to_path_buf());
        for dir in extra_roots {
            if !ctx.roots.contains(dir) {
                ctx.roots.push(dir.clone());
            }
        }
        let host_instructions = merge_host_instructions(
            self.options.host_instructions.as_deref(),
            session_system_prompt,
        );
        let mut agent = Agent::new(
            model,
            tools,
            ctx,
            mode,
            AgentConfig {
                host_instructions,
                ..AgentConfig::default()
            },
        );
        self.attach_helper_models(&mut agent, model_config);
        Ok(agent)
    }

    fn attach_helper_models(&self, agent: &mut Agent, primary: &ModelConfig) {
        let fast = primary
            .resolve_fast(&self.options.settings)
            .and_then(|cfg| (self.options.model_factory)(&cfg).ok());
        agent.set_fast_model(fast);
        let vision = primary
            .resolve_vision(&self.options.settings)
            .and_then(|cfg| (self.options.model_factory)(&cfg).ok());
        agent.set_vision_model(vision);
    }

    fn modes(&self, current: ApprovalMode) -> SessionModeState {
        SessionModeState::new(
            current.id(),
            ApprovalMode::ALL
                .iter()
                .map(|m| SessionMode::new(m.id(), m.name()).description(m.description()))
                .collect(),
        )
    }

    fn config_options(&self, current_model: &str) -> Vec<SessionConfigOption> {
        let mut models = self.models.lock().map(|m| m.clone()).unwrap_or_default();
        if !current_model.is_empty() && !models.iter().any(|m| m == current_model) {
            models.insert(0, current_model.to_string());
        }
        if models.is_empty() {
            return Vec::new();
        }
        let options: Vec<SessionConfigSelectOption> = models
            .iter()
            .map(|m| SessionConfigSelectOption::new(m.clone(), m.clone()))
            .collect();
        drop(models);
        vec![SessionConfigOption::select(
            MODEL_CONFIG_ID,
            "Model",
            current_model.to_string(),
            options,
        )
        .category(SessionConfigOptionCategory::Model)]
    }

    fn slot(&self, id: &str) -> Result<Arc<Slot>, AcpError> {
        self.sessions
            .lock()
            .ok()
            .and_then(|s| s.get(id).cloned())
            .ok_or_else(|| {
                AcpError::new(ErrorCode::INVALID_PARAMS, format!("unknown session `{id}`"))
            })
    }

    async fn discover_models(&self) {
        if !self.options.discover_models {
            return;
        }
        let Ok(config) = ModelConfig::resolve(&self.options.settings, None) else {
            return;
        };
        if config.api_key.is_none() && !crate::config::is_local_base_url(&config.base_url) {
            return;
        }
        match tokio::time::timeout(std::time::Duration::from_secs(8), config.list_models()).await {
            Ok(Ok(list)) if !list.is_empty() => {
                if let Ok(mut m) = self.models.lock() {
                    *m = list;
                }
            }
            Ok(Err(e)) => log::info!(target: "agentero::agent", "model list unavailable: {e}"),
            _ => {}
        }
    }
}

/// Serve ACP over this process's stdin/stdout until the client disconnects.
pub async fn serve_stdio(options: AcpServerOptions) -> agent_client_protocol::Result<()> {
    use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
    let transport = agent_client_protocol::ByteStreams::new(
        tokio::io::stdout().compat_write(),
        tokio::io::stdin().compat(),
    );
    serve(transport, options).await
}

/// Serve ACP over any transport (stdio, in-memory channel, socket).
pub async fn serve(
    transport: impl ConnectTo<agent_client_protocol::Agent> + 'static,
    options: AcpServerOptions,
) -> agent_client_protocol::Result<()> {
    let server = Arc::new(Server {
        options,
        sessions: Mutex::new(HashMap::new()),
        models: Mutex::new(Vec::new()),
        known_stores: Mutex::new(HashMap::new()),
    });
    let (s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, s12) = (
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
        server.clone(),
    );
    agent_client_protocol::Agent
        .v1()
        .name(crate::AGENT_NAME)
        .on_receive_request(
            async move |req: InitializeRequest, responder, cx: Cx| {
                let server = s1.clone();
                // Model discovery runs off the dispatch loop.
                cx.spawn(async move {
                    server.discover_models().await;
                    Ok(())
                })?;
                responder.respond(
                    InitializeResponse::new(req.protocol_version)
                        .agent_capabilities(
                            AgentCapabilities::new()
                                .load_session(true)
                                .mcp_capabilities(McpCapabilities::new().http(true))
                                .prompt_capabilities(
                                    PromptCapabilities::new().image(true).embedded_context(true),
                                )
                                .session_capabilities(
                                    SessionCapabilities::new()
                                        .list(SessionListCapabilities::new())
                                        .delete(SessionDeleteCapabilities::new())
                                        .fork(SessionForkCapabilities::new())
                                        .close(SessionCloseCapabilities::new())
                                        .system_prompt(SessionSystemPromptCapabilities::new()),
                                ),
                        )
                        .agent_info(
                            Implementation::new(crate::AGENT_NAME, crate::AGENT_VERSION)
                                .title("Agentero"),
                        )
                        .meta(
                            serde_json::from_value(
                                serde_json::json!({"steering": {"supported": true}}),
                            )
                            .ok(),
                        ),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: NewSessionRequest, responder, cx: Cx| {
                let server = s2.clone();
                let cx2 = cx.clone();
                cx.spawn(async move {
                    let result = async {
                        let cwd = req.cwd.clone();
                        let vault = detect_vault(&cwd);
                        let mode = server.options.default_mode;
                        let model_config = server.resolve_model(None)?;
                        let agent = server
                            .build_agent(BuildAgentParams {
                                cwd: &cwd,
                                vault: vault.as_deref(),
                                extra_roots: &req.additional_directories,
                                mcp_servers: &req.mcp_servers,
                                mode,
                                model_config: &model_config,
                                session_system_prompt: req.system_prompt.as_ref(),
                            })
                            .await?;
                        let store = server.store_for(vault.as_deref());
                        let session = store.create(&cwd, vault.as_deref())?;
                        let id = session.id.clone();
                        server.remember_store(&id, &store);
                        let commands = acp_available_commands(&cwd, vault.as_deref());
                        let response = NewSessionResponse::new(id.clone())
                            .modes(server.modes(mode))
                            .config_options(server.config_options(&model_config.model));
                        let steering = agent.steering();
                        server
                            .sessions
                            .lock()
                            .map_err(|_| AgentError::other("poisoned"))?
                            .insert(
                                id.clone(),
                                Arc::new(Slot {
                                    live: tokio::sync::Mutex::new(Live {
                                        agent,
                                        session,
                                        model_config,
                                    }),
                                    cancel: Mutex::new(None),
                                    steering,
                                }),
                            );
                        crate::Result::Ok((id, response, commands))
                    }
                    .await;
                    match result {
                        Ok((id, r, commands)) => {
                            let res = responder.respond(r);
                            let _ = cx2.send_notification(SessionNotification::new(
                                id,
                                SessionUpdate::AvailableCommandsUpdate(commands),
                            ));
                            res
                        }
                        Err(e) => responder.respond_with_error(acp_err(e)),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: LoadSessionRequest, responder, cx: Cx| {
                let server = s3.clone();
                let cx2 = cx.clone();
                cx.spawn(async move {
                    let id = req.session_id.0.to_string();
                    let cwd = req.cwd.clone();
                    let result = async {
                        let vault = detect_vault(&cwd);
                        let store = server.store_for(vault.as_deref());
                        let session = store.open(&id)?;
                        server.remember_store(&id, &store);
                        let (mode, model) = session.settings();
                        let mode = mode
                            .as_deref()
                            .and_then(ApprovalMode::parse)
                            .unwrap_or(server.options.default_mode);
                        let model_config = server.resolve_model(model.as_deref())?;
                        let agent = server
                            .build_agent(BuildAgentParams {
                                cwd: &session.cwd.clone(),
                                vault: session.vault.clone().as_deref(),
                                extra_roots: &req.additional_directories,
                                mcp_servers: &req.mcp_servers,
                                mode,
                                model_config: &model_config,
                                session_system_prompt: req.system_prompt.as_ref(),
                            })
                            .await?;
                        let response = LoadSessionResponse::new()
                            .modes(server.modes(mode))
                            .config_options(server.config_options(&model_config.model));
                        let replay = store.open(&id)?;
                        let steering = agent.steering();
                        server
                            .sessions
                            .lock()
                            .map_err(|_| AgentError::other("poisoned"))?
                            .insert(
                                id.clone(),
                                Arc::new(Slot {
                                    live: tokio::sync::Mutex::new(Live {
                                        agent,
                                        session,
                                        model_config,
                                    }),
                                    cancel: Mutex::new(None),
                                    steering,
                                }),
                            );
                        crate::Result::Ok((response, replay))
                    }
                    .await;
                    match result {
                        Ok((response, replay)) => {
                            for update in map::replay(&replay) {
                                let _ = cx2.send_notification(SessionNotification::new(
                                    id.clone(),
                                    update,
                                ));
                            }
                            if let Some(title) = replay.title() {
                                let _ = cx2.send_notification(SessionNotification::new(
                                    id.clone(),
                                    SessionUpdate::SessionInfoUpdate(
                                        SessionInfoUpdate::new().title(title.to_string()),
                                    ),
                                ));
                            }
                            let commands =
                                acp_available_commands(&replay.cwd, replay.vault.as_deref());
                            let _ = cx2.send_notification(SessionNotification::new(
                                id.clone(),
                                SessionUpdate::AvailableCommandsUpdate(commands),
                            ));
                            responder.respond(response)
                        }
                        Err(e) => responder.respond_with_error(acp_err(e)),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: PromptRequest, responder, cx: Cx| {
                let server = s4.clone();
                let id = req.session_id.0.to_string();
                let slot = match server.slot(&id) {
                    Ok(s) => s,
                    Err(e) => return responder.respond_with_error(e),
                };
                let prompt = map::prompt_parts(&req.prompt);
                let turn_token = req
                    .meta
                    .as_ref()
                    .and_then(|m| m.get("agentero"))
                    .and_then(|a| a.get("turnToken"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
                let active_viewport: Option<crate::prompt::ActiveViewportContext> = req
                    .meta
                    .as_ref()
                    .and_then(|m| m.get("agentero"))
                    .and_then(|a| a.get("activeContext"))
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let cx2 = cx.clone();
                cx.spawn(async move {
                    let Ok(mut live) = slot.live.try_lock() else {
                        return responder.respond_with_error(AcpError::new(
                            ErrorCode::INVALID_REQUEST,
                            "a prompt is already running in this session",
                        ));
                    };
                    let cancel = CancellationToken::new();
                    if let Ok(mut c) = slot.cancel.lock() {
                        *c = Some(cancel.clone());
                    }
                    struct CancelClearGuard(Arc<Slot>);
                    impl Drop for CancelClearGuard {
                        fn drop(&mut self) {
                            if let Ok(mut c) = self.0.cancel.lock() {
                                *c = None;
                            }
                        }
                    }
                    let _cancel_guard = CancelClearGuard(slot.clone());

                    let had_title = live.session.title().is_some();
                    let user_prompt_text: Option<String> = prompt.iter().find_map(|p| match p {
                        ContentPart::Text { text } if !text.trim().is_empty() => Some(text.clone()),
                        _ => None,
                    });
                    let first_user_text: Option<String> =
                        (!had_title).then(|| user_prompt_text.clone()).flatten();
                    let sink = AcpSink {
                        cx: cx2.clone(),
                        session_id: id.clone(),
                    };
                    let broker = AcpBroker {
                        cx: cx2.clone(),
                        session_id: id.clone(),
                    };
                    let Live { agent, session, .. } = &mut *live;
                    struct TurnContextGuard {
                        ctx: crate::tools::ToolContext,
                        prev_token: Option<String>,
                        prev_viewport: Option<crate::prompt::ActiveViewportContext>,
                    }
                    impl Drop for TurnContextGuard {
                        fn drop(&mut self) {
                            self.ctx.set_turn_token(self.prev_token.take());
                            self.ctx.set_active_viewport(self.prev_viewport.take());
                        }
                    }
                    let _turn_ctx_guard = TurnContextGuard {
                        ctx: agent.tool_context().clone(),
                        prev_token: agent.tool_context().current_turn_token(),
                        prev_viewport: agent.tool_context().current_active_viewport(),
                    };
                    if turn_token.is_some() {
                        agent.tool_context().set_turn_token(turn_token);
                    }
                    agent.tool_context().set_active_viewport(active_viewport);
                    let result = agent
                        .run_turn(session, prompt, &sink, &broker, cancel)
                        .await;
                    drop(_turn_ctx_guard);
                    if !had_title {
                        if let Some(title) = live.session.title() {
                            let _ = cx2.send_notification(SessionNotification::new(
                                id.clone(),
                                SessionUpdate::SessionInfoUpdate(
                                    SessionInfoUpdate::new().title(title.to_string()),
                                ),
                            ));
                        }
                    }
                    let last_reply_text =
                        live.session
                            .transcript()
                            .into_iter()
                            .rev()
                            .find_map(|m| match m {
                                Message::Assistant { text, .. } if !text.trim().is_empty() => {
                                    Some(text)
                                }
                                _ => None,
                            });
                    let title_job = if !had_title
                        && server.options.generate_titles
                        && matches!(&result, Ok(o) if o.stop == TurnStop::EndTurn)
                    {
                        match (first_user_text, last_reply_text.clone()) {
                            (Some(u), Some(a)) => {
                                Some((live.agent.fast_model(), u, a, slot.clone()))
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let turn_already_wrote_memory = live
                        .session
                        .transcript()
                        .into_iter()
                        .rev()
                        .take_while(|m| !matches!(m, Message::User { .. }))
                        .any(|m| match m {
                            Message::ToolResult { name, .. } => name == "memory_write",
                            Message::Assistant { tool_calls, .. } => {
                                tool_calls.iter().any(|c| c.name == "memory_write")
                            }
                            Message::User { .. } => false,
                        });
                    let memory_job = if server.options.auto_memory
                        && !turn_already_wrote_memory
                        && matches!(&result, Ok(o) if o.stop == TurnStop::EndTurn)
                    {
                        match (user_prompt_text, last_reply_text) {
                            (Some(u), Some(a)) if !u.trim_start().starts_with('/') => {
                                let observed =
                                    crate::agent::citations::KnownCitations::from_session(
                                        &live.session,
                                    )
                                    .observed_set();
                                let mem_dir = crate::memory::project_memory_dir(
                                    &live.session.cwd,
                                    live.session.vault.as_deref(),
                                );
                                Some((live.agent.fast_model(), mem_dir, u, a, observed))
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    drop(live);
                    drop(_cancel_guard);
                    let respond_res = match result {
                        Ok(outcome) => {
                            let u = outcome.usage;
                            let total_tokens = u.input_tokens
                                + u.output_tokens
                                + u.cache_read_tokens
                                + u.cache_write_tokens;
                            let mut acp_usage =
                                AcpUsage::new(total_tokens, u.input_tokens, u.output_tokens);
                            if u.cache_read_tokens > 0 {
                                acp_usage = acp_usage.cached_read_tokens(u.cache_read_tokens);
                            }
                            if u.cache_write_tokens > 0 {
                                acp_usage = acp_usage.cached_write_tokens(u.cache_write_tokens);
                            }
                            responder.respond(
                                PromptResponse::new(match outcome.stop {
                                    TurnStop::EndTurn => StopReason::EndTurn,
                                    TurnStop::Cancelled => StopReason::Cancelled,
                                    TurnStop::MaxSteps => StopReason::MaxTurnRequests,
                                    TurnStop::MaxTokens => StopReason::MaxTokens,
                                    TurnStop::Refusal => StopReason::Refusal,
                                })
                                .usage(acp_usage),
                            )
                        }
                        Err(e) => responder.respond_with_error(match &e {
                            AgentError::Provider {
                                status: 401 | 403, ..
                            }
                            | AgentError::Config(_) => AcpError::auth_required()
                                .data(serde_json::json!({ "message": e.to_string() })),
                            AgentError::Provider { status: 402, .. } => AcpError::new(
                                ErrorCode::INTERNAL_ERROR,
                                format!("quota exceeded: {e}"),
                            ),
                            _ => acp_err(&e),
                        }),
                    };
                    if let Some((title_model, u_text, a_text, title_slot)) = title_job {
                        let cx_title = cx2.clone();
                        let sid = id.clone();
                        let _ = cx2.spawn(async move {
                            let cancel = CancellationToken::new();
                            if let Some(title) = generate_session_title(
                                title_model.as_ref(),
                                &u_text,
                                &a_text,
                                &cancel,
                            )
                            .await
                            {
                                let mut live = title_slot.live.lock().await;
                                if live.session.set_title(title.clone()).is_ok() {
                                    let _ = cx_title.send_notification(SessionNotification::new(
                                        sid,
                                        SessionUpdate::SessionInfoUpdate(
                                            SessionInfoUpdate::new().title(title),
                                        ),
                                    ));
                                }
                            }
                            Ok(())
                        });
                    }
                    if let Some((mem_model, mem_dir, u_text, a_text, observed)) = memory_job {
                        let _ = cx2.spawn(async move {
                            let cancel = CancellationToken::new();
                            let _ = crate::memory::consolidate_turn_memory(
                                mem_model.as_ref(),
                                &crate::memory::user_profile_path(),
                                &mem_dir,
                                &u_text,
                                &a_text,
                                &observed,
                                &cancel,
                            )
                            .await;
                            Ok(())
                        });
                    }
                    respond_res
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |n: CancelNotification, _cx: Cx| {
                if let Ok(slot) = s5.slot(&n.session_id.0) {
                    if let Some(token) = slot.cancel.lock().ok().and_then(|c| c.clone()) {
                        token.cancel();
                    }
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |req: SetSessionModeRequest, responder, cx: Cx| {
                let server = s6.clone();
                let id = req.session_id.0.to_string();
                let Some(mode) = ApprovalMode::parse(&req.mode_id.0) else {
                    return responder.respond_with_error(AcpError::new(
                        ErrorCode::INVALID_PARAMS,
                        format!("unknown mode `{}`", req.mode_id.0),
                    ));
                };
                let slot = match server.slot(&id) {
                    Ok(s) => s,
                    Err(e) => return responder.respond_with_error(e),
                };
                // A running turn holds the lock; apply asynchronously.
                cx.spawn({
                    let cx = cx.clone();
                    async move {
                        let mut live = slot.live.lock().await;
                        live.agent.set_mode(mode);
                        let _ = live.session.set_settings(Some(mode.id().to_string()), None);
                        let _ = cx.send_notification(SessionNotification::new(
                            id,
                            SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new(mode.id())),
                        ));
                        responder.respond(SetSessionModeResponse::new())
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: SetSessionConfigOptionRequest, responder, cx: Cx| {
                let server = s7.clone();
                let id = req.session_id.0.to_string();
                if req.config_id.0.as_ref() != MODEL_CONFIG_ID {
                    return responder.respond_with_error(AcpError::new(
                        ErrorCode::INVALID_PARAMS,
                        format!("unknown option `{}`", req.config_id.0),
                    ));
                }
                let SessionConfigOptionValue::ValueId { value } = &req.value else {
                    return responder.respond_with_error(AcpError::invalid_params());
                };
                let model_id = value.0.to_string();
                let slot = match server.slot(&id) {
                    Ok(s) => s,
                    Err(e) => return responder.respond_with_error(e),
                };
                cx.spawn(async move {
                    let result = async {
                        let config = server.resolve_model(Some(&model_id))?;
                        let client = (server.options.model_factory)(&config)?;
                        let mut live = slot.live.lock().await;
                        live.agent.set_model(client);
                        server.attach_helper_models(&mut live.agent, &config);
                        live.model_config = config;
                        live.session.set_settings(None, Some(model_id.clone()))?;
                        crate::Result::Ok(server.config_options(&model_id))
                    }
                    .await;
                    match result {
                        Ok(options) => {
                            responder.respond(SetSessionConfigOptionResponse::new(options))
                        }
                        Err(e) => responder.respond_with_error(acp_err(e)),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: ListSessionsRequest, responder, _cx: Cx| {
                responder.respond(ListSessionsResponse::new(
                    s8.list_sessions(req.cwd.as_deref()),
                ))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: DeleteSessionRequest, responder, _cx: Cx| match s9
                .delete_session(&req.session_id.0)
            {
                Ok(()) => responder.respond(DeleteSessionResponse::new()),
                Err(e) => responder.respond_with_error(acp_err(e)),
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: ForkSessionRequest, responder, cx: Cx| {
                let server = s11.clone();
                let cx2 = cx.clone();
                cx.spawn(async move {
                    let result = async {
                        let source_id = req.session_id.0.to_string();
                        let cwd = req.cwd.clone();
                        let vault = detect_vault(&cwd);
                        let store_dir = server
                            .known_stores
                            .lock()
                            .ok()
                            .and_then(|k| k.get(&source_id).cloned());
                        let store = match store_dir {
                            Some(dir) => SessionStore::new(dir),
                            None => server.store_for(vault.as_deref()),
                        };
                        let cursor = req.cursor_id.as_ref().map(|c| c.0.as_ref());
                        let forked = store.fork(&source_id, cursor, Some(&cwd))?;
                        let new_id = forked.id.clone();
                        server.remember_store(&new_id, &store);
                        let (saved_mode, saved_model) = forked.settings();
                        let mode = saved_mode
                            .as_deref()
                            .and_then(ApprovalMode::parse)
                            .unwrap_or(server.options.default_mode);
                        let model_config = server.resolve_model(saved_model.as_deref())?;
                        let commands = acp_available_commands(&forked.cwd, forked.vault.as_deref());
                        let agent = server
                            .build_agent(BuildAgentParams {
                                cwd: &forked.cwd.clone(),
                                vault: forked.vault.clone().as_deref(),
                                extra_roots: &req.additional_directories,
                                mcp_servers: &req.mcp_servers,
                                mode,
                                model_config: &model_config,
                                session_system_prompt: req.system_prompt.as_ref(),
                            })
                            .await?;
                        let response = ForkSessionResponse::new(new_id.clone())
                            .modes(server.modes(mode))
                            .config_options(server.config_options(&model_config.model));
                        let steering = agent.steering();
                        server
                            .sessions
                            .lock()
                            .map_err(|_| AgentError::other("poisoned"))?
                            .insert(
                                new_id.clone(),
                                Arc::new(Slot {
                                    live: tokio::sync::Mutex::new(Live {
                                        agent,
                                        session: forked,
                                        model_config,
                                    }),
                                    cancel: Mutex::new(None),
                                    steering,
                                }),
                            );
                        crate::Result::Ok((new_id, response, commands))
                    }
                    .await;
                    match result {
                        Ok((new_id, r, commands)) => {
                            let res = responder.respond(r);
                            let _ = cx2.send_notification(SessionNotification::new(
                                new_id,
                                SessionUpdate::AvailableCommandsUpdate(commands),
                            ));
                            res
                        }
                        Err(e) => responder.respond_with_error(acp_err(e)),
                    }
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: CloseSessionRequest, responder, _cx: Cx| {
                s12.close_session(&req.session_id.0);
                responder.respond(CloseSessionResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: UntypedMessage,
                        responder: agent_client_protocol::v1::Responder<serde_json::Value>,
                        _cx: Cx| {
                if req.method != "_session/steering" {
                    return responder.respond_with_error(AcpError::method_not_found());
                }
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct SteeringParams {
                    session_id: String,
                    prompt: Vec<ContentBlock>,
                }
                let parsed: SteeringParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(e) => {
                        return responder.respond_with_error(AcpError::new(
                            ErrorCode::INVALID_PARAMS,
                            e.to_string(),
                        ));
                    }
                };
                let slot = match s10.slot(&parsed.session_id) {
                    Ok(s) => s,
                    Err(e) => return responder.respond_with_error(e),
                };
                let parts = map::prompt_parts(&parsed.prompt);
                let injected = slot
                    .steering
                    .lock()
                    .map(|mut q| q.try_inject(parts))
                    .unwrap_or(false);
                let outcome = if injected {
                    "injected"
                } else {
                    "promptRequired"
                };
                responder.respond(serde_json::json!({ "outcome": outcome }))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_to(transport)
        .await
}

impl ModelConfig {
    /// A copy that builds without credentials (requests fail with a clear
    /// message), so sessions can open before the user signs in.
    fn placeholder(mut self) -> Self {
        if self.model.trim().is_empty() {
            self.model = "unconfigured".into();
        }
        if self.api_key.is_none() {
            self.api_key = Some(String::new());
        }
        self
    }
}

struct AcpSink {
    cx: Cx,
    session_id: String,
}

impl EventSink for AcpSink {
    fn emit(&self, event: AgentEvent) {
        for update in map::event_updates(event) {
            let _ = self
                .cx
                .send_notification(SessionNotification::new(self.session_id.clone(), update));
        }
    }
}

struct AcpBroker {
    cx: Cx,
    session_id: String,
}

const ALLOW_ONCE: &str = "allow-once";
const ALLOW_ALWAYS: &str = "allow-always";
const REJECT_ONCE: &str = "reject-once";

#[async_trait]
impl PermissionBroker for AcpBroker {
    async fn request(&self, request: PermissionRequest) -> PermissionDecision {
        let fields = ToolCallUpdateFields::new()
            .title(request.title.clone())
            .kind(map::tool_kind(request.kind))
            .status(agent_client_protocol::v1::schema::ToolCallStatus::Pending)
            .raw_input(request.args.clone());
        let options = vec![
            PermissionOption::new(ALLOW_ONCE, "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new(
                ALLOW_ALWAYS,
                format!("Always allow `{}`", request.tool),
                PermissionOptionKind::AllowAlways,
            ),
            PermissionOption::new(REJECT_ONCE, "Reject", PermissionOptionKind::RejectOnce),
        ];
        let req = RequestPermissionRequest::new(
            self.session_id.clone(),
            ToolCallUpdate::new(request.call_id.clone(), fields),
            options,
        );
        match self.cx.send_request(req).block_task().await {
            Ok(response) => match response.outcome {
                RequestPermissionOutcome::Selected(sel) => match sel.option_id.0.as_ref() {
                    ALLOW_ONCE => PermissionDecision::AllowOnce,
                    ALLOW_ALWAYS => PermissionDecision::AllowAlways,
                    _ => PermissionDecision::RejectOnce,
                },
                RequestPermissionOutcome::Cancelled => PermissionDecision::Cancelled,
                _ => PermissionDecision::RejectOnce,
            },
            Err(e) => {
                log::warn!(target: "agentero::agent", "permission request failed: {e}");
                PermissionDecision::RejectOnce
            }
        }
    }
}

/// Re-export for hosts that want to construct prompts themselves.
pub use map::prompt_parts;

fn merge_host_instructions(
    static_host: Option<&str>,
    session_prompt: Option<&SystemPrompt>,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(base) = static_host.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(base.to_string());
    }
    if let Some(sp) = session_prompt {
        for block in &sp.content {
            if let ContentBlock::Text(t) = block {
                let text = t.text.trim();
                if !text.is_empty() {
                    parts.push(text.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

fn acp_available_commands(cwd: &Path, vault: Option<&Path>) -> AvailableCommandsUpdate {
    let items = crate::agent::commands::available_commands(cwd, vault)
        .into_iter()
        .map(|spec| {
            let mut cmd = AvailableCommand::new(spec.name, spec.description);
            if let Some(hint) = spec.hint {
                cmd = cmd.input(AvailableCommandInput::Unstructured(
                    UnstructuredCommandInput::new(hint),
                ));
            }
            cmd
        })
        .collect();
    AvailableCommandsUpdate::new(items)
}

fn acp_mcp_specs(servers: &[McpServer], settings: &AgentSettings) -> Vec<McpServerSpec> {
    let mut out = McpServerSpec::from_settings(&settings.mcp_servers);
    for s in servers {
        match s {
            McpServer::Stdio(stdio) => out.push(McpServerSpec::Stdio {
                name: stdio.name.clone(),
                command: stdio.command.clone(),
                args: stdio.args.clone(),
                env: stdio
                    .env
                    .iter()
                    .map(|e| (e.name.clone(), e.value.clone()))
                    .collect(),
            }),
            McpServer::Http(http) => out.push(McpServerSpec::Http {
                name: http.name.clone(),
                url: http.url.clone(),
                headers: http
                    .headers
                    .iter()
                    .map(|h| (h.name.clone(), h.value.clone()))
                    .collect(),
            }),
            McpServer::Sse(sse) => out.push(McpServerSpec::Http {
                name: sse.name.clone(),
                url: sse.url.clone(),
                headers: sse
                    .headers
                    .iter()
                    .map(|h| (h.name.clone(), h.value.clone()))
                    .collect(),
            }),
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests;
