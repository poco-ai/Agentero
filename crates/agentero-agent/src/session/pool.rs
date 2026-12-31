//! Pool of warm ACP connections reused across chat turns (TTFT optimization).
//!
//! `warm_agent` publishes its live connection + fresh session here instead of
//! tearing it down; `run_once` takes a matching slot to skip the
//! `spawn → initialize → session/new` cold chain (measured at 3.5s+ per turn,
//! see #536). Idle slots are recycled after
//! [`POOL_IDLE_TTL`](crate::budget::POOL_IDLE_TTL) (or EOF /
//! eviction). A warm session that never received a user prompt stays out of
//! history: teardown calls `session/delete` when the agent allows it, and the
//! id stays hidden when it does not.

use crate::acp::client::close_acp_session_best_effort;
use crate::acp::terminal::AcpTerminalManager;
use crate::budget::POOL_TAKE_WAIT;
use crate::models::AgentModelsEvent;
use crate::remote_host::RemoteAgentLaunch;
use crate::session::config::SessionConfigState;
use crate::session::handlers::TurnRegistry;
use agent_client_protocol::v1::schema::SessionId;
use agent_client_protocol::{v1::ConnectionTo, Agent};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Cached chat-UI payload a healthy slot can answer `agent_warm` with.
pub(crate) type WarmSnapshot = (Option<AgentModelsEvent>, Option<(u64, u64)>);

/// Scope key for cached ACP `available_commands` broadcasts.
/// Scoped by `(agent_id, cwd, remote_tag)` so vault-local skills discovered in
/// one vault are never mistaken for native commands in another vault.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct CommandScopeKey {
    pub agent_id: String,
    pub cwd: PathBuf,
    pub remote_tag: Option<String>,
}

/// Build the command-cache scope key for a run / warm request.
pub(crate) fn command_scope_key(
    agent_id: &str,
    cwd: &std::path::Path,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
) -> CommandScopeKey {
    CommandScopeKey {
        agent_id: agent_id.to_string(),
        cwd: cwd.to_path_buf(),
        remote_tag: remote
            .map(|r| format!("{}{}", if r.is_local_sim() { "sim:" } else { "" }, r.host())),
    }
}

/// Identity of a pooled connection: same agent, working directory, remote
/// host, startup variant, and session-level static system prompt fingerprint
/// are interchangeable for reuse purposes.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct PoolKey {
    pub agent_id: String,
    pub cwd: PathBuf,
    pub remote_tag: Option<String>,
    /// State an agent only reads when its process starts, such as the Pi
    /// project-trust decision. A connection created under another variant
    /// must never be reused: its process would keep the old startup state.
    pub variant: Option<String>,
    /// SHA-256 fingerprint of session-level static instructions (`system_prompt`).
    /// Prevents reusing a warm slot created under another `response_language`,
    /// `personal_prompt`, `workflow`, or CLI context because adapters like
    /// `codex-acp` do not allow changing `systemPrompt` on an active session.
    pub system_prompt_hash: Option<String>,
}

/// Build the pool key for a run / warm request.
pub(crate) fn pool_key(
    agent_id: &str,
    cwd: PathBuf,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
    variant: Option<String>,
    system_prompt_hash: Option<String>,
) -> PoolKey {
    PoolKey {
        agent_id: agent_id.to_string(),
        cwd,
        remote_tag: remote
            .map(|r| format!("{}{}", if r.is_local_sim() { "sim:" } else { "" }, r.host())),
        variant,
        system_prompt_hash,
    }
}

/// One live warm connection available for the next turn.
pub(crate) struct PooledSlot {
    pub task_id: Uuid,
    pub turn_env: Option<crate::acp::terminal::TurnEnv>,
    pub cancellation: CancellationToken,
    pub key: PoolKey,
    pub connection: ConnectionTo<Agent>,
    /// Fresh session created during warm setup; a turn without a resume id
    /// prompts directly on it.
    pub acp_session_id: SessionId,
    /// Shared with the connection's notification handlers so config options and
    /// model catalogs stay current across warm setup, turns, and idle periods.
    pub config: Arc<SessionConfigState>,
    pub can_resume: bool,
    pub can_load: bool,
    /// Shared with the connection's terminal handler and the run context.
    pub terminals: Arc<tokio::sync::Mutex<AcpTerminalManager>>,
    pub registry: TurnRegistry,
    /// Kill switch: sending `true` makes the keepalive loop exit, which ends
    /// the connect future and reaps the agent process.
    pub end: watch::Sender<bool>,
    /// Heartbeat counter; every bump restarts the idle TTL.
    pub activity: watch::Sender<u64>,
    /// When false, teardown may delete this session. Set once a turn bound
    /// the slot to a session the user is continuing.
    pub used: Arc<AtomicBool>,
    /// `initialize` advertised `sessionCapabilities.close`.
    pub supports_close: bool,
    /// `initialize` advertised `sessionCapabilities.delete`.
    pub supports_delete: bool,
    /// `initialize` advertised `sessionCapabilities.systemPrompt`.
    pub supports_system_prompt: bool,
    /// `initialize` advertised `_meta.steering = { supported: true }`.
    pub supports_steering: bool,
    /// Cached usage for `snapshot_warm_result`.
    pub usage: Arc<Mutex<Option<(u64, u64)>>>,
}

