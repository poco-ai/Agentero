//! Shared ACP connection handlers for live turns and warm-idle pooled
//! connections.
//!
//! agent-client-protocol's typed handler types (`RequestHandler` /
//! `NotificationHandler`) are `pub(crate)` in the crate, so handlers cannot be
//! swapped at runtime. Instead every pooled connection installs this full
//! static handler set up front, and each handler consults the [`TurnRegistry`]:
//! - `Some(turn)` → a live run owns the connection: relay notifications and
//!   forward permission / elicitation / ask-user to that turn's gates;
//! - `None` → warm-idle behavior: deny permissions, cancel elicitation and
//!   ask-user (an unsupervised agent must never act), capture usage and
//!   forward commands / config so the Chat panel stays fresh between turns.

use crate::acp::interaction::{await_user_permission, permission_response, PermissionPolicy};
use crate::acp::updates::{
    emit_rich_session_update, emit_session_config_options, models_from_grok_update,
    normalized_available_command_names,
};
use crate::models::AgentUsageEvent;
use crate::runtime::events::AgentEventEmitter;
use crate::runtime::gates::{AskUserGate, ElicitationGate, PermissionGate};
use crate::session::pool::{AgentWarmPool, CommandScopeKey};
use crate::session::run::RunOnceContext;
use agent_client_protocol::v1::schema::{
    RequestPermissionRequest, RequestPermissionResponse, SessionNotification, SessionUpdate,
};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Live turn installed into a pooled connection's [`TurnRegistry`] while a
/// `run_once` prompt is in flight. Cloned into every handler snapshot, so all
/// fields must be cheap-to-clone shared state.
#[derive(Clone)]
pub(crate) struct ActiveTurn {
    pub ctx: RunOnceContext,
    pub permission_policy: PermissionPolicy,
    pub permission_gate: PermissionGate,
    pub elicitation_gate: ElicitationGate,
    pub ask_user_gate: AskUserGate,
    /// Pool keepalive heartbeat: bumped on every routed notification so an
    /// active turn never looks idle. `None` on cold (non-pooled) connections.
    pub activity: Option<watch::Sender<u64>>,
}

/// The registry a pooled connection consults on every inbound message.
pub(crate) type TurnRegistry = Arc<Mutex<Option<ActiveTurn>>>;

pub(crate) fn new_registry() -> TurnRegistry {
    Arc::new(Mutex::new(None))
}

/// Clone out the currently installed turn, if any.
pub(crate) fn snapshot_turn(registry: &TurnRegistry) -> Option<ActiveTurn> {
    registry.lock().ok().and_then(|g| g.clone())
}

/// Install a turn, returning the previous one if the slot was not cleared.
pub(crate) fn install_turn(registry: &TurnRegistry, turn: ActiveTurn) -> Option<ActiveTurn> {
    registry.lock().ok().and_then(|mut g| g.replace(turn))
}

/// Remove the installed turn (every run exit path must call this so later
/// notifications route to warm-idle instead of a dead emitter).
pub(crate) fn clear_turn(registry: &TurnRegistry) -> Option<ActiveTurn> {
    registry.lock().ok().and_then(|mut g| g.take())
}

/// Nudge the pool keepalive so the idle TTL restarts.
pub(crate) fn bump_activity(activity: &Option<watch::Sender<u64>>) {
    if let Some(activity) = activity {
        activity.send_if_modified(|v| {
            *v += 1;
            true
        });
    }
}

/// Warm-idle notification behavior (extracted from the pre-pool warm path):
/// capture usage into the out-cell for `WarmResult`, forward commands /
/// config so a reopened Chat shows fresh state.
#[derive(Clone)]
pub(crate) struct WarmIdleHooks {
    pub app: AgentEventEmitter,
    pub session_id: String,
    pub agent_id: String,
    pub pool: Arc<AgentWarmPool>,
    pub command_scope: CommandScopeKey,
    /// Captured `(used, size)` read by `warm_agent` when setup completes.
    pub usage: Arc<Mutex<Option<(u64, u64)>>>,
    /// Latest slash commands pushed while warming, returned in `WarmResult`.
    pub commands: Arc<Mutex<Option<Vec<crate::models::AgentCommand>>>>,
}

