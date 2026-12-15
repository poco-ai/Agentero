//! Long-lived ACP connections for read-only history RPCs.
//!
//! `session/list`, `session/load` and `session/delete` used to spawn a fresh
//! agent process per call (spawn → initialize → request → teardown). Listing
//! history for several harnesses and then opening a session therefore paid the
//! cold-start chain repeatedly, which is what made the Zen rail and history
//! loads feel slow.
//!
//! [`AgentQueryPool`] keeps one initialized connection per
//! `(agent, cwd, remote, startup variant)` and reuses it for those requests.
//! `session/load` replays the transcript as `SessionNotification`s, so the
//! connection routes notifications by session id into the [`ReplayBuilder`](crate::features::agent::session::history::ReplayBuilder)
//! registered by the caller. Idle connections are cancelled after
//! [`QUERY_IDLE_TTL`], the oldest one is evicted past [`QUERY_MAX_CONNECTIONS`],
//! and dropping the connect future reaps the agent process.

use crate::core::error::AppError;
use crate::features::agent::acp::client::{
    acp_terminals, agentero_acp_builder, client_initialize_request, timed_acp_initialize,
    to_acp_agent,
};
use crate::features::agent::acp::interaction::permission_response;
use crate::features::agent::budget::{
    ACP_INITIALIZE_TIMEOUT, QUERY_IDLE_TTL, QUERY_MAX_CONNECTIONS, QUERY_READY_SLACK,
};
use crate::features::agent::models::AgentDescriptor;
use crate::features::agent::remote_host::RemoteAgentLaunch;
use crate::features::agent::session::history::{apply_replay_update, ReplayBuilder};
use crate::features::agent::session::pool::{pool_key, PoolKey};
use agent_client_protocol::v1::schema::{RequestPermissionRequest, SessionNotification};
use agent_client_protocol::{v1::ConnectionTo, Agent};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Keepalive cadence for the query-pool sweep (not a budget: see `budget.rs`).
const QUERY_KEEPALIVE_TICK: Duration = Duration::from_secs(15);

/// Agent capabilities the history RPCs need, captured from `initialize`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct QueryCaps {
    pub list: bool,
    pub read: bool,
    pub load: bool,
    pub close: bool,
    pub delete: bool,
    pub fork: bool,
    pub system_prompt: bool,
}

pub(crate) type ReplaySink = Arc<Mutex<ReplayBuilder>>;
type SinkMap = Arc<Mutex<HashMap<String, Vec<ReplaySink>>>>;

/// One initialized, reusable connection to an agent process.
pub(crate) struct QueryConnection {
    id: Uuid,
    key: PoolKey,
    pub connection: ConnectionTo<Agent>,
    pub caps: QueryCaps,
    // One checkpoint per transport. A session's replay notifications have no
    // request ID, so concurrent reads must not register competing collectors.
    pub history: tokio::sync::Mutex<Option<(String, String, ReplayBuilder)>>,
    /// In-flight `session/load` collectors, keyed by session id.
    sinks: SinkMap,
    end: CancellationToken,
    last_used: Arc<Mutex<Instant>>,
    retired: AtomicBool,
}

impl QueryConnection {
    fn is_usable(&self) -> bool {
        !self.retired.load(Ordering::SeqCst)
            && !self.end.is_cancelled()
            && !self.connection.is_incoming_closed()
            && self
                .last_used
                .lock()
                .map(|t| t.elapsed() < QUERY_IDLE_TTL)
                .unwrap_or(false)
    }

    pub(crate) fn touch(&self) {
        if let Ok(mut last) = self.last_used.lock() {
            *last = Instant::now();
        }
    }

    fn stop(&self) {
        self.end.cancel();
    }

    /// Keep an active load alive while the pool removes this connection.
    /// The last unregister stops the driver once the request has settled.
    fn retire(&self) {
        self.retired.store(true, Ordering::SeqCst);
        if !self.has_active_load() {
            self.stop();
        }
    }

    fn has_active_load(&self) -> bool {
        self.sinks
            .lock()
            .map(|sinks| !sinks.is_empty())
            .unwrap_or(false)
    }

