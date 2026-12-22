//! Interactive ACP gates: permission, elicitation, and Grok ask-user.
//!
//! In `ask` mode the Host does not auto-decide ACP permission requests. Instead
//! it forwards the request to the frontend (`agent:permission-request`), awaits
//! the user's choice via `agent_respond_permission`, and only then replies to the
//! agent. A timeout falls back to cancelling the request.
//!
//! Codex Plan-mode `request_user_input` is bridged by codex-acp as form
//! elicitation. The Host must advertise `clientCapabilities.elicitation.form`
//! and answer `elicitation/create` or the adapter returns empty answers.

use crate::models::ElicitationFieldValue;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

/// Frontend → Host answer for a pending permission request.
/// `Some(option_id)` selects that option; `None` cancels the request.
pub type PermissionAnswer = Option<String>;

/// User decision for a pending elicitation.
#[derive(Debug, Clone)]
pub enum ElicitationAnswer {
    /// Accept with scalar or multi-select field values.
    Accept(BTreeMap<String, ElicitationFieldValue>),
    Decline,
    Cancel,
}

/// User decision for a pending Grok ask-user request.
#[derive(Debug, Clone)]
pub enum AskUserAnswer {
    /// Accepted: one answer string per question (multi-select joined with ", ").
    Accepted {
        answers: Vec<String>,
    },
    Cancelled,
}

use crate::host::AgentWindowEvent;
use crate::runtime::events::AgentEventEmitter;
use std::sync::RwLock;

pub type PermissionGate = InteractionGate<PermissionAnswer>;
pub type ElicitationGate = InteractionGate<ElicitationAnswer>;
pub type AskUserGate = InteractionGate<AskUserAnswer>;

struct Pending<A> {
    tx: oneshot::Sender<A>,
    owner: Arc<RwLock<String>>,
    session: String,
    event: AgentWindowEvent,
    identity: Arc<()>,
}

#[derive(Clone)]
pub struct InteractionGate<A> {
    pending: Arc<Mutex<HashMap<String, Pending<A>>>>,
}

impl<A> Default for InteractionGate<A> {
    fn default() -> Self {
        Self {
            pending: Arc::default(),
        }
    }
}

// This guard is captured before the first poll. Dropping an unpolled future
// (or timing out during a turn) must also release its sender.
struct Registration<'a, A> {
    gate: &'a InteractionGate<A>,
    id: String,
    identity: Arc<()>,
}

impl<A> Drop for Registration<'_, A> {
    fn drop(&mut self) {
        let mut table = self.gate.pending.lock().unwrap_or_else(|e| e.into_inner());
        if table
            .get(&self.id)
            .is_some_and(|entry| Arc::ptr_eq(&entry.identity, &self.identity))
        {
            table.remove(&self.id);
        }
    }
}

impl<A> InteractionGate<A> {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn register(
        &self,
        app: &AgentEventEmitter,
        id: &str,
        session: &str,
        event: AgentWindowEvent,
    ) -> impl std::future::Future<Output = Result<A, oneshot::error::RecvError>> + '_ {
        let (tx, rx) = oneshot::channel();
        let guard = Registration {
            gate: self,
            id: id.to_owned(),
            identity: Arc::new(()),
        };
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                id.to_owned(),
                Pending {
                    tx,
                    owner: app.window_binding(),
                    session: session.to_owned(),
                    event: event.clone(),
                    identity: guard.identity.clone(),
                },
            );
        app.emit(event);
        async move {
            let _guard = guard;
            rx.await
        }
    }

    pub fn resolve(&self, id: &str, answer: A, caller: Option<&str>) -> bool {
        let mut table = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = table.get(id) else {
            return false;
        };
        let binding = entry.owner.clone();
        let owner = binding.read().unwrap_or_else(|e| e.into_inner());
        if caller.is_some_and(|label| label != owner.as_str()) {
            return false;
        }
        table
            .remove(id)
            .is_some_and(|entry| entry.tx.send(answer).is_ok())
    }

    pub fn pending_for(&self, label: &str, sessions: &[String]) -> Vec<AgentWindowEvent> {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|request| {
                sessions.contains(&request.session)
                    && *request.owner.read().unwrap_or_else(|e| e.into_inner()) == label
            })
            .map(|request| request.event.clone())
            .collect()
    }
}
