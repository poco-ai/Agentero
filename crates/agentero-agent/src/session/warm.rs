//! Background ACP warm-up whose connection stays pooled for the next turn.
//!
//! Setup (spawn → initialize → session/new → preferences) runs inside
//! the connect future; the resulting connection + fresh session are published
//! to the [`AgentWarmPool`] and kept alive by a keepalive loop until
//! evicted, closed (EOF) or idle past [`POOL_IDLE_TTL`]. A warm session is
//! hidden from history until a user prompt is delivered on that id. Teardown
//! and abandoned setup call `session/delete` when the agent supports it.

use crate::acp::client::{
    acp_terminals, agent_spawn_cwd, client_initialize_request, timed_acp_initialize,
    timed_acp_new_session, timed_acp_request, to_acp_agent,
};
use crate::acp::probe::sync_steering_capability;
use crate::acp::updates::{
    emit_session_config_options, models_from_config_options, models_from_session_models_value,
    richer_models_event, store_richer_models,
};
use crate::budget::{POOL_IDLE_TTL, WARM_SETUP_TIMEOUT};
use crate::models::{AgentDescriptor, AgentModelsEvent, WarmResult};
use crate::prompt::envelope::system_prompt_fingerprint;
use crate::registry::templates::agent_policy;
use crate::runtime::events::AgentEventEmitter;
use crate::session::config::{apply_model_and_collaboration_prefs, SessionConfigCache};
use crate::session::handlers::{agentero_turn_builder, new_registry, WarmIdleHooks};
use crate::session::pool::{command_scope_key, pool_key, AgentWarmPool, PoolKey, PooledSlot};
use crate::session::run::{
    build_new_session_request, resolve_session_static_prompt, resolve_turn_cli,
};
use agent_client_protocol::v1::schema::{
    DeleteSessionRequest, McpServer, NewSessionRequest, NewSessionResponse,
};
use agent_client_protocol::{v1::ConnectionTo, Agent, UntypedMessage};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use uuid::Uuid;

pub(crate) const WARM_CANCELLED_ERROR: &str = "warm setup cancelled";

type SetupOutcome = Result<
    Result<Result<(), String>, tokio::sync::oneshot::error::RecvError>,
    tokio::time::error::Elapsed,
>;

/// Cancellation covers both the setup deadline and a dropped command future.
/// Failed setup does not return until its background connection has ended.
async fn await_setup<T>(
    receiver: tokio::sync::oneshot::Receiver<Result<(), String>>,
    cancellation: tokio_util::sync::CancellationToken,
    background: impl std::future::Future<Output = T>,
) -> (SetupOutcome, bool) {
    let guard = cancellation.clone().drop_guard();
    let setup = tokio::time::timeout(WARM_SETUP_TIMEOUT, receiver).await;
    let cancelled = cancellation.is_cancelled();
    if matches!(&setup, Ok(Ok(Ok(())))) {
        guard.disarm();
    } else {
        drop(guard);
        background.await;
    }
    (setup, cancelled)
}

/// Session-level prompt preferences mirrored into warm `session/new` so warm
/// slots share the exact same `system_prompt` and fingerprint as `run_once`.
#[derive(Clone, Debug, Default)]
pub struct WarmPromptConfig {
    pub workflow: Option<String>,
    pub response_language: Option<String>,
    pub personal_prompt: Option<String>,
}

