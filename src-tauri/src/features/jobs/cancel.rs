//! Unified cooperative cancellation token registry for running jobs and
//! standalone async commands (e.g. remote layout analysis).

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use tokio_util::sync::CancellationToken;

/// Cancel tokens of running jobs indexed by the cooperative-polling task id
/// (the job's own id, or its explicit `task_id` override). Host command chains
/// poll [`is_task_cancelled`] directly, and the app assembly installs the same
/// lookup as the `agentero_core::cancel` probe so deep core code (pdf parse
/// engines, asset downloaders, citing scans) sees job cancellation too.
/// A renderer proxy can exit before its native command. Both hold the
/// registration, so the signal remains discoverable until the last exit.
static TASK_CANCEL_TOKENS: LazyLock<Mutex<HashMap<String, Weak<TaskCancelRegistration>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn task_cancel_token(task_id: &str) -> Option<Arc<TaskCancelRegistration>> {
    TASK_CANCEL_TOKENS.lock().ok()?.get(task_id)?.upgrade()
}

pub fn is_task_cancelled(task_id: &str) -> bool {
    task_cancel_token(task_id).is_some_and(|registration| registration.is_cancelled())
}

/// Signal cancellation for a registered task id. Returns `true` if a live
/// registration was found and cancelled, `false` if unknown or already settled.
pub fn cancel_task(task_id: &str) -> bool {
    let Some(registration) = task_cancel_token(task_id) else {
        return false;
    };
    registration.cancel();
    true
}

#[derive(Debug)]
pub(crate) struct TaskCancelRegistration {
    task_id: String,
    token: CancellationToken,
}

impl TaskCancelRegistration {
    pub(crate) fn new(task_id: &str, token: &CancellationToken) -> Arc<Self> {
        let registration = Arc::new(Self {
            task_id: task_id.into(),
            token: token.clone(),
        });
        if let Ok(mut tokens) = TASK_CANCEL_TOKENS.lock() {
            tokens.insert(task_id.into(), Arc::downgrade(&registration));
        }
        registration
    }

    /// Create a fresh [`CancellationToken`] and register it under `task_id`.
    /// Dropping the returned `Arc` automatically removes the entry unless
    /// superseded by a newer registration with the same id.
    pub(crate) fn register(task_id: &str) -> Arc<Self> {
        let token = CancellationToken::new();
        Self::new(task_id, &token)
    }

    pub(crate) fn token(&self) -> &CancellationToken {
        &self.token
    }

    pub(crate) fn cancel(&self) {
        self.token.cancel();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }
}

impl Drop for TaskCancelRegistration {
    fn drop(&mut self) {
        if let Ok(mut tokens) = TASK_CANCEL_TOKENS.lock() {
            if tokens
                .get(&self.task_id)
                .is_some_and(|entry| std::ptr::eq(entry.as_ptr(), self))
            {
                tokens.remove(&self.task_id);
            }
        }
    }
}