impl PooledSlot {
    fn stop(&self) {
        let _ = self.end.send(true);
        self.cancellation.cancel();
    }
    /// Liveness probe: the agent process closed its stdin-to-us stream (EOF).
    pub fn is_alive(&self) -> bool {
        !self.connection.is_incoming_closed()
    }

    /// Mark that a real turn ran on this slot (teardown keeps its session).
    pub fn mark_used(&self) {
        self.used.store(true, Ordering::SeqCst);
    }

    /// Heartbeat: restart the keepalive idle TTL.
    pub fn bump(&self) {
        let _ = self.activity.send_if_modified(|v| {
            *v += 1;
            true
        });
    }
}

/// Map-level bookkeeping shared by publish / take / release, generic over the
/// payload so unit tests can drive it without a live `ConnectionTo`.
struct SlotMap<T> {
    entries: HashMap<String, (PoolKey, T)>,
}

// Manual impl: the derived one would require `T: Default`.
impl<T> Default for SlotMap<T> {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }
}

impl<T> SlotMap<T> {
    /// Insert a slot for its agent, displacing any previous one.
    fn insert(&mut self, key: PoolKey, payload: T) -> Option<(PoolKey, T)> {
        self.entries.insert(key.agent_id.clone(), (key, payload))
    }

    /// Remove the slot for `key.agent_id` only when the full key matches;
    /// a mismatched slot (different cwd / remote) stays pooled.
    fn remove_matching(&mut self, key: &PoolKey) -> Option<(PoolKey, T)> {
        let entry = self.entries.remove(&key.agent_id)?;
        if entry.0 != *key {
            self.entries.insert(entry.0.agent_id.clone(), entry);
            return None;
        }
        Some(entry)
    }

    /// Borrow the payload for `key` when present and matching.
    fn get_matching(&self, key: &PoolKey) -> Option<&T> {
        self.entries
            .get(&key.agent_id)
            .and_then(|(slot_key, payload)| (slot_key == key).then_some(payload))
    }
}

/// Persisted hidden-session sets: see `session/visibility.rs`.
use crate::session::visibility::SessionVisibility;

/// Maximum number of `(agent_id, acp_session_id)` entries retained for passive
/// background-file delta tracking in memory.
const MAX_PASSIVE_CONTEXT_ENTRIES: usize = 512;

/// Registry of pooled warm connections (at most one per agent).
pub struct AgentWarmPool {
    slots: Mutex<SlotMap<PooledSlot>>,
    tasks: Mutex<HashMap<Uuid, WarmState>>,
    available_commands: Mutex<HashMap<CommandScopeKey, HashSet<String>>>,
    available_command_specs: Mutex<HashMap<CommandScopeKey, Vec<crate::models::AgentCommand>>>,
    /// Last passive background source announced to each live `(agent_id, session_id)`.
    /// Absent key means no turn has been recorded in this process yet (fresh,
    /// restarted, forked, or compacted session); `Some(None)` means the prior
    /// turn explicitly had no active passive source.
    passive_context_by_session: Mutex<HashMap<(String, String), Option<String>>>,
    closed: AtomicBool,
    changed: Notify,
    visibility: SessionVisibility,
}

enum TakeState {
    Ready(Box<PooledSlot>),
    Pending(CancellationToken),
    Unavailable,
}

struct WarmState {
    key: PoolKey,
    cancellation: CancellationToken,
    published: bool,
}

/// Dropping a cancelled/finished warm task unregisters it even before setup.
pub(crate) struct WarmTask {
    pub id: Uuid,
    pub cancellation: CancellationToken,
    pool: Arc<AgentWarmPool>,
}

impl Drop for WarmTask {
    fn drop(&mut self) {
        let mut tasks = self.pool.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.remove(&self.id);
        let mut slots = self.pool.slots.lock().unwrap_or_else(|e| e.into_inner());
        slots.entries.retain(|_, (_, slot)| slot.task_id != self.id);
        self.pool.changed.notify_waiters();
    }
}

