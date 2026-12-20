//! Conversation persistence: one append-only JSONL file per session.
//!
//! Entries form a tree (`id` / `parent_id`). The active branch ends at the
//! current *leaf*; rewinding or branching only moves the leaf (recorded with a
//! `leaf` entry), so no history is ever rewritten. Compaction appends a
//! summary entry that replaces everything before `first_kept_id` when the
//! model context is rebuilt — the full transcript stays on disk for replay.

pub mod compaction;
pub mod receipt;
pub mod snapshot;

use crate::error::{AgentError, Result};
use crate::llm::Message;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

pub const SESSION_FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Entry {
    Header {
        version: u32,
        session_id: String,
        cwd: PathBuf,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vault: Option<PathBuf>,
        created_at: String,
    },
    Message {
        id: String,
        #[serde(default)]
        parent_id: Option<String>,
        at: String,
        message: Message,
    },
    Compaction {
        id: String,
        #[serde(default)]
        parent_id: Option<String>,
        at: String,
        summary: String,
        /// First message kept verbatim after the summary.
        #[serde(default)]
        first_kept_id: Option<String>,
        tokens_before: u64,
    },
    Title {
        title: String,
        at: String,
    },
    /// Mutable session settings (approval mode, model), last one wins.
    Settings {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        at: String,
    },
    /// Move the active leaf (rewind / branch switch).
    Leaf {
        #[serde(default)]
        id: Option<String>,
        at: String,
    },
    /// Isolated shadow-git workspace file snapshot taken before a mutating turn.
    Snapshot {
        id: String,
        #[serde(default)]
        before_leaf: Option<String>,
        at: String,
        tree_oid: String,
        git_dir: PathBuf,
        work_tree: PathBuf,
    },
    /// Records that a workspace snapshot was rolled back via `/undo`.
    Undo {
        snapshot_id: String,
        at: String,
    },
}

/// Active workspace snapshot metadata returned by [`Session::latest_active_snapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRecord {
    pub id: String,
    pub before_leaf: Option<String>,
    pub tree_oid: String,
    pub git_dir: PathBuf,
    pub work_tree: PathBuf,
}

impl Entry {
    fn node(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Entry::Message { id, parent_id, .. } | Entry::Compaction { id, parent_id, .. } => {
                Some((id.as_str(), parent_id.as_deref()))
            }
            _ => None,
        }
    }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// Summary row for session pickers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: String,
    pub cwd: PathBuf,
    pub title: Option<String>,
    pub updated_at: Option<String>,
}

/// Directory of session files.
#[derive(Debug, Clone)]
pub struct SessionStore {
    dir: PathBuf,
}

