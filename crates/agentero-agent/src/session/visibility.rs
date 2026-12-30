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

use crate::session::pool::CommandScopeKey;
use sha2::{Digest, Sha256};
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

// The same opaque ACP id can belong to a real chat in a different vault
// or on a different host. Do not put vault paths or host names in the log.
fn workflow_key(scope: &CommandScopeKey, cwd: &Path) -> String {
    let mut hash = Sha256::new();
    for field in [
        scope.agent_id.as_bytes(),
        cwd.as_os_str().as_encoded_bytes(),
        scope.remote_tag.as_deref().unwrap_or_default().as_bytes(),
    ] {
        hash.update((field.len() as u64).to_le_bytes());
        hash.update(field);
    }
    format!("scope:{}", hex::encode(hash.finalize()))
}

// A translation may start many sessions. Evicting an id would turn an old
// workflow into a visible conversation. Append only a scope key and opaque id,
// without rewriting the full history or sharing an id across providers.
struct WorkflowSessions {
    by_scope: Mutex<HashMap<String, HashSet<String>>>,
    path: PathBuf,
}

impl WorkflowSessions {
    fn open(path: PathBuf) -> Self {
        let mut by_scope: HashMap<String, HashSet<String>> = HashMap::new();
        if let Ok(file) = std::fs::File::open(&path) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if let Ok((scope, id)) = serde_json::from_str::<(String, String)>(&line) {
                    by_scope.entry(scope).or_default().insert(id);
                }
            }
        }
        Self {
            by_scope: Mutex::new(by_scope),
            path,
        }
    }

    fn track(&self, scope: &str, session_id: &str) {
        let Ok(mut ids) = self.by_scope.lock() else {
            return;
        };
        if session_id.trim().is_empty()
            || !ids
                .entry(scope.to_owned())
                .or_default()
                .insert(session_id.to_owned())
        {
            return;
        }
        if let Err(error) = self.append(scope, session_id) {
            log::warn!(target: "agentero::agent", "could not persist workflow session visibility: {error}");
        }
    }

    fn append(&self, scope: &str, session_id: &str) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(&self.path)?;
        let mut line = serde_json::to_vec(&(scope, session_id))?;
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

    pub(crate) fn hide_workflow(&self, scope: &CommandScopeKey, session_id: &str) {
        self.workflows
            .track(&workflow_key(scope, &scope.cwd), session_id);
    }

    /// Hide `session_id` from later `session/list` results.
    pub(crate) fn dismiss_session(&self, session_id: &str) {
        self.dismissed.track(session_id);
    }

    /// Snapshot the two capped sets. Check workflow ids as pages arrive
    /// instead of cloning the agent's entire workflow history on every list.
    pub(crate) fn hidden_sessions(
        &self,
        scope: &CommandScopeKey,
    ) -> impl Fn(&str, &Path) -> bool + '_ {
        let mut hidden = self.unprompted.snapshot();
        hidden.extend(self.dismissed.snapshot());
        let scope = scope.clone();
        let key = workflow_key(&scope, &scope.cwd);
        // Earlier builds keyed local workflow sessions by agent alone.
        let legacy = scope.remote_tag.is_none().then(|| scope.agent_id.clone());
        move |id, cwd| {
            // A history query can also return sessions from nested vaults.
            let child = (cwd != scope.cwd).then(|| workflow_key(&scope, cwd));
            let key = child.as_ref().unwrap_or(&key);
            hidden.contains(id)
                || self.workflows.by_scope.lock().is_ok_and(|workflows| {
                    workflows.get(key).is_some_and(|set| set.contains(id))
                        || legacy
                            .as_ref()
                            .and_then(|k| workflows.get(k))
                            .is_some_and(|set| set.contains(id))
                })
        }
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