impl Default for AgentWarmPool {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentWarmPool {
    pub fn new() -> Self {
        Self {
            slots: Mutex::new(SlotMap::default()),
            tasks: Mutex::new(HashMap::new()),
            available_commands: Mutex::new(HashMap::new()),
            available_command_specs: Mutex::new(HashMap::new()),
            passive_context_by_session: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            changed: Notify::new(),
            visibility: SessionVisibility::open_default(),
        }
    }

    /// Record the latest normalized ACP `available_commands` set for `(agent, cwd, remote)`.
    pub(crate) fn record_available_commands(&self, scope: CommandScopeKey, names: HashSet<String>) {
        let mut cache = self
            .available_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.insert(scope, names);
    }

    /// Record the latest full ACP slash-command metadata for `(agent, cwd, remote)`
    /// so warm-slot reuse can immediately replay the complete `/` menu to the UI.
    pub(crate) fn record_available_command_specs(
        &self,
        scope: CommandScopeKey,
        commands: Vec<crate::models::AgentCommand>,
    ) {
        let mut cache = self
            .available_command_specs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.insert(scope, commands);
    }

    /// Look up the latest normalized ACP `available_commands` set for `(agent, cwd, remote)`.
    pub(crate) fn available_commands(&self, scope: &CommandScopeKey) -> HashSet<String> {
        let cache = self
            .available_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.get(scope).cloned().unwrap_or_default()
    }

    /// Look up cached full ACP slash-command specs for `(agent, cwd, remote)`.
    pub(crate) fn available_command_specs(
        &self,
        scope: &CommandScopeKey,
    ) -> Option<Vec<crate::models::AgentCommand>> {
        let cache = self
            .available_command_specs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.get(scope).cloned()
    }

