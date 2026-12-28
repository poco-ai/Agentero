//! One tracker per live prompt. Replay and permission requests never enter here.
mod commands;

use crate::models::AgentTurnFileChange;
use agent_client_protocol::v1::schema::{
    SessionId, SessionUpdate, ToolCallContent, ToolCallId, ToolCallStatus, ToolKind,
};
use agentero_core::features::vault::review::{ObservedFile, TurnWrites};
use agentero_core::fs::vault_relative;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(crate) struct TurnChangeTracker {
    vault: Option<PathBuf>,
    session: Option<(SessionId, TurnWrites)>,
    active: HashMap<ToolCallId, Call>,
    completed: HashSet<ToolCallId>,
}

#[derive(Default)]
struct Call {
    kind: ToolKind,
    name: String,
    input: Value,
    locations: Vec<PathBuf>,
    targets: HashMap<String, Target>,
}

struct Target {
    file: ObservedFile,
    hunks: Vec<(String, String)>,
}

impl Target {
    // ACP may send an entire file, or several context hunks. Check the
    // reported edits against both complete disk versions, never use a hunk
    // as the previous file. A failed batch can still have applied this file.
    fn finish(self, success: bool) {
        self.file.finish(|before, after| {
            if self.hunks.is_empty() {
                return success;
            }
            if self.hunks.iter().any(|(old, new)| {
                (old == before.unwrap_or_default() || (success && old.is_empty()))
                    && new == after.unwrap_or_default()
            }) {
                return true;
            }
            let mut rest = before.unwrap_or_default();
            let mut expected = String::new();
            for (old, new) in &self.hunks {
                let Some((prefix, suffix)) = rest.split_once(old) else {
                    return false;
                };
                expected.push_str(prefix);
                expected.push_str(new);
                rest = suffix;
            }
            expected.push_str(rest);
            expected == after.unwrap_or_default()
        });
    }
}

impl Call {
    fn target(&mut self, vault: &Path, writes: &TurnWrites, path: &Path) -> Option<&mut Target> {
        let rel = vault_relative(vault, path.to_str()?)?;
        Some(match self.targets.entry(rel) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let file = writes.observe_acp(entry.key())?;
                entry.insert(Target {
                    file,
                    hunks: Vec::new(),
                })
            }
        })
    }

    fn may_write(&self) -> bool {
        !matches!(
            self.kind,
            ToolKind::Read | ToolKind::Search | ToolKind::Fetch
        ) && self.input["dry_run"] != true
            && self.input["preview"] != true
    }

    fn observe(&mut self, vault: &Path, writes: &TurnWrites, content: &[ToolCallContent]) {
        let cwd = vault.join(
            self.input["cwd"]
                .as_str()
                .or_else(|| self.input["workdir"].as_str())
                .unwrap_or(""),
        );
        if self.kind == ToolKind::Execute
            || matches!(self.name.as_str(), "bash" | "shell" | "exec_command")
        {
            for path in commands::targets(&self.input, &cwd) {
                self.target(vault, writes, &path);
            }
        }
        // Replayed notifications repeat a batch, but two distinct hunks in
        // the same batch can replace identical text at different positions.
        let mut batches = HashMap::<&Path, Vec<_>>::new();
        for part in content {
            let ToolCallContent::Diff(diff) = part else {
                continue;
            };
            let old = diff.old_text.as_deref().unwrap_or_default();
            let batch = batches.entry(&diff.path).or_default();
            if old != diff.new_text {
                batch.push((old.to_owned(), diff.new_text.clone()));
            }
        }
        for (path, batch) in batches {
            if let Some(target) = self.target(vault, writes, &cwd.join(path)) {
                if batch.starts_with(&target.hunks) {
                    target.hunks = batch;
                } else if !batch.is_empty()
                    && !target.hunks.windows(batch.len()).any(|part| part == batch)
                {
                    target.hunks.extend(batch);
                }
            }
        }
        if matches!(
            self.kind,
            ToolKind::Edit | ToolKind::Move | ToolKind::Delete
        ) || matches!(
            self.name.as_str(),
            "edit" | "write" | "apply_patch" | "write_file" | "edit_file"
        ) {
            let mut paths = self.locations.clone();
            for key in [
                "file_path",
                "filePath",
                "path",
                "source",
                "destination",
                "old_path",
                "new_path",
            ] {
                if let Some(path) = self.input[key].as_str() {
                    paths.push(path.into());
                }
            }
            if let Some(patch) = self.input["patch"].as_str().or_else(|| self.input.as_str()) {
                for line in patch.lines() {
                    for prefix in [
                        "*** Update File: ",
                        "*** Add File: ",
                        "*** Delete File: ",
                        "*** Move to: ",
                    ] {
                        if let Some(path) = line.strip_prefix(prefix) {
                            paths.push(path.trim().into());
                        }
                    }
                }
            }
            for path in paths {
                self.target(vault, writes, &cwd.join(path));
            }
        }
    }
}