impl WarmIdleHooks {
    pub(crate) fn handle_notification(&self, notification: &SessionNotification) {
        if let SessionUpdate::AvailableCommandsUpdate(upd) = &notification.update {
            let specs = crate::acp::updates::agent_commands_from_acp(upd);
            self.pool.record_available_commands(
                self.command_scope.clone(),
                normalized_available_command_names(upd),
            );
            self.pool
                .record_available_command_specs(self.command_scope.clone(), specs.clone());
            if let Ok(mut g) = self.commands.lock() {
                *g = Some(specs);
            }
        }
        if let SessionUpdate::UsageUpdate(u) = &notification.update {
            if let Ok(mut g) = self.usage.lock() {
                *g = Some((u.used, u.size));
            }
            self.app
                .emit(crate::host::AgentWindowEvent::Usage(AgentUsageEvent {
                    session_id: self.session_id.clone(),
                    used: u.used,
                    size: u.size,
                    cost: crate::acp::updates::agent_cost_from_acp(u.cost.as_ref()),
                }));
        }
        if matches!(
            &notification.update,
            SessionUpdate::AvailableCommandsUpdate(_) | SessionUpdate::Notice(_)
        ) {
            emit_rich_session_update(
                &self.app,
                &self.session_id,
                &self.agent_id,
                notification,
                None,
            );
        }
        if let SessionUpdate::ConfigOptionUpdate(upd) = &notification.update {
            emit_session_config_options(
                &self.app,
                &self.session_id,
                &self.agent_id,
                &upd.config_options,
            );
        }
    }

    /// Grok Build pushes its refreshed model catalog with a vendor
    /// notification after `session/new`; forward it while the slot idles.
    pub(crate) fn handle_grok_models_update(
        &self,
        params: &crate::acp::grok_models::GrokModelsUpdateParams,
    ) {
        let Some(event) = models_from_grok_update(&self.session_id, &self.agent_id, params) else {
            return;
        };
        self.app.emit(crate::host::AgentWindowEvent::Models(event));
    }
}

/// Permission decision for a live turn (policy → deny / allow / ask the user).
pub(crate) async fn decide_permission(
    app: &AgentEventEmitter,
    session_id: &str,
    policy: &PermissionPolicy,
    gate: &PermissionGate,
    request: &RequestPermissionRequest,
) -> RequestPermissionResponse {
    match policy {
        PermissionPolicy::Restricted => {
            let title = request
                .tool_call
                .fields
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            log::info!(
                target: "agentero::agent",
                "session={session_id} auto-declined permission request in restricted mode: {}",
                title.unwrap_or("agent action")
            );
            app.emit(crate::host::AgentWindowEvent::Status(
                crate::models::AgentStatusEvent {
                    session_id: session_id.to_owned(),
                    phase: "permission-declined-restricted".to_owned(),
                    detail: title.map(str::to_owned),
                },
            ));
            permission_response(request, false)
        }
        PermissionPolicy::Auto => permission_response(request, true),
        PermissionPolicy::Ask => await_user_permission(app, gate, session_id, request).await,
    }
}