    /// Look up the last passive background source sent on `(agent_id, session_id)`.
    /// Returns `None` when no turn has been recorded for this session in memory.
    pub(crate) fn last_passive_context(
        &self,
        agent_id: &str,
        session_id: &str,
    ) -> Option<Option<String>> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return None;
        }
        let cache = self
            .passive_context_by_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache
            .get(&(agent_id.to_string(), session_id.to_string()))
            .cloned()
    }

    /// Record the active passive background source delivered on `(agent_id, session_id)`.
    pub(crate) fn record_passive_context(
        &self,
        agent_id: &str,
        session_id: &str,
        passive: Option<String>,
    ) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let key = (agent_id.to_string(), session_id.to_string());
        let mut cache = self
            .passive_context_by_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.len() >= MAX_PASSIVE_CONTEXT_ENTRIES && !cache.contains_key(&key) {
            if let Some(evict_key) = cache.keys().next().cloned() {
                cache.remove(&evict_key);
            }
        }
        cache.insert(key, passive);
    }

    /// Forget cached passive background state for `(agent_id, session_id)` (e.g.
    /// after `/compact` or session deletion) so the next turn re-announces it.
    pub(crate) fn clear_passive_context(&self, agent_id: &str, session_id: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let mut cache = self
            .passive_context_by_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.remove(&(agent_id.to_string(), session_id.to_string()));
    }

    /// Hide a warm session until a user prompt is delivered on it.
    pub(crate) fn track_unprompted(&self, session_id: &str) {
        self.visibility.track_unprompted(session_id);
    }

    /// The session received a prompt, or `session/delete` removed it.
    pub(crate) fn forget_unprompted(&self, session_id: &str) {
        self.visibility.forget_unprompted(session_id);
    }

    pub(crate) fn hide_workflow(&self, scope: &CommandScopeKey, session_id: &str) {
        self.visibility.hide_workflow(scope, session_id);
    }

    /// Hide `session_id` from later `session/list` results.
    pub(crate) fn dismiss_session(&self, session_id: &str) {
        self.visibility.dismiss_session(session_id);
    }

    pub(crate) fn hidden_sessions(
        &self,
        scope: &CommandScopeKey,
    ) -> impl Fn(&str, &std::path::Path) -> bool + '_ {
        self.visibility.hidden_sessions(scope)
    }

    /// Stop an idle warm slot bound to a session the user just deleted.
    /// A slot borrowed by a running turn is not in the map; [`Self::release`]
    /// drops it once that turn ends, because the id is already dismissed.
    pub(crate) fn drop_session(&self, agent_id: &str, session_id: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        self.clear_passive_context(agent_id, session_id);
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let matches = slots
            .entries
            .get(agent_id)
            .is_some_and(|(_, slot)| slot.acp_session_id.to_string() == session_id);
        if !matches {
            return;
        }
        if let Some((_, (_, slot))) = slots.entries.remove_entry(agent_id) {
            slot.stop();
        }
        self.changed.notify_waiters();
    }

    /// Release an idle warm slot when it holds `session_id` open on an agent
    /// that advertises `sessionCapabilities.close`.
    ///
    /// Called before `AgentQueryPool` replays `session_id` via `session/load`
    /// or before a cold-path run resumes `session_id` on a separate process,
    /// so the new process does not collide with the warm process's exclusive
    /// writer lock (e.g. Codex's `thread_active_writer`). Idle slots bound to
    /// other sessions or agents without `session/close` stay pooled untouched.
    pub(crate) async fn release_idle_session(&self, agent_id: &str, session_id: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let slot = {
            let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            let matches = slots.entries.get(agent_id).is_some_and(|(_, slot)| {
                slot.supports_close && slot.acp_session_id.to_string() == session_id
            });
            if matches {
                slots
                    .entries
                    .remove_entry(agent_id)
                    .map(|(_, (_, slot))| slot)
            } else {
                None
            }
        };
        if let Some(slot) = slot {
            self.changed.notify_waiters();
            close_acp_session_best_effort(
                &slot.connection,
                agent_id,
                &slot.acp_session_id,
                slot.supports_close,
            )
            .await;
            slot.stop();
        }
    }

    pub(crate) fn start_warm(self: &Arc<Self>, key: &PoolKey) -> WarmTask {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        // Retire idle connections for the previous selection. Taken slots may
        // still serve a prompt, so leave them alone until released/idle.
        slots.entries.retain(|_, (old_key, slot)| {
            if old_key == key {
                return true;
            }
            slot.stop();
            false
        });
        for task in tasks.values() {
            if !task.published {
                task.cancellation.cancel();
            }
        }
        let cancellation = CancellationToken::new();
        if self.closed.load(Ordering::SeqCst) {
            cancellation.cancel();
        }
        let id = Uuid::new_v4();
        tasks.insert(
            id,
            WarmState {
                key: key.clone(),
                cancellation: cancellation.clone(),
                published: false,
            },
        );
        self.changed.notify_waiters();
        WarmTask {
            id,
            cancellation,
            pool: self.clone(),
        }
    }

    pub(crate) fn retire_idle(&self, key: &PoolKey) {
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        for task in tasks.values() {
            if !task.published && task.key != *key {
                task.cancellation.cancel();
            }
        }
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        slots.entries.retain(|_, (old_key, slot)| {
            if old_key == key {
                return true;
            }
            slot.stop();
            false
        });
        self.changed.notify_waiters();
    }

    /// Drop every warm connection for one agent (queued setups and idle
    /// slots). The next turn cold-starts a fresh process, so changes that only
    /// apply at agent startup — such as granting project trust — take effect.
    /// Slots currently borrowed by a running turn are not in the map; they
    /// still finish that turn.
    pub fn discard_agent(&self, agent_id: &str) {
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let mut cancelled = 0;
        for task in tasks.values() {
            if task.key.agent_id == agent_id {
                task.cancellation.cancel();
                cancelled += 1;
            }
        }
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let mut dropped = 0;
        slots.entries.retain(|_, (key, slot)| {
            if key.agent_id == agent_id {
                slot.stop();
                dropped += 1;
                false
            } else {
                true
            }
        });
        drop(slots);
        drop(tasks);
        self.available_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|scope, _| scope.agent_id != agent_id);
        self.available_command_specs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|scope, _| scope.agent_id != agent_id);
        self.passive_context_by_session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(aid, _), _| aid != agent_id);
        if dropped > 0 || cancelled > 0 {
            log::debug!(
                target: "agentero::agent",
                "agent={agent_id} discarded warm connections slots={dropped} pending={cancelled}"
            );
        }
        self.changed.notify_waiters();
    }

    pub fn shutdown(&self) {
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        self.closed.store(true, Ordering::SeqCst);
        for task in tasks.values() {
            task.cancellation.cancel();
        }
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        for (_, (_, slot)) in slots.entries.drain() {
            slot.stop();
        }
        self.available_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.available_command_specs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.passive_context_by_session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.changed.notify_waiters();
    }

    /// Insert a freshly set-up slot, tearing down any previous slot for the
    /// same agent, and log the replacement.
    pub(crate) fn publish(&self, slot: PooledSlot) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(task) = tasks.get_mut(&slot.task_id) {
            task.published = true;
        }
        let displaced = self.slots.lock().ok().and_then(|mut slots| {
            if self.closed.load(Ordering::SeqCst) || slot.cancellation.is_cancelled() {
                slot.stop();
                return None;
            }
            slots.insert(slot.key.clone(), slot)
        });
        self.changed.notify_waiters();
        if let Some((key, old)) = displaced {
            log::debug!(
                target: "agentero::agent",
                "agent={} warm pool replaced slot cwd={} remote={:?}",
                key.agent_id,
                key.cwd.display(),
                key.remote_tag
            );
            old.stop();
        }
    }

    /// Take a matching slot, waiting only while a matching setup can publish.
    /// Subscribe before inspecting state so publication cannot lose a wakeup.
    pub(crate) async fn take(&self, key: &PoolKey) -> Option<PooledSlot> {
        let deadline = tokio::time::Instant::now() + POOL_TAKE_WAIT;
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            match self.take_state(key) {
                TakeState::Ready(slot) => return Some(*slot),
                TakeState::Unavailable => return None,
                TakeState::Pending(cancellation) => {
                    tokio::select! {
                        _ = &mut changed => {},
                        _ = cancellation.cancelled() => {},
                        _ = tokio::time::sleep_until(deadline) => return None,
                    }
                }
            }
        }
    }

    fn take_state(&self, key: &PoolKey) -> TakeState {
        // Match publish's lock order. Checking the ready slot and pending task
        // together prevents a publication between those checks looking absent.
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::SeqCst) {
            return TakeState::Unavailable;
        }
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((slot_key, slot)) = slots.remove_matching(key) {
            if slot.is_alive() && !slot.cancellation.is_cancelled() {
                return TakeState::Ready(Box::new(slot));
            }
            log::debug!(
                target: "agentero::agent",
                "agent={} warm slot dead (EOF); cold fallback",
                slot_key.agent_id
            );
            slot.stop();
        }
        tasks
            .values()
            .find(|task| task.key == *key && !task.published && !task.cancellation.is_cancelled())
            .map(|task| TakeState::Pending(task.cancellation.clone()))
            .unwrap_or(TakeState::Unavailable)
    }

    /// Return a slot after a finished turn; a dead or displaced connection is
    /// torn down instead of pooled again.
    pub(crate) fn release(&self, slot: PooledSlot) {
        // A child inherits its environment once. Never reactivate a spent token.
        if slot.turn_env.is_some() {
            slot.stop();
            return;
        }
        if self
            .visibility
            .contains_dismissed(&slot.acp_session_id.to_string())
        {
            slot.stop();
            return;
        }
        slot.activity.send_if_modified(|v| {
            *v += 1;
            true
        });
        if !slot.is_alive()
            || self.closed.load(Ordering::SeqCst)
            || slot.cancellation.is_cancelled()
        {
            slot.stop();
            return;
        }
        self.publish(slot);
    }

    /// Tear a slot's process down (run error paths). The slot is already out
    /// of the map (it was taken), so this only signals the keepalive loop.
    pub(crate) fn evict(&self, slot: &PooledSlot) {
        slot.stop();
    }

    /// Cached `(models, usage)` from a healthy matching slot — lets a Chat
    /// reopen skip a fresh warm spawn entirely.
    pub(crate) fn snapshot_warm_result(
        &self,
        key: &PoolKey,
        runtime_session_id: &str,
    ) -> Option<WarmSnapshot> {
        let slots = self.slots.lock().ok()?;
        let slot = slots.get_matching(key)?;
        if !slot.is_alive() {
            return None;
        }
        let models = slot.config.models(runtime_session_id);
        let usage = *slot.usage.lock().ok()?;
        Some((models, usage))
    }

    /// Cached ACP session config options from a healthy matching slot so a
    /// warm reuse can re-emit effort and fast-mode state alongside models.
    pub(crate) fn snapshot_config_options(
        &self,
        key: &PoolKey,
    ) -> Option<Vec<agent_client_protocol::v1::schema::SessionConfigOption>> {
        let slots = self.slots.lock().ok()?;
        let slot = slots.get_matching(key)?;
        if !slot.is_alive() {
            return None;
        }
        Some(slot.config.options())
    }
}