    pub(crate) fn has_active_load_for(&self, session_id: &str) -> bool {
        self.sinks
            .lock()
            .map(|sinks| sinks.contains_key(session_id))
            .unwrap_or(false)
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.end.is_cancelled() || self.connection.is_incoming_closed()
    }
}

/// Registry of reusable history connections (at most one per agent id, plus a
/// global cap).
pub struct AgentQueryPool {
    conns: Mutex<HashMap<String, Arc<QueryConnection>>>,
    closed: AtomicBool,
}

impl AgentQueryPool {
    pub fn new() -> Self {
        Self {
            conns: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        }
    }

    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let drained: Vec<Arc<QueryConnection>> = {
            let mut conns = self.lock();
            conns.drain().map(|(_, conn)| conn).collect()
        };
        for conn in drained {
            conn.stop();
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<QueryConnection>>> {
        self.conns.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Reuse an initialized connection when one matches the full key, otherwise
    /// spawn (and initialize) a fresh agent process.
    pub(crate) async fn acquire(
        self: &Arc<Self>,
        desc: &AgentDescriptor,
        cwd: PathBuf,
        remote: Option<&Arc<dyn RemoteAgentLaunch>>,
    ) -> Result<Arc<QueryConnection>, AppError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(AppError::message("agent query pool is closed"));
        }
        // Pi reads project trust only at process start; keep its variant in the
        // key so a trust change never reuses a stale process.
        let variant = if remote.is_none() {
            crate::features::agent::pi_trust::pool_variant(desc, &cwd)
        } else {
            None
        };
        let key = pool_key(&desc.id, cwd.clone(), remote, variant, None);
        if let Some(existing) = self.reusable(&key) {
            return Ok(existing);
        }

        let acp = to_acp_agent(desc, Some(&cwd), remote.map(|host| host.as_ref()))?;
        let terminals = acp_terminals(Some(cwd));
        let sinks: SinkMap = Arc::new(Mutex::new(HashMap::new()));
        let (ready_tx, ready_rx) =
            tokio::sync::oneshot::channel::<Result<(ConnectionTo<Agent>, QueryCaps), String>>();
        let end = CancellationToken::new();
        let last_used = Arc::new(Mutex::new(Instant::now()));
        let id = Uuid::new_v4();

        let builder = agentero_acp_builder!(terminals)
            .on_receive_notification(
                {
                    let sinks = sinks.clone();
                    async move |notification: SessionNotification, _cx| {
                        let sink = {
                            let map = sinks.lock().unwrap_or_else(|e| e.into_inner());
                            map.get(&notification.session_id.to_string()).cloned()
                        };
                        if let Some(handles) = sink {
                            for handle in handles {
                                if let Ok(mut replay) = handle.lock() {
                                    apply_replay_update(&mut replay, &notification.update);
                                }
                            }
                        }
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_request(
                async move |request: RequestPermissionRequest, responder, _cx| {
                    let _ = responder.respond(permission_response(&request, false));
                    Ok(())
                },
                agent_client_protocol::on_receive_request!(),
            );

        let pool = Arc::clone(self);
        let keepalive_end = end.clone();
        let keepalive_used = last_used.clone();
        let log_agent_id = desc.id.clone();
        tauri::async_runtime::spawn(async move {
            let result = builder
                .connect_with(acp, move |connection: ConnectionTo<Agent>| async move {
                    let init = timed_acp_initialize(
                        connection
                            .send_request(client_initialize_request())
                            .block_task(),
                    )
                    .await;
                    let init = match init {
                        Ok(init) => init,
                        Err(error) => {
                            let _ = ready_tx.send(Err(error.to_string()));
                            return Err(error);
                        }
                    };
                    let caps = QueryCaps {
                        list: init.agent_capabilities.session_capabilities.list.is_some(),
                        read: init
                            .meta
                            .as_ref()
                            .and_then(|meta| meta.get("sessionRead"))
                            .and_then(|read| read.get("supported"))
                            .and_then(serde_json::Value::as_bool)
                            .unwrap_or(false),
                        load: init.agent_capabilities.load_session,
                        close: init.agent_capabilities.session_capabilities.close.is_some(),
                        delete: init
                            .agent_capabilities
                            .session_capabilities
                            .delete
                            .is_some(),
                        fork: init.agent_capabilities.session_capabilities.fork.is_some(),
                        system_prompt: init
                            .agent_capabilities
                            .session_capabilities
                            .system_prompt
                            .is_some(),
                    };
                    let _ = ready_tx.send(Ok((connection.clone(), caps)));
                    loop {
                        tokio::select! {
                            _ = keepalive_end.cancelled() => break,
                            _ = tokio::time::sleep(QUERY_KEEPALIVE_TICK) => {}
                        }
                        if connection.is_incoming_closed() {
                            break;
                        }
                        let idle = keepalive_used
                            .lock()
                            .map(|t| t.elapsed())
                            .unwrap_or_default();
                        if idle > QUERY_IDLE_TTL {
                            break;
                        }
                    }
                    Ok(())
                })
                .await;
            if let Err(error) = result {
                log::debug!(
                    target: "agentero::agent",
                    "agent={log_agent_id} query connection ended: {error}"
                );
            }
            pool.drop_connection(id);
        });

        let ready =
            tokio::time::timeout(ACP_INITIALIZE_TIMEOUT + QUERY_READY_SLACK, ready_rx).await;
        let (connection, caps) = match ready {
            Ok(Ok(Ok(pair))) => pair,
            Ok(Ok(Err(error))) => {
                end.cancel();
                return Err(AppError::domain("acp", format!("acp: initialize: {error}")));
            }
            Ok(Err(_closed)) => {
                end.cancel();
                return Err(AppError::domain(
                    "acp",
                    "acp: query connection closed before initialize finished",
                ));
            }
            Err(_elapsed) => {
                end.cancel();
                return Err(AppError::domain(
                    "acp",
                    "acp: query connection timed out during initialize",
                ));
            }
        };

        let conn = Arc::new(QueryConnection {
            id,
            key: key.clone(),
            connection,
            caps,
            history: Default::default(),
            sinks,
            end,
            last_used,
            retired: AtomicBool::new(false),
        });
        if self.closed.load(Ordering::SeqCst) {
            conn.stop();
            return Err(AppError::message("agent query pool is closed"));
        }
        // Another caller may have published the same key while we initialized;
        // reuse theirs and let this process go.
        if let Some(existing) = self.reusable(&key) {
            conn.stop();
            return Ok(existing);
        }
        self.insert(Arc::clone(&conn));
        Ok(conn)
    }

    fn reusable(&self, key: &PoolKey) -> Option<Arc<QueryConnection>> {
        let mut conns = self.lock();
        let existing = conns.get(&key.agent_id)?.clone();
        if &existing.key != key || !existing.is_usable() {
            if &existing.key != key && existing.has_active_load() {
                // Leave the loader alive; insert() retires it after the load.
                return None;
            }
            if let Some(removed) = conns.remove(&key.agent_id) {
                removed.retire();
            }
            return None;
        }
        existing.touch();
        Some(existing)
    }

    fn insert(&self, conn: Arc<QueryConnection>) {
        let displaced = {
            let mut conns = self.lock();
            let previous = conns.insert(conn.key.agent_id.clone(), Arc::clone(&conn));
            while conns.len() > QUERY_MAX_CONNECTIONS {
                let oldest = conns
                    .iter()
                    .filter(|(agent_id, _)| **agent_id != conn.key.agent_id)
                    // Cursor reports a local shutdown if its loading process is
                    // stopped for capacity, which surfaces as a failed load.
                    .filter(|(_, candidate)| !candidate.has_active_load())
                    .min_by_key(|(_, candidate)| {
                        candidate
                            .last_used
                            .lock()
                            .map(|t| *t)
                            .unwrap_or_else(|e| *e.into_inner())
                    })
                    .map(|(agent_id, _)| agent_id.clone());
                match oldest {
                    Some(agent_id) => {
                        if let Some(removed) = conns.remove(&agent_id) {
                            removed.retire();
                        }
                    }
                    None => break,
                }
            }
            previous
        };
        if let Some(old) = displaced {
            old.retire();
        }
        log::debug!(
            target: "agentero::agent",
            "agent={} query connection ready cwd={} list={} load={} close={} delete={}",
            conn.key.agent_id,
            conn.key.cwd.display(),
            conn.caps.list,
            conn.caps.load,
            conn.caps.close,
            conn.caps.delete
        );
    }

    /// Drop every cached query connection for one agent so the next history
    /// request cold-starts with the new startup state (e.g. Pi project trust).
    pub(crate) fn discard_agent(&self, agent_id: &str) {
        let removed = {
            let mut conns = self.lock();
            conns.remove(agent_id)
        };
        if let Some(conn) = removed {
            conn.retire();
        }
    }

    fn drop_connection(&self, id: Uuid) {
        let mut conns = self.lock();
        conns.retain(|_, conn| conn.id != id);
    }
}

impl Default for AgentQueryPool {
    fn default() -> Self {
        Self::new()
    }
}

/// Cancellation must also detach the collector before a retry starts.
pub(crate) struct ReplayRegistration<'a> {
    connection: &'a QueryConnection,
    session_id: &'a str,
    sink: Option<ReplaySink>,
}

impl Drop for ReplayRegistration<'_> {
    fn drop(&mut self) {
        if let Some(sink) = self.sink.take() {
            self.connection.unregister_load(self.session_id, &sink);
        }
    }
}

impl ReplayRegistration<'_> {
    pub(crate) fn finish(mut self) -> bool {
        self.sink
            .take()
            .is_some_and(|sink| self.connection.unregister_load(self.session_id, &sink))
    }
}