/// Shared connection builder for both the cold one-shot path and pooled warm
/// connections: base client + terminal handler + the registry-aware handlers.
///
/// `$config` tracks connection-level config / model updates across both live
/// turns and idle periods (`None` on cold one-shot connections). `$idle`
/// supplies the warm-idle notification forwarding (`None` on cold connections).
macro_rules! agentero_turn_builder {
    ($terminals:expr, $registry:expr, $config:expr, $idle:expr $(,)?) => {{
        let registry: $crate::session::handlers::TurnRegistry = $registry;
        let config: Option<std::sync::Arc<$crate::session::config::SessionConfigState>> = $config;
        let idle: Option<$crate::session::handlers::WarmIdleHooks> = $idle;
        $crate::acp::client::agentero_acp_builder!($terminals)
            .on_receive_notification(
                {
                    let registry = registry.clone();
                    let config = config.clone();
                    let idle = idle.clone();
                    // Child sessions can outlive the turn that spawned them.
                    // Keep routing state on the transport, including while idle.
                    let mut children = std::collections::HashSet::new();
                    async move |notification: agent_client_protocol::v1::schema::SessionNotification, _cx| {
                        if let agent_client_protocol::v1::schema::SessionUpdate::SubagentUpdate(child) = &notification.update {
                            children.insert(child.session_id.clone());
                        }
                        if children.contains(&notification.session_id) {
                            return Ok(());
                        }
                        if let (
                            Some(config),
                            agent_client_protocol::v1::schema::SessionUpdate::ConfigOptionUpdate(upd),
                        ) = (config.as_ref(), &notification.update)
                        {
                            config.update_options(
                                &notification.session_id,
                                upd.config_options.clone(),
                            );
                        }
                        match $crate::session::handlers::snapshot_turn(&registry)
                        {
                            Some(turn) => {
                                $crate::session::handlers::bump_activity(
                                    &turn.activity,
                                );
                                turn.ctx.relay_session_notification(&notification);
                            }
                            None => {
                                if let Some(idle) = idle.as_ref() {
                                    idle.handle_notification(&notification);
                                }
                            }
                        }
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                {
                    let registry = registry.clone();
                    let config = config.clone();
                    let idle = idle.clone();
                    async move |update: $crate::acp::grok_models::GrokModelsUpdate, _cx| {
                        if let Some(config) = config.as_ref() {
                            if let Some(event) = $crate::acp::updates::models_from_grok_update(
                                "",
                                config.agent_id(),
                                &update.0,
                            ) {
                                config.record_models(event);
                            }
                        }
                        match $crate::session::handlers::snapshot_turn(&registry)
                        {
                            Some(turn) => {
                                $crate::session::handlers::bump_activity(
                                    &turn.activity,
                                );
                                turn.ctx.relay_grok_models_update(&update.0);
                            }
                            None => {
                                if let Some(idle) = idle.as_ref() {
                                    idle.handle_grok_models_update(&update.0);
                                }
                            }
                        }
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_request(
                {
                    let registry = registry.clone();
                    async move |request: agent_client_protocol::v1::schema::RequestPermissionRequest, responder, _cx| {
                        let response = match $crate::session::handlers::snapshot_turn(&registry) {
                            Some(turn) => {
                                let decision=$crate::session::handlers::decide_permission(
                                    &turn.ctx.app,
                                    &turn.ctx.session_id,
                                    &turn.permission_policy,
                                    &turn.permission_gate,
                                    &request,
                                ).await;
                                if let Some(hosted)=&turn.ctx.turn {
                                    hosted.record_permission(&request,&decision);
                                }
                                decision
                            }
                            // Warm-idle: deny so an unsupervised agent never acts.
                            None => $crate::acp::interaction::permission_response(&request, false),
                        };
                        let _ = responder.respond(response);
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let registry = registry.clone();
                    async move |request: agent_client_protocol::v1::schema::CreateElicitationRequest, responder, _cx| {
                        let response = match $crate::session::handlers::snapshot_turn(&registry) {
                            Some(turn) => {
                                $crate::acp::interaction::await_user_elicitation(
                                    &turn.ctx.app,
                                    &turn.elicitation_gate,
                                    &turn.ctx.session_id,
                                    &request,
                                )
                                .await
                            }
                            None => {
                                agent_client_protocol::v1::schema::CreateElicitationResponse::new(
                                    agent_client_protocol::v1::schema::ElicitationAction::Cancel,
                                )
                            }
                        };
                        let _ = responder.respond(response);
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let registry = registry.clone();
                    async move |request: $crate::acp::ask_user::GrokAskUserRequest, responder, _cx| {
                        let response = match $crate::session::handlers::snapshot_turn(&registry) {
                            Some(turn) => {
                                $crate::acp::interaction::await_grok_ask_user(
                                    &turn.ctx.app,
                                    &turn.ask_user_gate,
                                    &turn.ctx.session_id,
                                    &request,
                                )
                                .await
                            }
                            None => $crate::acp::ask_user::cancelled_response(),
                        };
                        let _ = responder.respond(response);
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
    }};
}
pub(crate) use agentero_turn_builder;