#[cfg(test)]
mod slot_map_tests {
    use super::{pool_key, SlotMap};
    use std::path::PathBuf;

    fn key(agent: &str, cwd: &str) -> super::PoolKey {
        super::PoolKey {
            agent_id: agent.to_string(),
            cwd: PathBuf::from(cwd),
            remote_tag: None,
            variant: None,
            system_prompt_hash: None,
        }
    }

    #[test]
    fn take_requires_full_key_match() {
        let mut map: SlotMap<u8> = SlotMap::default();
        map.insert(key("codex", "/vault-a"), 1);
        // Same agent, different cwd → miss, and the slot stays pooled.
        assert!(map.remove_matching(&key("codex", "/vault-b")).is_none());
        // Exact key → hit.
        assert_eq!(
            map.remove_matching(&key("codex", "/vault-a")),
            Some((key("codex", "/vault-a"), 1))
        );
        // Pooled slot survived the mismatched take attempt.
        assert!(map.remove_matching(&key("codex", "/vault-b")).is_none());
    }

    #[test]
    fn startup_variant_distinguishes_keys() {
        let mut map: SlotMap<u8> = SlotMap::default();
        let mut untrusted = key("pi", "/vault");
        untrusted.variant = Some("pi-trust:untrusted".to_string());
        map.insert(untrusted.clone(), 1);

        // Trust changed since the warm connection was created: miss, but keep
        // the old slot available (it is still a valid process for its state).
        let mut trusted = key("pi", "/vault");
        trusted.variant = Some("pi-trust:trusted".to_string());
        assert!(map.remove_matching(&trusted).is_none());
        assert_eq!(map.get_matching(&untrusted), Some(&1));
        // The matching variant is still reusable.
        assert_eq!(map.remove_matching(&untrusted), Some((untrusted, 1)));
    }

