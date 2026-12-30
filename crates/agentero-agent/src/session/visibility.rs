//! Session visibility: which ACP sessions history listing must hide.
//!
//! Persisted id sets with different owners:
//! - **unprompted** — a warm `session/new` id that never received a user
//!   prompt. `session/list` skips it so empty warm threads never surface in
//!   history. The file survives restart because some agents cannot
//!   `session/delete` their own empty session.
//! - **dismissed** — sessions the user removed from history. They stay hidden
//!   even when the agent cannot delete them.
//! - **workflows** — non-composer sessions explicitly hidden at creation.
//!   They remain resumable and do not evict dismissed or unused warm ids.
//!
//! The warm pool holds a [`SessionVisibility`] and delegates its
//! `track/forget/dismiss` surface; the visibility rules live here, not in
//! the pool.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Cap for the existing warm and dismissed sets.
const SESSION_ID_CAP: usize = 2000;

/// Session ids persisted across restarts so `session/list` can skip them.
struct PersistedSessionIds {
    ids: Mutex<Vec<String>>,
    path: PathBuf,
}

fn unprompted_sessions_path() -> PathBuf {
    agentero_core::paths::agentero_data_dir().join("unprompted-acp-sessions.json")
}

fn dismissed_sessions_path() -> PathBuf {
    agentero_core::paths::agentero_data_dir().join("dismissed-acp-sessions.json")
}

fn read_session_ids(path: &Path) -> Vec<String> {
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
    if out.len() > SESSION_ID_CAP {
        let overflow = out.len() - SESSION_ID_CAP;
        out.drain(0..overflow);
    }
    out
}

impl PersistedSessionIds {
    fn open(path: PathBuf) -> Self {
        let ids = read_session_ids(&path);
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

    fn track(&self, session_id: &str) {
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
        if ids.len() > SESSION_ID_CAP {
            let overflow = ids.len() - SESSION_ID_CAP;
            ids.drain(0..overflow);
        }
        self.persist(&ids);
    }

    fn forget(&self, session_id: &str) {
        let Ok(mut ids) = self.ids.lock() else {
            return;
        };
        let before = ids.len();
        ids.retain(|id| id != session_id);
        if ids.len() != before {
            self.persist(&ids);
        }
    }

    fn contains(&self, session_id: &str) -> bool {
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

// A translation may start many sessions. Evicting an id would turn an old
// workflow into a visible conversation. Append only the agent and opaque id,
// without rewriting the full history or sharing an id across providers.
struct WorkflowSessions {
    by_agent: Mutex<HashMap<String, HashSet<String>>>,
    path: PathBuf,
}

impl WorkflowSessions {
    fn open(path: PathBuf) -> Self {
        let mut by_agent: HashMap<String, HashSet<String>> = HashMap::new();
        if let Ok(file) = std::fs::File::open(&path) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if let Ok((agent, id)) = serde_json::from_str::<(String, String)>(&line) {
                    by_agent.entry(agent).or_default().insert(id);
                }
            }
        }
        Self {
            by_agent: Mutex::new(by_agent),
            path,
        }
    }

    fn track(&self, agent_id: &str, session_id: &str) {
        let Ok(mut ids) = self.by_agent.lock() else {
            return;
        };
        if session_id.trim().is_empty()
            || !ids
                .entry(agent_id.to_owned())
                .or_default()
                .insert(session_id.to_owned())
        {
            return;
        }
        if let Err(error) = self.append(agent_id, session_id) {
            log::warn!(target: "agentero::agent", "could not persist workflow session visibility: {error}");
        }
    }

    fn append(&self, agent_id: &str, session_id: &str) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(&self.path)?;
        let mut line = serde_json::to_vec(&(agent_id, session_id))?;
        line.push(b'\n');
        file.write_all(&line)
    }
}

/// Visibility is independent of deleting or closing an ACP session.
pub(crate) struct SessionVisibility {
    unprompted: PersistedSessionIds,
    dismissed: PersistedSessionIds,
    workflows: WorkflowSessions,
}

impl SessionVisibility {
    /// Open the default persisted sets under the Agentero data dir.
    pub(crate) fn open_default() -> Self {
        Self {
            unprompted: PersistedSessionIds::open(unprompted_sessions_path()),
            dismissed: PersistedSessionIds::open(dismissed_sessions_path()),
            workflows: WorkflowSessions::open(
                agentero_core::paths::agentero_data_dir().join("workflow-acp-sessions.jsonl"),
            ),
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

    pub(crate) fn hide_workflow(&self, agent_id: &str, session_id: &str) {
        self.workflows.track(agent_id, session_id);
    }

    /// Hide `session_id` from later `session/list` results.
    pub(crate) fn dismiss_session(&self, session_id: &str) {
        self.dismissed.track(session_id);
    }

    pub(crate) fn hidden_session_ids(&self, agent_id: &str) -> HashSet<String> {
        let mut hidden = self.unprompted.snapshot();
        hidden.extend(self.dismissed.snapshot());
        if let Ok(workflows) = self.workflows.by_agent.lock() {
            if let Some(ids) = workflows.get(agent_id) {
                hidden.extend(ids.iter().cloned());
            }
        }
        hidden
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
