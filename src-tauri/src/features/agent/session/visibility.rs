//! Session visibility: which ACP sessions history listing must hide.
//!
//! Two persisted id sets with different owners:
//! - **unprompted** — a warm `session/new` id that never received a user
//!   prompt. `session/list` skips it so empty warm threads never surface in
//!   history. The file survives restart because some agents cannot
//!   `session/delete` their own empty session.
//! - **dismissed** — sessions the user removed from history. They stay hidden
//!   even when the agent cannot delete them.
//!
//! The warm pool holds a [`SessionVisibility`] and delegates its
//! `track/forget/dismiss` surface; the visibility rules live here, not in
//! the pool.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Cap per persisted id set: bounded files, oldest entries dropped.
const UNPROMPTED_SESSION_CAP: usize = 2000;

/// Warm `session/new` ids that have not had a user prompt delivered.
/// History listing skips them. The file survives restart so an agent that
/// cannot `session/delete` does not show the empty thread again.
/// Session ids persisted across restarts so `session/list` can skip them.
pub(super) struct PersistedSessionIds {
    ids: Mutex<Vec<String>>,
    path: PathBuf,
}

fn unprompted_sessions_path() -> PathBuf {
    crate::core::paths::agentero_data_dir().join("unprompted-acp-sessions.json")
}

fn dismissed_sessions_path() -> PathBuf {
    crate::core::paths::agentero_data_dir().join("dismissed-acp-sessions.json")
}

fn read_unprompted_ids(path: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(ids) = serde_json::from_str::<Vec<String>>(&text) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for id in ids {
        let id = id.trim().to_string();
        if id.is_empty() || out.iter().any(|existing| existing == &id) {
            continue;
        }
        out.push(id);
    }
    if out.len() > UNPROMPTED_SESSION_CAP {
        let overflow = out.len() - UNPROMPTED_SESSION_CAP;
        out.drain(0..overflow);
    }
    out
}

impl PersistedSessionIds {
    pub(super) fn open(path: PathBuf) -> Self {
        let ids = read_unprompted_ids(&path);
        Self {
            ids: Mutex::new(ids),
            path,
        }
    }

    fn persist(&self, ids: &[String]) {
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(body) = serde_json::to_vec(ids) {
            let _ = std::fs::write(&self.path, body);
        }
    }

    pub(super) fn track(&self, session_id: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let Ok(mut ids) = self.ids.lock() else {
            return;
        };
        if ids.iter().any(|id| id == session_id) {
            return;
        }
        ids.push(session_id.to_string());
        if ids.len() > UNPROMPTED_SESSION_CAP {
            let overflow = ids.len() - UNPROMPTED_SESSION_CAP;
            ids.drain(0..overflow);
        }
        self.persist(&ids);
    }

    pub(super) fn forget(&self, session_id: &str) {
        let Ok(mut ids) = self.ids.lock() else {
            return;
        };
        let before = ids.len();
        ids.retain(|id| id != session_id);
        if ids.len() != before {
            self.persist(&ids);
        }
    }

    pub(super) fn contains(&self, session_id: &str) -> bool {
        self.ids
            .lock()
            .map(|ids| ids.iter().any(|id| id == session_id))
            .unwrap_or(false)
    }

    fn snapshot(&self) -> HashSet<String> {
        self.ids
            .lock()
            .map(|ids| ids.iter().cloned().collect())
            .unwrap_or_default()
    }
}

/// The two persisted hidden-session sets behind the pool's visibility
/// surface: `track/forget` for unprompted warm sessions, `dismiss` for
/// user-removed ones.
pub(crate) struct SessionVisibility {
    unprompted: PersistedSessionIds,
    dismissed: PersistedSessionIds,
}

impl SessionVisibility {
    /// Open the default persisted sets under the Agentero data dir.
    pub(crate) fn open_default() -> Self {
        Self {
            unprompted: PersistedSessionIds::open(unprompted_sessions_path()),
            dismissed: PersistedSessionIds::open(dismissed_sessions_path()),
        }
    }

    /// Hide a warm session until a user prompt is delivered on it.
    pub(crate) fn track_unprompted(&self, session_id: &str) {
        self.unprompted.track(session_id);
    }

    /// The session received a prompt, or `session/delete` removed it.
    pub(crate) fn forget_unprompted(&self, session_id: &str) {
        self.unprompted.forget(session_id);
    }

    pub(crate) fn unprompted_ids(&self) -> HashSet<String> {
        self.unprompted.snapshot()
    }

    /// Hide `session_id` from later `session/list` results.
    pub(crate) fn dismiss_session(&self, session_id: &str) {
        self.dismissed.track(session_id);
    }

    pub(crate) fn dismissed_ids(&self) -> HashSet<String> {
        self.dismissed.snapshot()
    }

    /// Whether the user removed this session. The pool stops a live slot
    /// bound to a dismissed id instead of returning it to the warm set.
    pub(crate) fn contains_dismissed(&self, session_id: &str) -> bool {
        self.dismissed.contains(session_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unprompted_ids_persist_until_forgotten() {
        let path = std::env::temp_dir().join(format!(
            "agentero-unprompted-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = PersistedSessionIds::open(path.clone());
        store.track("warm-1");
        store.track("warm-1");
        store.track("warm-2");
        let reloaded = PersistedSessionIds::open(path.clone());
        assert!(reloaded.snapshot().contains("warm-1"));
        assert!(reloaded.snapshot().contains("warm-2"));
        reloaded.forget("warm-1");
        let again = PersistedSessionIds::open(path.clone());
        assert!(!again.snapshot().contains("warm-1"));
        assert!(again.snapshot().contains("warm-2"));
        let _ = std::fs::remove_file(path);
    }
}