    #[test]
    fn insert_displaces_previous_slot() {
        let mut map: SlotMap<u8> = SlotMap::default();
        assert!(map.insert(key("codex", "/vault"), 1).is_none());
        assert_eq!(
            map.insert(key("codex", "/vault"), 2),
            Some((key("codex", "/vault"), 1))
        );
        assert_eq!(map.get_matching(&key("codex", "/vault")), Some(&2));
    }

    #[test]
    fn snapshot_misses_on_missing_or_mismatched_key() {
        let mut map: SlotMap<u8> = SlotMap::default();
        assert_eq!(map.get_matching(&key("codex", "/vault")), None);
        map.insert(key("codex", "/vault"), 7);
        assert_eq!(map.get_matching(&key("codex", "/vault")), Some(&7));
        assert_eq!(map.get_matching(&key("grok", "/vault")), None);
    }

    #[test]
    fn system_prompt_hash_invalidates_mismatched_warm_slot() {
        let mut map: SlotMap<u8> = SlotMap::default();
        let mut free_en = key("codex", "/vault");
        free_en.system_prompt_hash = Some("hash-free-en".to_string());
        map.insert(free_en.clone(), 1);

        // Changing response_language, personal_prompt, or workflow produces a
        // different fingerprint and must never reuse the warm slot.
        let mut free_zh = key("codex", "/vault");
        free_zh.system_prompt_hash = Some("hash-free-zh".to_string());
        assert!(map.remove_matching(&free_zh).is_none());

        // Closed workflows (`translate`) carry `None` and also miss warm chat slots.
        let translate = key("codex", "/vault");
        assert!(map.remove_matching(&translate).is_none());

        // Matching fingerprint still hits.
        assert_eq!(map.remove_matching(&free_en), Some((free_en, 1)));
    }

    #[test]
    fn remote_tag_distinguishes_keys() {
        let mut local = pool_key("codex", PathBuf::from("/vault"), None, None, None);
        assert!(local.remote_tag.is_none());
        local.remote_tag = Some("sim:host".to_string());
        let mut other = pool_key("codex", PathBuf::from("/vault"), None, None, None);
        other.remote_tag = Some("host".to_string());
        assert_ne!(local, other);
    }

    #[test]
    fn replacing_pending_warm_cancels_previous_setup() {
        let pool = std::sync::Arc::new(super::AgentWarmPool::new());
        let first = pool.start_warm(&key("codex", "/vault-a"));
        let second = pool.start_warm(&key("grok", "/vault-b"));
        assert!(first.cancellation.is_cancelled());
        assert!(!second.cancellation.is_cancelled());
        drop(first);
        assert_eq!(pool.tasks.lock().unwrap().len(), 1);
    }

    #[test]
    fn switching_selection_preserves_taken_connection() {
        let pool = std::sync::Arc::new(super::AgentWarmPool::new());
        let active = pool.start_warm(&key("codex", "/vault-a"));
        // Published + absent from the idle map represents a taken connection.
        pool.tasks
            .lock()
            .unwrap()
            .get_mut(&active.id)
            .unwrap()
            .published = true;
        let next = pool.start_warm(&key("grok", "/vault-b"));
        assert!(!active.cancellation.is_cancelled());
        pool.shutdown();
        assert!(active.cancellation.is_cancelled());
        assert!(next.cancellation.is_cancelled());
    }

    #[test]
    fn shutdown_cancels_pending_and_rejects_late_setups() {
        let pool = std::sync::Arc::new(super::AgentWarmPool::new());
        let pending = pool.start_warm(&key("codex", "/vault-a"));
        pool.shutdown();
        pool.shutdown();
        assert!(pending.cancellation.is_cancelled());
        let late = pool.start_warm(&key("codex", "/vault-b"));
        assert!(late.cancellation.is_cancelled());
    }

