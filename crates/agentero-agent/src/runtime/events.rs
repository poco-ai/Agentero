use crate::host::{AgentHost, AgentWindowEvent};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};

type RunWindows = HashMap<String, Weak<RwLock<String>>>;

fn run_windows() -> &'static Mutex<RunWindows> {
    static SLOTS: OnceLock<Mutex<RunWindows>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_slots() -> std::sync::MutexGuard<'static, RunWindows> {
    run_windows().lock().unwrap_or_else(|err| err.into_inner())
}

fn run_window(session_id: &str, label: impl Into<String>) -> Arc<RwLock<String>> {
    let binding = Arc::new(RwLock::new(label.into()));
    let mut slots = lock_slots();
    slots.retain(|_, slot| slot.strong_count() > 0);
    slots.insert(session_id.to_owned(), Arc::downgrade(&binding));
    binding
}

fn read_label(slot: &RwLock<String>) -> String {
    slot.read().unwrap_or_else(|err| err.into_inner()).clone()
}

fn retire_run_window(binding: &Arc<RwLock<String>>) {
    lock_slots().retain(|_, slot| slot.as_ptr() != Arc::as_ptr(binding));
}

pub fn rebind_agent_event_window(from: &str, to: &str, session_ids: &[String]) -> bool {
    if from.is_empty() || to.is_empty() || from == to || session_ids.is_empty() {
        return false;
    }
    // Keep the registry locked through both phases. Terminal events retire
    // their binding under this same lock before choosing a destination.
    let slots = lock_slots();
    let mut bindings = Vec::with_capacity(session_ids.len());
    for id in session_ids {
        let Some(slot) = slots.get(id).and_then(Weak::upgrade) else {
            return false;
        };
        if read_label(&slot) != from {
            return false;
        }
        bindings.push(slot);
    }
    for slot in bindings {
        *slot.write().unwrap_or_else(|err| err.into_inner()) = to.to_owned();
    }
    true
}

#[derive(Clone)]
pub struct AgentEventEmitter {
    host: Arc<dyn AgentHost>,
    window_label: Arc<RwLock<String>>,
    pub(crate) background: bool,
}

impl AgentEventEmitter {
    pub fn new(host: Arc<dyn AgentHost>, window_label: impl Into<String>) -> Self {
        Self {
            host,
            window_label: Arc::new(RwLock::new(window_label.into())),
            background: false,
        }
    }

    pub fn for_run(
        host: Arc<dyn AgentHost>,
        window_label: impl Into<String>,
        session_id: &str,
    ) -> Self {
        Self {
            host,
            window_label: run_window(session_id, window_label),
            background: false,
        }
    }

    pub(crate) fn window_binding(&self) -> Arc<RwLock<String>> {
        self.window_label.clone()
    }

    pub fn window_label(&self) -> String {
        read_label(&self.window_label)
    }

    pub fn host(&self) -> &Arc<dyn AgentHost> {
        &self.host
    }

    pub fn emit(&self, event: AgentWindowEvent) {
        // These update the window's composer by agent id, not by session.
        // A background session can have a different model or command set.
        if self.background
            && matches!(
                event,
                AgentWindowEvent::Models(_)
                    | AgentWindowEvent::Effort(_)
                    | AgentWindowEvent::FastMode(_)
                    | AgentWindowEvent::Commands(_)
            )
        {
            return;
        }
        if event.is_terminal() {
            retire_run_window(&self.window_label);
        }
        let label = self.window_label();
        self.host.emit_window_event(&label, event);
    }
}

#[cfg(test)]
mod tests {
    use super::{rebind_agent_event_window, retire_run_window, run_window};

    #[test]
    fn rebind_updates_only_handed_off_sessions() {
        let from = "handoff-test-source-slot";
        let to = "handoff-test-feature-agent";
        let first = run_window("handoff-first", from);
        let second = run_window("handoff-second", from);
        let finished = run_window("handoff-finished", from);
        retire_run_window(&finished);
        assert!(!rebind_agent_event_window(
            from,
            to,
            &["handoff-first".into(), "handoff-finished".into()]
        ));
        assert_eq!(first.read().unwrap().as_str(), from);
        assert!(rebind_agent_event_window(
            from,
            to,
            &["handoff-first".into()]
        ));
        assert_eq!(first.read().unwrap().as_str(), to);
        assert_eq!(second.read().unwrap().as_str(), from);
        assert_eq!(
            run_window("handoff-future", from).read().unwrap().as_str(),
            from
        );
    }

    #[test]
    fn rebind_leaves_other_windows_and_refuses_a_noop() {
        let other = "handoff-test-unrelated-window";
        let slot = run_window("handoff-unrelated", other);
        let ids = ["handoff-unrelated".into()];
        assert!(!rebind_agent_event_window(other, other, &ids));
        assert!(!rebind_agent_event_window("", "feature-agent", &ids));
        assert!(!rebind_agent_event_window(
            "wrong-window",
            "feature-agent",
            &ids
        ));
        assert_eq!(slot.read().unwrap().as_str(), other);
    }
}