impl SessionStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// Default location: `<vault>/.agentero/agent/sessions` for Vault sessions
    /// (travels with the Vault), otherwise the user data dir.
    pub fn default_for(vault: Option<&Path>) -> Self {
        match vault {
            Some(v) => Self::new(v.join(".agentero").join("agent").join("sessions")),
            None => Self::new(
                agentero_core::paths::agentero_data_dir()
                    .join("agent")
                    .join("sessions"),
            ),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn file(&self, id: &str) -> Result<PathBuf> {
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(AgentError::Session(format!("invalid session id `{id}`")));
        }
        Ok(self.dir.join(format!("{id}.jsonl")))
    }

    pub fn create(&self, cwd: &Path, vault: Option<&Path>) -> Result<Session> {
        self.create_with_id(&uuid::Uuid::new_v4().to_string(), cwd, vault)
    }

    pub fn create_with_id(&self, id: &str, cwd: &Path, vault: Option<&Path>) -> Result<Session> {
        fs::create_dir_all(&self.dir)?;
        let path = self.file(id)?;
        if path.exists() {
            return Err(AgentError::Session(format!(
                "session `{id}` already exists"
            )));
        }
        let mut session = Session {
            id: id.to_string(),
            path: path.clone(),
            file: None,
            entries: Vec::new(),
            leaf: None,
            cwd: cwd.to_path_buf(),
            vault: vault.map(Path::to_path_buf),
        };
        session.append(Entry::Header {
            version: SESSION_FORMAT_VERSION,
            session_id: id.to_string(),
            cwd: cwd.to_path_buf(),
            vault: vault.map(Path::to_path_buf),
            created_at: now(),
        })?;
        Ok(session)
    }

    pub fn exists(&self, id: &str) -> bool {
        self.file(id).map(|p| p.is_file()).unwrap_or(false)
    }

    pub fn open(&self, id: &str) -> Result<Session> {
        let path = self.file(id)?;
        let file = File::open(&path)
            .map_err(|e| AgentError::Session(format!("cannot open session `{id}`: {e}")))?;
        let mut entries = Vec::new();
        for (n, line) in BufReader::new(file).lines().enumerate() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Entry>(&line) {
                Ok(e) => entries.push(e),
                // A torn last line (crash mid-write) must not lose the session.
                Err(e) => {
                    log::warn!(target: "agentero::agent", "{}:{}: skipping bad entry: {e}", path.display(), n + 1)
                }
            }
        }
        let (cwd, vault) = match entries.first() {
            Some(Entry::Header { cwd, vault, .. }) => (cwd.clone(), vault.clone()),
            _ => return Err(AgentError::Session(format!("session `{id}` has no header"))),
        };
        let mut leaf = None;
        for e in &entries {
            match e {
                Entry::Message { id, .. } | Entry::Compaction { id, .. } => leaf = Some(id.clone()),
                Entry::Leaf { id, .. } => leaf = id.clone(),
                _ => {}
            }
        }
        Ok(Session {
            id: id.to_string(),
            path,
            file: None,
            entries,
            leaf,
            cwd,
            vault,
        })
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let path = self.file(id)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Fork `source_id` into a new persisted session. When `before_entry_id` is
    /// `Some(id)`, copies the active branch strictly before node `id` (matching
    /// ACP `CursorAnchorPosition::Before`); when `None`, copies the full active
    /// branch.
    pub fn fork(
        &self,
        source_id: &str,
        before_entry_id: Option<&str>,
        cwd_override: Option<&Path>,
    ) -> Result<Session> {
        let source = self.open(source_id)?;
        let branch: Vec<Entry> = source.branch().into_iter().cloned().collect();
        let end = match before_entry_id {
            Some(target) => branch
                .iter()
                .position(|e| e.node().is_some_and(|(id, _)| id == target))
                .ok_or_else(|| AgentError::Session(format!("unknown cursor `{target}`")))?,
            None => branch.len(),
        };
        let cwd = cwd_override.unwrap_or(&source.cwd);
        let mut out = self.create(cwd, source.vault.as_deref())?;
        if let Some(title) = source.title() {
            out.set_title(title)?;
        }
        let (mode, model) = source.settings();
        if mode.is_some() || model.is_some() {
            out.set_settings(mode, model)?;
        }
        let mut id_map: HashMap<String, String> = HashMap::new();
        for entry in &branch[..end] {
            match entry {
                Entry::Message { id, message, .. } => {
                    let new_msg_id = out.push_message(message.clone())?;
                    id_map.insert(id.clone(), new_msg_id);
                }
                Entry::Compaction {
                    id,
                    summary,
                    first_kept_id,
                    tokens_before,
                    ..
                } => {
                    let mapped_kept = first_kept_id
                        .as_deref()
                        .and_then(|k| id_map.get(k).cloned());
                    let new_c_id =
                        out.push_compaction(summary.clone(), mapped_kept, *tokens_before)?;
                    id_map.insert(id.clone(), new_c_id);
                }
                _ => {}
            }
        }
        Ok(out)
    }

    /// Sessions sorted by last update, newest first.
    pub fn list(&self) -> Vec<SessionSummary> {
        let Ok(dir) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut rows: Vec<(std::time::SystemTime, SessionSummary)> = Vec::new();
        for entry in dir.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            let Ok(file) = File::open(&path) else {
                continue;
            };
            let mut cwd = PathBuf::new();
            let mut title = None;
            let mut first_user: Option<String> = None;
            for line in BufReader::new(file)
                .lines()
                .map_while(std::result::Result::ok)
            {
                // Cheap prefilter: only parse the entry kinds we need.
                if line.contains("\"type\":\"header\"")
                    || line.contains("\"type\":\"title\"")
                    || (first_user.is_none() && line.contains("\"role\":\"user\""))
                {
                    match serde_json::from_str::<Entry>(&line) {
                        Ok(Entry::Header { cwd: c, .. }) => cwd = c,
                        Ok(Entry::Title { title: t, .. }) => title = Some(t),
                        Ok(Entry::Message {
                            message: Message::User { content },
                            ..
                        }) => {
                            first_user = content.iter().find_map(|p| match p {
                                crate::llm::ContentPart::Text { text } => {
                                    Some(text.chars().take(80).collect())
                                }
                                _ => None,
                            })
                        }
                        _ => {}
                    }
                }
            }
            rows.push((
                mtime,
                SessionSummary {
                    id,
                    cwd,
                    title: title.or(first_user),
                    updated_at: Some(
                        chrono::DateTime::<chrono::Utc>::from(mtime)
                            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                    ),
                },
            ));
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.0));
        rows.into_iter().map(|(_, s)| s).collect()
    }
}