impl TurnChangeTracker {
    pub(crate) fn new(vault: Option<PathBuf>) -> Self {
        Self {
            vault,
            ..Self::default()
        }
    }

    pub(crate) fn begin(&mut self, session_id: SessionId) {
        let Some(vault) = &self.vault else { return };
        match TurnWrites::new(vault) {
            Ok(writes) => self.session = Some((session_id, writes)),
            Err(error) => log::warn!("Initialize turn file tracking: {error}"),
        }
    }

    pub(crate) fn writes(&self) -> Option<TurnWrites> {
        self.session.as_ref().map(|(_, writes)| writes.clone())
    }

    pub(crate) fn update(&mut self, session_id: &SessionId, update: &SessionUpdate) {
        let (Some(vault), Some((session, writes))) = (&self.vault, &self.session) else {
            return;
        };
        if session != session_id {
            return;
        };
        let (id, status, kind, name, input, locations, content, meta, output) = match update {
            SessionUpdate::ToolCall(t) => (
                t.tool_call_id.clone(),
                Some(t.status),
                Some(t.kind),
                t.name.as_deref(),
                t.raw_input.as_ref(),
                Some(t.locations.as_slice()),
                t.content.as_slice(),
                t.meta.as_ref(),
                t.raw_output.as_ref(),
            ),
            SessionUpdate::ToolCallUpdate(t) => {
                let f = &t.fields;
                (
                    t.tool_call_id.clone(),
                    f.status,
                    f.kind,
                    f.name.as_deref(),
                    f.raw_input.as_ref(),
                    f.locations.as_deref(),
                    f.content.as_deref().unwrap_or_default(),
                    t.meta.as_ref(),
                    f.raw_output.as_ref(),
                )
            }
            _ => return,
        };
        if self.completed.contains(&id) {
            return;
        }
        let terminal = matches!(
            status,
            Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
        );
        if terminal && !self.active.contains_key(&id) {
            self.completed.insert(id);
            return;
        }
        // Ignore streamed stdout and progress text. Inspect raw input only,
        // before the display event's size cap or title formatting.
        let has_diff = content
            .iter()
            .any(|c| matches!(c, ToolCallContent::Diff(_)));
        if !terminal
            && !has_diff
            && kind.is_none()
            && name.is_none()
            && input.is_none()
            && locations.is_none()
        {
            return;
        }
        let call = self.active.entry(id.clone()).or_default();
        if let Some(kind) = kind {
            call.kind = kind;
        }
        if let Some(name) = name {
            call.name = name.to_ascii_lowercase();
        }
        if let Some(input) = input {
            if let (Some(existing), Some(fields)) = (call.input.as_object_mut(), input.as_object())
            {
                existing.extend(fields.clone());
            } else {
                call.input = input.clone();
            }
        }
        if let Some(locations) = locations {
            call.locations = locations.iter().map(|loc| loc.path.clone()).collect();
        }
        if call.may_write() && (!terminal || has_diff) {
            call.observe(vault, writes, content);
        }
        if terminal {
            let call = self.active.remove(&id).unwrap();
            if call.may_write() {
                // A nonzero exit can follow successful writes. A denial without
                // a process exit must not claim a coincident change.
                let exited = call.kind == ToolKind::Execute
                    && meta
                        .and_then(|m| m.get("terminal_exit"))
                        .or(output)
                        .is_some_and(|v| v["exitCode"].is_number() || v["exit_code"].is_number());
                for target in call.targets.into_values() {
                    target.finish(status == Some(ToolCallStatus::Completed) || exited);
                }
            }
            self.completed.insert(id);
        }
    }