impl QueryConnection {
    /// Register a collector for one in-flight `session/load`.
    pub(crate) fn register_load<'a>(
        &'a self,
        session_id: &'a str,
        sink: ReplaySink,
    ) -> ReplayRegistration<'a> {
        let mut map = self.sinks.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(session_id.to_string())
            .or_default()
            .push(sink.clone());
        ReplayRegistration {
            connection: self,
            session_id,
            sink: Some(sink),
        }
    }

    /// Drop the collector once the load response arrived (or failed).
    /// Returns `true` when no other in-flight `session/load` remains for
    /// `session_id` on this connection.
    pub(crate) fn unregister_load(&self, session_id: &str, sink: &ReplaySink) -> bool {
        let mut map = self.sinks.lock().unwrap_or_else(|e| e.into_inner());
        let mut session_idle = true;
        if let Some(handles) = map.get_mut(session_id) {
            handles.retain(|handle| !Arc::ptr_eq(handle, sink));
            if handles.is_empty() {
                map.remove(session_id);
            } else {
                session_idle = false;
            }
        }
        let no_loads = map.is_empty();
        drop(map);
        if no_loads && self.retired.load(Ordering::SeqCst) {
            self.stop();
        }
        session_idle
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unregister_load_reports_idle_only_after_last_concurrent_load() {
        agent_client_protocol::Client
            .v1()
            .connect_with(agent_client_protocol::Agent.v1(), async |connection| {
                let conn = QueryConnection {
                    history: Default::default(),
                    id: Uuid::new_v4(),
                    key: pool_key("codex", PathBuf::from("/vault"), None, None, None),
                    connection,
                    caps: QueryCaps {
                        close: true,
                        load: true,
                        ..Default::default()
                    },
                    sinks: Arc::new(Mutex::new(HashMap::new())),
                    end: CancellationToken::new(),
                    last_used: Arc::new(Mutex::new(Instant::now())),
                    retired: AtomicBool::new(false),
                };

                let first: ReplaySink = Arc::new(Mutex::new(ReplayBuilder::default()));
                let second: ReplaySink = Arc::new(Mutex::new(ReplayBuilder::default()));
                let first = conn.register_load("sess-1", first);
                let second = conn.register_load("sess-1", second);
                assert!(conn.has_active_load_for("sess-1"));

                // First caller finishing must not close while the second still replays.
                assert!(!first.finish());
                assert!(conn.has_active_load_for("sess-1"));

                // Last caller finishing marks the session idle so it can be closed.
                assert!(second.finish());
                assert!(!conn.has_active_load_for("sess-1"));
                Ok(())
            })
            .await
            .unwrap();
    }
}