/// An open session. Appends go straight to disk.
#[derive(Debug)]
pub struct Session {
    pub id: String,
    path: PathBuf,
    file: Option<File>,
    entries: Vec<Entry>,
    leaf: Option<String>,
    pub cwd: PathBuf,
    pub vault: Option<PathBuf>,
}

impl Session {
    /// Create a pure in-memory session (used by `task` subagents so child runs
    /// do not pollute the user's persisted session list).
    pub fn ephemeral(cwd: PathBuf, vault: Option<PathBuf>) -> Self {
        let id = new_id();
        Self {
            id: id.clone(),
            path: PathBuf::new(),
            file: None,
            entries: vec![Entry::Header {
                version: SESSION_FORMAT_VERSION,
                session_id: id,
                cwd: cwd.clone(),
                vault: vault.clone(),
                created_at: now(),
            }],
            leaf: None,
            cwd,
            vault,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn entries(&self) -> &[Entry] {
        &self.entries
    }

    pub fn leaf(&self) -> Option<&str> {
        self.leaf.as_deref()
    }

    fn append(&mut self, entry: Entry) -> Result<()> {
        if self.path.as_os_str().is_empty() {
            self.entries.push(entry);
            return Ok(());
        }
        if self.file.is_none() {
            self.file = Some(
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)?,
            );
        }
        let mut line = serde_json::to_string(&entry)?;
        line.push('\n');
        let file = self.file.as_mut().expect("opened above");
        file.write_all(line.as_bytes())?;
        file.flush()?;
        self.entries.push(entry);
        Ok(())
    }

    /// Append a message under the current leaf; returns its id.
    pub fn push_message(&mut self, message: Message) -> Result<String> {
        let id = new_id();
        self.append(Entry::Message {
            id: id.clone(),
            parent_id: self.leaf.clone(),
            at: now(),
            message,
        })?;
        self.leaf = Some(id.clone());
        Ok(id)
    }

    pub fn push_compaction(
        &mut self,
        summary: String,
        first_kept_id: Option<String>,
        tokens_before: u64,
    ) -> Result<String> {
        let id = new_id();
        self.append(Entry::Compaction {
            id: id.clone(),
            parent_id: self.leaf.clone(),
            at: now(),
            summary,
            first_kept_id,
            tokens_before,
        })?;
        self.leaf = Some(id.clone());
        Ok(id)
    }

    pub fn set_title(&mut self, title: impl Into<String>) -> Result<()> {
        self.append(Entry::Title {
            title: title.into(),
            at: now(),
        })
    }

    pub fn title(&self) -> Option<&str> {
        self.entries.iter().rev().find_map(|e| match e {
            Entry::Title { title, .. } => Some(title.as_str()),
            _ => None,
        })
    }

    pub fn set_settings(&mut self, mode: Option<String>, model: Option<String>) -> Result<()> {
        self.append(Entry::Settings {
            mode,
            model,
            at: now(),
        })
    }

    /// Latest persisted `(mode, model)`.
    pub fn settings(&self) -> (Option<String>, Option<String>) {
        let mut mode = None;
        let mut model = None;
        for e in &self.entries {
            if let Entry::Settings {
                mode: m, model: md, ..
            } = e
            {
                if m.is_some() {
                    mode = m.clone();
                }
                if md.is_some() {
                    model = md.clone();
                }
            }
        }
        (mode, model)
    }

    /// Record a pre-turn workspace file snapshot for `/undo`.
    pub fn push_snapshot(
        &mut self,
        before_leaf: Option<String>,
        tree_oid: String,
        git_dir: PathBuf,
        work_tree: PathBuf,
    ) -> Result<String> {
        let id = new_id();
        self.append(Entry::Snapshot {
            id: id.clone(),
            before_leaf,
            at: now(),
            tree_oid,
            git_dir,
            work_tree,
        })?;
        Ok(id)
    }

    /// Mark a workspace snapshot as undone so consecutive `/undo` calls walk backwards.
    pub fn push_undo(&mut self, snapshot_id: impl Into<String>) -> Result<()> {
        self.append(Entry::Undo {
            snapshot_id: snapshot_id.into(),
            at: now(),
        })
    }

    /// Most recent workspace snapshot that has not yet been rolled back.
    pub fn latest_active_snapshot(&self) -> Option<SnapshotRecord> {
        let mut undone: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for entry in self.entries.iter().rev() {
            match entry {
                Entry::Undo { snapshot_id, .. } => {
                    undone.insert(snapshot_id.as_str());
                }
                Entry::Snapshot {
                    id,
                    before_leaf,
                    tree_oid,
                    git_dir,
                    work_tree,
                    ..
                } if !undone.contains(id.as_str()) => {
                    return Some(SnapshotRecord {
                        id: id.clone(),
                        before_leaf: before_leaf.clone(),
                        tree_oid: tree_oid.clone(),
                        git_dir: git_dir.clone(),
                        work_tree: work_tree.clone(),
                    });
                }
                _ => {}
            }
        }
        None
    }

    /// Move the active leaf to `id` (an existing node) or to the root (`None`).
    pub fn rewind_to(&mut self, id: Option<&str>) -> Result<()> {
        if let Some(id) = id {
            if !self
                .entries
                .iter()
                .any(|e| e.node().is_some_and(|(n, _)| n == id))
            {
                return Err(AgentError::Session(format!("unknown entry `{id}`")));
            }
        }
        self.append(Entry::Leaf {
            id: id.map(str::to_string),
            at: now(),
        })?;
        self.leaf = id.map(str::to_string);
        Ok(())
    }

    /// Node entries on the active branch, root first.
    pub fn branch(&self) -> Vec<&Entry> {
        let by_id: HashMap<&str, &Entry> = self
            .entries
            .iter()
            .filter_map(|e| e.node().map(|(id, _)| (id, e)))
            .collect();
        let mut chain = Vec::new();
        let mut cursor = self.leaf.as_deref();
        while let Some(id) = cursor {
            let Some(entry) = by_id.get(id) else { break };
            chain.push(*entry);
            cursor = entry.node().and_then(|(_, parent)| parent);
            if chain.len() > by_id.len() {
                break; // cycle guard
            }
        }
        chain.reverse();
        chain
    }

    /// Every message on the active branch (for replaying history to a UI).
    pub fn transcript(&self) -> Vec<Message> {
        self.branch()
            .into_iter()
            .filter_map(|e| match e {
                Entry::Message { message, .. } => Some(message.clone()),
                _ => None,
            })
            .collect()
    }

    /// Messages to send to the model: the latest compaction summary followed
    /// by the messages it kept and everything after it.
    pub fn context(&self) -> Vec<Message> {
        self.context_with_ids()
            .into_iter()
            .map(|(_, m)| m)
            .collect()
    }

    /// [`Session::context`] with entry ids (`None` for the synthetic summary).
    pub fn context_with_ids(&self) -> Vec<(Option<String>, Message)> {
        let branch = self.branch();
        let last_compaction = branch
            .iter()
            .rposition(|e| matches!(e, Entry::Compaction { .. }));
        let message_of = |e: &&Entry| match e {
            Entry::Message { id, message, .. } => Some((Some(id.clone()), message.clone())),
            _ => None,
        };
        let Some(cpos) = last_compaction else {
            return branch.iter().filter_map(message_of).collect();
        };
        let Entry::Compaction {
            summary,
            first_kept_id,
            ..
        } = branch[cpos]
        else {
            unreachable!()
        };
        let kept_from = first_kept_id
            .as_deref()
            .and_then(|k| {
                branch
                    .iter()
                    .position(|e| e.node().is_some_and(|(id, _)| id == k))
            })
            .unwrap_or(cpos);
        let mut out = vec![(None, Message::user_text(compaction::wrap_summary(summary)))];
        out.extend(
            branch[kept_from..cpos]
                .iter()
                .chain(branch[cpos + 1..].iter())
                .filter_map(message_of),
        );
        out
    }

    /// Message entries on the branch with their ids (for compaction cut points).
    pub fn branch_messages(&self) -> Vec<(String, Message)> {
        self.branch()
            .into_iter()
            .filter_map(|e| match e {
                Entry::Message { id, message, .. } => Some((id.clone(), message.clone())),
                _ => None,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_and_reloads_branch() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut s = store.create(dir.path(), None).unwrap();
        let a = s.push_message(Message::user_text("q1")).unwrap();
        s.push_message(Message::assistant_text("a1")).unwrap();
        s.set_title("First").unwrap();
        // Branch from the first question.
        s.rewind_to(Some(&a)).unwrap();
        s.push_message(Message::assistant_text("a1-alt")).unwrap();

        let loaded = store.open(&s.id).unwrap();
        assert_eq!(
            loaded.transcript(),
            vec![Message::user_text("q1"), Message::assistant_text("a1-alt")]
        );
        assert_eq!(loaded.title(), Some("First"));
        let list = store.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title.as_deref(), Some("First"));
    }

    #[test]
    fn forks_full_session_and_before_message_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut s = store.create(dir.path(), None).unwrap();
        let _u1 = s.push_message(Message::user_text("q1")).unwrap();
        let _a1 = s.push_message(Message::assistant_text("a1")).unwrap();
        let u2 = s.push_message(Message::user_text("q2")).unwrap();
        let _a2 = s.push_message(Message::assistant_text("a2")).unwrap();
        s.set_title("MAE study").unwrap();
        s.set_settings(Some("plan".into()), Some("gpt-5".into()))
            .unwrap();

        let full = store.fork(&s.id, None, None).unwrap();
        assert_ne!(full.id, s.id);
        assert_eq!(full.transcript().len(), 4);
        assert_eq!(full.title(), Some("MAE study"));
        assert_eq!(full.settings(), (Some("plan".into()), Some("gpt-5".into())));

        let prefix = store.fork(&s.id, Some(&u2), None).unwrap();
        assert_eq!(
            prefix.transcript(),
            vec![Message::user_text("q1"), Message::assistant_text("a1")]
        );
    }

    #[test]
    fn context_applies_latest_compaction() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut s = store.create(dir.path(), None).unwrap();
        s.push_message(Message::user_text("old q")).unwrap();
        s.push_message(Message::assistant_text("old a")).unwrap();
        let kept = s.push_message(Message::user_text("recent q")).unwrap();
        s.push_message(Message::assistant_text("recent a")).unwrap();
        s.push_compaction("summary of old".into(), Some(kept), 1000)
            .unwrap();
        s.push_message(Message::user_text("new q")).unwrap();

        let ctx = s.context();
        assert_eq!(ctx.len(), 4);
        assert!(
            matches!(&ctx[0], Message::User { content } if format!("{content:?}").contains("summary of old"))
        );
        assert_eq!(ctx[1], Message::user_text("recent q"));
        assert_eq!(ctx[3], Message::user_text("new q"));
        // Full transcript is untouched.
        assert_eq!(s.transcript().len(), 5);
    }

    #[test]
    fn rejects_path_traversal_ids() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        assert!(store.open("../x").is_err());
    }
}