    pub(crate) fn finish(&mut self) -> Vec<AgentTurnFileChange> {
        self.active.clear();
        let Some((_, writes)) = self.session.take() else {
            return Vec::new();
        };
        match writes.changes() {
            Ok(list) => list
                .into_iter()
                .map(|item| AgentTurnFileChange {
                    path: item.rel_path,
                    status: item.status.as_str().to_string(),
                    added_lines: item.added_lines,
                    removed_lines: item.removed_lines,
                    added_words: Some(item.added_words),
                    removed_words: Some(item.removed_words),
                    before_snapshot_id: Some(item.before_snapshot_id),
                    after_snapshot_id: Some(item.after_snapshot_id),
                })
                .collect(),
            Err(error) => {
                log::warn!("Finalize turn file changes: {error}");
                Vec::new()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{
        Diff, ToolCall, ToolCallLocation, ToolCallUpdate, ToolCallUpdateFields,
    };
    use agentero_core::features::vault::review::{get_file_diff, list_changes};
    use std::fs;

    fn done(id: &'static str, status: ToolCallStatus) -> SessionUpdate {
        SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            id,
            ToolCallUpdateFields::new().status(status),
        ))
    }

    #[test]
    fn acp_diff_and_locations_capture_complete_versions_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.md");
        fs::write(&path, "start\nold\nmore\nold\nbefore\n").unwrap();
        let mut tracker = TurnChangeTracker::new(Some(dir.path().to_owned()));
        let session = SessionId::new("session");
        tracker.begin(session.clone());
        let start = SessionUpdate::ToolCall(
            ToolCall::new("edit", "Edit note")
                .kind(ToolKind::Edit)
                .content(vec![
                    ToolCallContent::Diff(Diff::new(&path, "new\n").old_text("old\n".to_owned())),
                    ToolCallContent::Diff(Diff::new(&path, "new\n").old_text("old\n".to_owned())),
                    ToolCallContent::Diff(
                        Diff::new(&path, "after\n").old_text("before\n".to_owned()),
                    ),
                ])
                .locations(vec![ToolCallLocation::new(&path)]),
        );
        tracker.update(&session, &start);
        tracker.update(
            &SessionId::new("other"),
            &done("edit", ToolCallStatus::Completed),
        );
        fs::write(&path, "start\nnew\nmore\nnew\nafter\n").unwrap();
        fs::write(dir.path().join("background.json"), "{}").unwrap();
        tracker.update(&session, &start);
        tracker.update(&session, &done("edit", ToolCallStatus::Completed));
        fs::write(&path, "other turn").unwrap();
        tracker.update(&session, &done("edit", ToolCallStatus::Completed));
        let changes = tracker.finish();
        assert_eq!(changes.len(), 1);
        let diff = get_file_diff(
            dir.path(),
            "draft.md",
            changes[0].before_snapshot_id.as_deref(),
            changes[0].after_snapshot_id.as_deref(),
        )
        .unwrap();
        assert_eq!(diff.before_text, "start\nold\nmore\nold\nbefore\n");
        assert_eq!(diff.after_text, "start\nnew\nmore\nnew\nafter\n");
        assert_eq!(list_changes(dir.path()).unwrap().pending.len(), 2);
    }
}