/// Background warm-up: spawn ACP → initialize → new_session → publish the
/// live connection to the pool → emit models/usage (no prompt). Used when Chat
/// opens so the model selector and context meter are ready before first send,
/// and so the first (and later) prompts skip the cold spawn chain.
#[allow(clippy::too_many_arguments)]
pub async fn warm_agent(
    app: AgentEventEmitter,
    desc: AgentDescriptor,
    vault_path: Option<String>,
    preferred_model_id: Option<String>,
    force_model: bool,
    preferred_collaboration_mode_id: Option<String>,
    prompt_config: WarmPromptConfig,
    remote: Option<Arc<dyn crate::remote_host::RemoteAgentLaunch>>,
    pool: Arc<AgentWarmPool>,
) -> WarmResult {
    let agent_id = desc.id.clone();
    let session_id = Uuid::new_v4().to_string();
    let cwd = match agent_spawn_cwd(remote.as_deref(), vault_path.as_deref()) {
        Ok(cwd) => cwd,
        Err(e) => {
            return WarmResult {
                agent_id,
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
    let cli = resolve_turn_cli(
        app.host().as_ref(),
        &desc,
        vault_path.as_deref(),
        remote.as_deref(),
        false,
    );
    let static_system_prompt = resolve_session_static_prompt(
        &desc,
        prompt_config.workflow.as_deref(),
        &[],
        prompt_config.response_language.as_deref(),
        prompt_config.personal_prompt.as_deref(),
        vault_path.as_deref(),
        cli.as_deref(),
        false,
    );
    let prompt_hash = system_prompt_fingerprint(static_system_prompt.as_deref());
    // Pi reads its project-trust decision only at process start. Including it
    // in the key retires a warm connection created under another decision.
    let variant = if remote.is_none() {
        crate::pi_trust::pool_variant(&desc, &cwd)
    } else {
        None
    };
    let key: PoolKey = pool_key(
        &agent_id,
        cwd.clone(),
        remote.as_ref(),
        variant,
        prompt_hash,
    );
    pool.retire_idle(&key);

    let command_scope = command_scope_key(&agent_id, &cwd, remote.as_ref());

    // Healthy pooled slot from an earlier warm: reuse its cached models /
    // usage / slash commands instead of spawning a second agent process.
    if let Some((models, collaboration, usage)) = pool.snapshot_warm_result(&key, &session_id) {
        log::debug!(
            target: "agentero::agent",
            "agent={} warm reused pooled slot cwd={}",
            agent_id,
            cwd.display()
        );
        // A native command can switch modes on a different session while this
        // slot stays idle. A cache hit performed no ACP write, so don't report
        // a conflicting snapshot as a correction via either event or reply.
        let collaboration = collaboration.filter(|cached| {
            preferred_collaboration_mode_id
                .as_deref()
                .is_none_or(|id| id == cached.current_id)
        });
        if let Some(ref collab) = collaboration {
            app.emit(crate::host::AgentWindowEvent::Collaboration(collab.clone()));
        }
        let commands = pool.available_command_specs(&command_scope);
        if let Some(ref cmds) = commands {
            if !cmds.is_empty() {
                app.emit(crate::host::AgentWindowEvent::Commands(
                    crate::models::AgentCommandsEvent {
                        session_id: session_id.clone(),
                        agent_id: agent_id.clone(),
                        commands: cmds.clone(),
                    },
                ));
            }
        }
        return WarmResult {
            agent_id,
            ok: true,
            models,
            collaboration,
            commands,
            usage_used: usage.map(|(u, _)| u),
            usage_size: usage.map(|(_, s)| s),
            error: None,
        };
    }

    let acp = match to_acp_agent(&desc, Some(&cwd), remote.as_deref()) {
        Ok(a) => a,
        Err(e) => {
            return WarmResult {
                agent_id,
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

    let models_out: Arc<Mutex<Option<crate::models::AgentModelsEvent>>> =
        Arc::new(Mutex::new(None));
    let config = Arc::new(SessionConfigCache::default());
    let usage_out: Arc<Mutex<Option<(u64, u64)>>> = Arc::new(Mutex::new(None));
    let commands_out: Arc<Mutex<Option<Vec<crate::models::AgentCommand>>>> =
        Arc::new(Mutex::new(None));
    let idle = WarmIdleHooks {
        app: app.clone(),
        session_id: session_id.clone(),
        agent_id: agent_id.clone(),
        pool: pool.clone(),
        command_scope: command_scope.clone(),
        usage: usage_out.clone(),
        models: models_out.clone(),
        config: config.clone(),
        commands: commands_out.clone(),
    };
    let registry = new_registry();
    let terminals = acp_terminals(Some(cwd.clone()));
    let mcp_servers = Vec::new();
    let (setup_tx, setup_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let task = pool.start_warm(&key);
    let cancellation = task.cancellation.clone();

    // Everything the connect closure needs; the spawned task below holds the
    // connect future (and with it the agent process) for the pool's lifetime.
    let closure_ctx = WarmSetupCtx {
        app: app.clone(),
        key: key.clone(),
        cwd,
        pool: pool.clone(),
        session_id: session_id.clone(),
        agent_id: agent_id.clone(),
        policy: agent_policy(&desc.template),
        preferred_model_id,
        force_model,
        preferred_collaboration_mode_id,
        models_out: models_out.clone(),
        config: config.clone(),
        usage_out: usage_out.clone(),
        terminals: terminals.clone(),
        registry: registry.clone(),
        task_id: task.id,
        cancellation: cancellation.clone(),
        created: Mutex::new(None),
        mcp_servers,
        static_system_prompt,
    };

    let task_cancellation = cancellation.clone();
    let handle = tokio::spawn(async move {
        let _task = task;
        if task_cancellation.is_cancelled() {
            return;
        }
        let connection = agentero_turn_builder!(terminals, registry, Some(idle)).connect_with(
            acp,
            move |connection: ConnectionTo<Agent>| {
                closure_ctx.setup_and_keepalive(connection, setup_tx)
            },
        );
        tokio::pin!(connection);
        let result = tokio::select! {
            result = &mut connection => result,
            _ = task_cancellation.cancelled() => {
                // Allow bounded session/delete, then drop the connect future
                // and its process-tree guard even if the adapter hangs.
                tokio::time::timeout(Duration::from_secs(1), &mut connection)
                    .await.unwrap_or(Ok(()))
            }
        };
        if let Err(e) = result {
            log::debug!(target: "agentero::agent", "warm connection ended: {e}");
        }
    });

    let (setup, cancelled) = await_setup(setup_rx, cancellation, handle).await;
    if cancelled {
        return WarmResult {
            agent_id,
            ok: false,
            models: None,
            collaboration: None,
            commands: None,
            usage_used: None,
            usage_size: None,
            error: Some(WARM_CANCELLED_ERROR.to_string()),
        };
    }
    match setup {
        // Setup published a slot (or the sender dropped after a failed send).
        Ok(Ok(setup)) => match setup {
            Ok(()) => {
                let models = models_out.lock().ok().and_then(|g| g.clone());
                let collaboration = config.collaboration(&session_id, &agent_id);
                let commands = commands_out
                    .lock()
                    .ok()
                    .and_then(|g| g.clone())
                    .or_else(|| pool.available_command_specs(&command_scope));
                let usage = usage_out.lock().ok().and_then(|g| *g);
                WarmResult {
                    agent_id,
                    ok: true,
                    models,
                    collaboration,
                    commands,
                    usage_used: usage.map(|(u, _)| u),
                    usage_size: usage.map(|(_, s)| s),
                    error: None,
                }
            }
            Err(error) => WarmResult {
                agent_id,
                ok: false,
                models: None,
                collaboration: None,
                commands: None,
                usage_used: None,
                usage_size: None,
                error: Some(error),
            },
        },
        Ok(Err(_dropped)) => WarmResult {
            agent_id,
            ok: false,
            models: None,
            collaboration: None,
            commands: None,
            usage_used: None,
            usage_size: None,
            error: Some("warm connection closed before setup finished".to_string()),
        },
        Err(_elapsed) => WarmResult {
            agent_id,
            ok: false,
            models: None,
            collaboration: None,
            commands: None,
            usage_used: None,
            usage_size: None,
            error: Some(format!(
                "warm setup timed out after {}s",
                WARM_SETUP_TIMEOUT.as_secs()
            )),
        },
    }
}

/// Setup + keepalive halves of the pooled warm connection, extracted so the
/// closure passed to `connect_with` stays a thin move wrapper.
struct WarmSetupCtx {
    task_id: Uuid,
    cancellation: tokio_util::sync::CancellationToken,
    app: AgentEventEmitter,
    key: PoolKey,
    cwd: PathBuf,
    pool: Arc<AgentWarmPool>,
    session_id: String,
    agent_id: String,
    policy: crate::registry::templates::AgentPolicy,
    preferred_model_id: Option<String>,
    /// Explicit user pick: always send one model `set_config_option` even when
    /// the agent reports the same current (Fix #1087).
    force_model: bool,
    preferred_collaboration_mode_id: Option<String>,
    models_out: Arc<Mutex<Option<crate::models::AgentModelsEvent>>>,
    config: Arc<SessionConfigCache>,
    usage_out: Arc<Mutex<Option<(u64, u64)>>>,
    terminals: Arc<tokio::sync::Mutex<crate::acp::terminal::AcpTerminalManager>>,
    registry: crate::session::handlers::TurnRegistry,
    /// Set once `session/new` returns, so a failed setup can still discard it.
    created: Mutex<Option<(agent_client_protocol::v1::schema::SessionId, bool)>>,
    mcp_servers: Vec<McpServer>,
    static_system_prompt: Option<String>,
}

/// Remove a warm session the user never prompted.
///
/// Agents that advertise `sessionCapabilities.delete` get `session/delete`.
/// The id stays in the unprompted set when delete is unsupported, fails, or
/// times out, so `session/list` keeps hiding it.
pub(crate) async fn discard_unprompted_session(
    connection: &ConnectionTo<Agent>,
    session_id: &agent_client_protocol::v1::schema::SessionId,
    supports_delete: bool,
    pool: &AgentWarmPool,
) {
    let id = session_id.to_string();
    if !supports_delete {
        log::debug!(
            target: "agentero::agent",
            "warm left unprompted session {id} (no sessionCapabilities.delete)"
        );
        return;
    }
    let delete = timed_acp_request(
        "delete_session",
        connection
            .send_request(DeleteSessionRequest::new(session_id.clone()))
            .block_task(),
    );
    match tokio::time::timeout(Duration::from_millis(800), delete).await {
        Ok(Ok(_)) => {
            pool.forget_unprompted(&id);
            log::debug!(target: "agentero::agent", "warm deleted unprompted session {id}");
        }
        Ok(Err(e)) => {
            log::debug!(target: "agentero::agent", "warm session/delete failed for {id}: {e}");
        }
        Err(_) => {
            log::debug!(target: "agentero::agent", "warm session/delete timed out for {id}");
        }
    }
}

/// Teardown state returned by setup and consumed by the keepalive loop.
struct KeepaliveCtx {
    end_rx: watch::Receiver<bool>,
    activity_rx: watch::Receiver<u64>,
    used: Arc<std::sync::atomic::AtomicBool>,
    supports_delete: bool,
    acp_session_id: agent_client_protocol::v1::schema::SessionId,
    agent_id: String,
}

impl WarmSetupCtx {
    async fn new_session(
        &self,
        connection: &ConnectionTo<Agent>,
        request: NewSessionRequest,
    ) -> Result<(NewSessionResponse, Option<AgentModelsEvent>), agent_client_protocol::Error> {
        if self.policy.legacy_session_new_models {
            let raw = timed_acp_new_session(
                connection
                    .send_request(UntypedMessage::new("session/new", request)?)
                    .block_task(),
            )
            .await?;
            let models = models_from_session_models_value(&self.session_id, &self.agent_id, &raw);
            return Ok((
                agent_client_protocol::JsonRpcResponse::from_json("session/new", raw)?,
                models,
            ));
        }
        let response = timed_acp_new_session(connection.send_request(request).block_task()).await?;
        Ok((response, None))
    }

    async fn setup_and_keepalive(
        self,
        connection: ConnectionTo<Agent>,
        setup_tx: tokio::sync::oneshot::Sender<Result<(), String>>,
    ) -> Result<(), agent_client_protocol::Error> {
        match self.setup(&connection).await {
            Ok(keepalive) => {
                let _ = setup_tx.send(Ok(()));
                self.keepalive(&connection, keepalive).await;
                Ok(())
            }
            Err(error) => {
                if let Some((id, supports_delete)) = self
                    .created
                    .lock()
                    .ok()
                    .and_then(|mut created| created.take())
                {
                    discard_unprompted_session(&connection, &id, supports_delete, &self.pool).await;
                }
                let _ = setup_tx.send(Err(error.to_string()));
                Err(error)
            }
        }
    }

    /// initialize → session/new → preferences → publish the slot.
    async fn setup(
        &self,
        connection: &ConnectionTo<Agent>,
    ) -> Result<KeepaliveCtx, agent_client_protocol::Error> {
        let init = timed_acp_initialize(
            connection
                .send_request(client_initialize_request())
                .block_task(),
        )
        .await?;
        let session_caps = &init.agent_capabilities.session_capabilities;
        let can_resume = session_caps.resume.is_some();
        let can_load = init.agent_capabilities.load_session;
        let supports_close = session_caps.close.is_some();
        let supports_delete = session_caps.delete.is_some();
        let supports_system_prompt = session_caps.system_prompt.is_some();
        let supports_steering =
            sync_steering_capability(self.app.host().as_ref(), &self.agent_id, init.meta.as_ref());

        let request = build_new_session_request(
            self.cwd.clone(),
            self.mcp_servers.clone(),
            supports_system_prompt,
            self.static_system_prompt.as_deref(),
        );
        let (new_session, legacy_models) = self.new_session(connection, request).await?;
        let acp_session_id = new_session.session_id;
        self.pool.track_unprompted(&acp_session_id.to_string());
        if let Ok(mut created) = self.created.lock() {
            *created = Some((acp_session_id.clone(), supports_delete));
        }
        let config_options = apply_model_and_collaboration_prefs(
            connection,
            &self.session_id,
            &self.agent_id,
            &acp_session_id,
            new_session.config_options.unwrap_or_default(),
            self.preferred_model_id.clone(),
            self.force_model,
            self.preferred_collaboration_mode_id.clone(),
            self.policy.dsh_account_model_fallback,
        )
        .await;
        emit_session_config_options(&self.app, &self.session_id, &self.agent_id, &config_options);
        let models_event = richer_models_event(
            models_from_config_options(&self.session_id, &self.agent_id, &config_options),
            legacy_models,
        );
        if let Some(ev) = models_event {
            if let Ok(mut g) = self.models_out.lock() {
                store_richer_models(&mut g, ev);
            }
        }

        self.config.bind(&acp_session_id, config_options);
        if self.cancellation.is_cancelled() {
            return Err(crate::acp::client::acp_err(WARM_CANCELLED_ERROR));
        }

        let (end_tx, end_rx) = watch::channel(false);
        let (activity_tx, activity_rx) = watch::channel(0u64);
        let used = Arc::new(std::sync::atomic::AtomicBool::new(false));
        self.pool.publish(PooledSlot {
            task_id: self.task_id,
            cancellation: self.cancellation.clone(),
            key: self.key.clone(),
            connection: connection.clone(),
            acp_session_id: acp_session_id.clone(),
            config: self.config.clone(),
            can_resume,
            can_load,
            terminals: self.terminals.clone(),
            registry: self.registry.clone(),
            end: end_tx,
            activity: activity_tx,
            used: used.clone(),
            supports_close,
            supports_delete,
            supports_system_prompt,
            supports_steering,
            models: self.models_out.clone(),
            usage: self.usage_out.clone(),
        });
        log::debug!(
            target: "agentero::agent",
            "agent={} warm slot published session={}",
            self.agent_id,
            acp_session_id
        );

        Ok(KeepaliveCtx {
            end_rx,
            activity_rx,
            used,
            supports_delete,
            acp_session_id,
            agent_id: self.agent_id.clone(),
        })
    }

    /// Hold the connection open until evicted, closed (EOF) or idle past the
    /// TTL, then discard the session when it never received a user prompt.
    async fn keepalive(&self, connection: &ConnectionTo<Agent>, mut slot: KeepaliveCtx) {
        let mut idle_deadline = tokio::time::Instant::now() + POOL_IDLE_TTL;
        let reason = loop {
            tokio::select! {
                changed = slot.end_rx.changed() => {
                    if changed.is_err() || *slot.end_rx.borrow() {
                        break "evicted";
                    }
                }
                _ = connection.incoming_closed() => { break "closed"; }
                changed = slot.activity_rx.changed() => {
                    if changed.is_ok() {
                        // A turn took/released/routed traffic on this slot.
                        idle_deadline = tokio::time::Instant::now() + POOL_IDLE_TTL;
                    } else {
                        break "activity-source-dropped";
                    }
                }
                _ = tokio::time::sleep_until(idle_deadline) => { break "idle-timeout"; }
            }
        };
        log::debug!(
            target: "agentero::agent",
            "agent={} warm slot exiting ({reason})",
            slot.agent_id
        );

        if !slot.used.load(Ordering::SeqCst) {
            discard_unprompted_session(
                connection,
                &slot.acp_session_id,
                slot.supports_delete,
                &self.pool,
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::await_setup;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tokio_util::sync::CancellationToken;

    #[tokio::test(start_paused = true)]
    async fn setup_timeout_cancels_and_joins_background_connection() {
        let token = CancellationToken::new();
        let ended = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let cancelled = token.clone();
        let end = ended.clone();
        let background = tokio::spawn(async move {
            let _sender = sender;
            cancelled.cancelled().await;
            end.store(true, Ordering::SeqCst);
        });
        let (result, superseded) = await_setup(receiver, token.clone(), background).await;
        assert!(result.is_err());
        assert!(!superseded);
        assert!(token.is_cancelled());
        assert!(ended.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn dropping_setup_waiter_cancels_background_connection() {
        let token = CancellationToken::new();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (ended_tx, ended_rx) = tokio::sync::oneshot::channel();
        let cancelled = token.clone();
        let background = tokio::spawn(async move {
            let _sender = sender;
            let _ = started_tx.send(());
            cancelled.cancelled().await;
            let _ = ended_tx.send(());
        });
        let waiter = tokio::spawn(await_setup(receiver, token.clone(), background));
        started_rx.await.unwrap();
        // Poll the waiter before aborting, so its DropGuard is installed.
        tokio::task::yield_now().await;
        waiter.abort();
        assert!(waiter.await.unwrap_err().is_cancelled());
        tokio::time::timeout(std::time::Duration::from_secs(1), ended_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(token.is_cancelled());
    }
}