    #[tokio::test(start_paused = true)]
    async fn absent_mismatched_and_taken_setups_do_not_delay_cold_start() {
        let pool = std::sync::Arc::new(super::AgentWarmPool::new());
        let wanted = key("codex", "/vault-a");
        let start = tokio::time::Instant::now();
        assert!(pool.take(&wanted).await.is_none());
        let other = pool.start_warm(&key("codex", "/vault-b"));
        assert!(pool.take(&wanted).await.is_none());
        drop(other);
        let taken = pool.start_warm(&wanted);
        pool.tasks
            .lock()
            .unwrap()
            .get_mut(&taken.id)
            .unwrap()
            .published = true;
        assert!(pool.take(&wanted).await.is_none());
        assert_eq!(tokio::time::Instant::now(), start);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_cancelled_and_closed_setups_wake_waiters_immediately() {
        for outcome in ["drop", "cancel", "close"] {
            let pool = std::sync::Arc::new(super::AgentWarmPool::new());
            let wanted = key("codex", "/vault-a");
            let warm = pool.start_warm(&wanted);
            let start = tokio::time::Instant::now();
            let waiter_pool = pool.clone();
            let waiter = tokio::spawn(async move { waiter_pool.take(&wanted).await });
            tokio::task::yield_now().await;
            assert!(!waiter.is_finished());
            match outcome {
                "drop" => drop(warm),
                "cancel" => warm.cancellation.cancel(),
                _ => pool.shutdown(),
            }
            assert!(waiter.await.unwrap().is_none());
            assert_eq!(tokio::time::Instant::now(), start, "{outcome}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn only_live_matching_setups_use_the_wait_budget() {
        let pool = std::sync::Arc::new(super::AgentWarmPool::new());
        let wanted = key("codex", "/vault-a");
        let _warm = pool.start_warm(&wanted);
        let start = tokio::time::Instant::now();
        assert!(pool.take(&wanted).await.is_none());
        assert_eq!(start.elapsed(), super::POOL_TAKE_WAIT);
    }

    #[tokio::test(start_paused = true)]
    async fn publication_wakes_all_waiters_but_only_one_can_claim_the_slot() {
        agent_client_protocol::Client
            .v1()
            .connect_with(agent_client_protocol::Agent.v1(), async |connection| {
                let pool = std::sync::Arc::new(super::AgentWarmPool::new());
                let wanted = key("codex", "/vault-a");
                let warm = pool.start_warm(&wanted);
                let start = tokio::time::Instant::now();
                let mut waiters = Vec::new();
                for _ in 0..8 {
                    let pool = pool.clone();
                    let wanted = wanted.clone();
                    waiters.push(tokio::spawn(async move { pool.take(&wanted).await }));
                }
                tokio::task::yield_now().await;
                let (end, _end_rx) = tokio::sync::watch::channel(false);
                let (activity, _activity_rx) = tokio::sync::watch::channel(0);
                pool.publish(super::PooledSlot {
                    task_id: warm.id,
                    turn_env: None,
                    cancellation: warm.cancellation.clone(),
                    key: wanted,
                    connection,
                    acp_session_id: "warm-session".into(),
                    config: std::sync::Arc::new(super::SessionConfigState::new("codex")),
                    can_resume: false,
                    can_load: false,
                    terminals: std::sync::Arc::new(tokio::sync::Mutex::new(
                        super::AcpTerminalManager::new(),
                    )),
                    registry: crate::session::handlers::new_registry(),
                    end,
                    activity,
                    used: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    supports_close: false,
                    supports_delete: false,
                    supports_system_prompt: false,
                    supports_steering: false,
                    usage: Default::default(),
                });
                let mut claims = 0;
                for waiter in waiters {
                    claims += usize::from(waiter.await.unwrap().is_some());
                }
                assert_eq!(claims, 1);
                assert_eq!(tokio::time::Instant::now(), start);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn release_idle_session_closes_and_retires_matching_slot_only() {
        use agent_client_protocol::v1::schema::{CloseSessionRequest, CloseSessionResponse};
        use agent_client_protocol::{Agent, Client};
        use std::sync::{Arc, Mutex};

        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = closed.clone();
        let agent = Agent.v1().on_receive_request(
            async move |request: CloseSessionRequest, responder, _connection| {
                recorded
                    .lock()
                    .unwrap()
                    .push(request.session_id.to_string());
                responder.respond(CloseSessionResponse::new())?;
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        );

        Client
            .v1()
            .connect_with(agent, async |connection| {
                let pool = Arc::new(super::AgentWarmPool::new());
                let make_slot = |agent_id: &str, session_id: &str, supports_close: bool| {
                    let wanted = key(agent_id, "/vault");
                    let warm = pool.start_warm(&wanted);
                    let (end, _end_rx) = tokio::sync::watch::channel(false);
                    let (activity, _activity_rx) = tokio::sync::watch::channel(0);
                    let slot = super::PooledSlot {
                        task_id: warm.id,
                        turn_env: None,
                        cancellation: warm.cancellation.clone(),
                        key: wanted.clone(),
                        connection: connection.clone(),
                        acp_session_id: super::SessionId::new(session_id),
                        config: Arc::new(super::SessionConfigState::new(agent_id)),
                        can_resume: true,
                        can_load: true,
                        terminals: Arc::new(tokio::sync::Mutex::new(
                            super::AcpTerminalManager::new(),
                        )),
                        registry: crate::session::handlers::new_registry(),
                        end,
                        activity,
                        used: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                        supports_close,
                        supports_delete: false,
                        supports_system_prompt: false,
                        supports_steering: false,
                        usage: Default::default(),
                    };
                    (warm, wanted, slot)
                };

                // Without `supports_close`, the idle slot stays pooled untouched.
                let (_warm_no_close, key_no_close, slot_no_close) =
                    make_slot("claude", "sess-a", false);
                pool.publish(slot_no_close);
                pool.release_idle_session("claude", "sess-a").await;
                assert!(pool.take(&key_no_close).await.is_some());

                // Mismatched session id leaves the slot pooled; matching id closes and retires it.
                let (warm_close, key_close, slot_close) = make_slot("codex", "sess-b", true);
                pool.publish(slot_close);
                pool.release_idle_session("codex", "sess-other").await;
                assert!(!warm_close.cancellation.is_cancelled());

                pool.release_idle_session("codex", "sess-b").await;
                assert!(warm_close.cancellation.is_cancelled());
                assert!(pool.take(&key_close).await.is_none());
                Ok(())
            })
            .await
            .unwrap();

        assert_eq!(*closed.lock().unwrap(), vec!["sess-b".to_string()]);
    }

    #[test]
    fn available_commands_cache_is_scoped_by_agent_and_cwd() {
        use std::collections::HashSet;
        use std::path::Path;

        let pool = super::AgentWarmPool::new();
        let vault_a = super::command_scope_key("codex", Path::new("/vault-a"), None);
        let vault_b = super::command_scope_key("codex", Path::new("/vault-b"), None);
        let claude_a = super::command_scope_key("claude", Path::new("/vault-a"), None);

        assert!(pool.available_commands(&vault_a).is_empty());

        pool.record_available_commands(
            vault_a.clone(),
            HashSet::from(["paper-reader".to_string(), "summary".to_string()]),
        );
        assert!(pool.available_commands(&vault_a).contains("paper-reader"));
        assert!(pool.available_commands(&vault_b).is_empty());
        assert!(pool.available_commands(&claude_a).is_empty());

        // Subsequent update replaces the scope's command set.
        pool.record_available_commands(vault_a.clone(), HashSet::from(["only-new".to_string()]));
        assert!(!pool.available_commands(&vault_a).contains("paper-reader"));
        assert!(pool.available_commands(&vault_a).contains("only-new"));

        // Discarding an agent clears its cached commands without touching other agents.
        pool.record_available_commands(claude_a.clone(), HashSet::from(["paper-reader".into()]));
        pool.discard_agent("codex");
        assert!(pool.available_commands(&vault_a).is_empty());
        assert!(pool.available_commands(&claude_a).contains("paper-reader"));
    }

    #[test]
    fn passive_context_cache_tracks_session_and_resets_on_drop_and_discard() {
        let pool = super::AgentWarmPool::new();
        assert_eq!(pool.last_passive_context("codex", "s1"), None);

        pool.record_passive_context("codex", "s1", Some("notes/a.md".into()));
        pool.record_passive_context("codex", "s2", None);
        pool.record_passive_context("claude", "s1", Some("notes/b.md".into()));

        assert_eq!(
            pool.last_passive_context("codex", "s1"),
            Some(Some("notes/a.md".into()))
        );
        assert_eq!(pool.last_passive_context("codex", "s2"), Some(None));
        assert_eq!(
            pool.last_passive_context("claude", "s1"),
            Some(Some("notes/b.md".into()))
        );

        // Dropping a session clears its tracked passive state.
        pool.drop_session("codex", "s1");
        assert_eq!(pool.last_passive_context("codex", "s1"), None);
        assert_eq!(pool.last_passive_context("codex", "s2"), Some(None));

        // Discarding an agent clears only that agent's sessions.
        pool.discard_agent("codex");
        assert_eq!(pool.last_passive_context("codex", "s2"), None);
        assert_eq!(
            pool.last_passive_context("claude", "s1"),
            Some(Some("notes/b.md".into()))
        );
    }
}
