//! Vault-backed file store for experiment tasks.
//!
//! Layout inside the vault root:
//!
//! ```text
//! experiments/<id>/task.json      record, written atomically (temp + rename)
//! experiments/<id>/events.jsonl   one JSON event per line, capped + truncated
//! ```
//!
//! In Stage 1 the node daemon is the only writer, so the read-validate-append
//! sequence below is not cross-process locked; later stages that add a second
//! writer must add one (see `features::sync::lock` for the flock pattern).

use super::model::{TaskEvent, TaskRecord, EVENT_CAP, EVENT_TEXT_CAP};
use crate::error::AppError;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Directory of all experiment records, relative to the vault root.
pub const EXPERIMENTS_DIR: &str = "experiments";

/// Record file name inside an experiment directory.
pub const RECORD_FILE: &str = "task.json";

/// Event journal file name inside an experiment directory.
pub const EVENTS_FILE: &str = "events.jsonl";

/// File store over `experiments/<id>/` in one vault.
#[derive(Debug, Clone)]
pub struct TaskVaultStore {
    vault_root: PathBuf,
}

impl TaskVaultStore {
    /// Open the store for the vault rooted at `vault_root`. The directory is
    /// created lazily on first write.
    pub fn new(vault_root: PathBuf) -> Self {
        Self { vault_root }
    }

    /// The vault root this store writes to.
    pub fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    /// Persist a record atomically: write a sibling temp file, then rename.
    pub fn save_record(&self, record: &TaskRecord) -> Result<(), AppError> {
        let dir = self.experiment_dir(record.id.as_str())?;
        fs::create_dir_all(&dir)?;
        let path = dir.join(RECORD_FILE);
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        serde_json::to_writer_pretty(tmp.as_file_mut(), record)?;
        tmp.persist(&path).map_err(|e| e.error)?;
        Ok(())
    }

    /// Load one record. Fails with `task_not_found` when it was never saved.
    pub fn load_record(&self, id: &str) -> Result<TaskRecord, AppError> {
        let path = self.experiment_dir(id)?.join(RECORD_FILE);
        let body = fs::read_to_string(&path)
            .map_err(|_| AppError::domain("task_not_found", format!("no task record for {id}")))?;
        parse_record(&body)
            .map_err(|e| AppError::domain("task_record_invalid", format!("task {id}: {e}")))
    }

    /// All records under `experiments/`, oldest first. Unparsable or
    /// non-directory entries are skipped with a warning.
    pub fn list_records(&self) -> Result<Vec<TaskRecord>, AppError> {
        let root = self.experiments_dir();
        let entries = match fs::read_dir(&root) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        let mut records = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path().join(RECORD_FILE);
            let Ok(body) = fs::read_to_string(&path) else {
                log::warn!(target: "agentero::tasks", "skip experiments/{id}: no record file");
                continue;
            };
            match parse_record(&body) {
                Ok(record) => records.push(record),
                Err(err) => {
                    log::warn!(target: "agentero::tasks", "skip experiments/{id}: {err}")
                }
            }
        }
        records.sort_by(|a, b| (&a.created_at, &a.id.0).cmp(&(&b.created_at, &b.id.0)));
        Ok(records)
    }

    /// Append one event to `events.jsonl`.
    ///
    /// - `seq` must be strictly greater than the last stored event's;
    /// - `text` is truncated to [`EVENT_TEXT_CAP`] bytes on a character
    ///   boundary;
    /// - the file never holds more than [`EVENT_CAP`] events: once full, it is
    ///   atomically rewritten keeping the newest events.
    pub fn append_event(&self, id: &str, event: &TaskEvent) -> Result<(), AppError> {
        let dir = self.experiment_dir(id)?;
        let path = dir.join(EVENTS_FILE);
        fs::create_dir_all(&dir)?;
        let mut event = event.clone();
        if let Some(text) = &mut event.text {
            *text = truncate_text(text, EVENT_TEXT_CAP).into_owned();
        }
        let lines = read_event_lines(&path)?;
        if let Some(last) = lines
            .iter()
            .filter_map(|line| parse_event(line))
            .map(|e| e.seq)
            .max()
        {
            if event.seq <= last {
                return Err(AppError::domain(
                    "task_event_seq",
                    format!(
                        "event seq {seq} for task {id} must be greater than the last seq {last}",
                        seq = event.seq
                    ),
                ));
            }
        }
        let line = serde_json::to_string(&event)?;
        if lines.len() < EVENT_CAP {
            let mut file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)?;
            writeln!(file, "{line}")?;
            return Ok(());
        }
        // Journal is full: keep the newest EVENT_CAP - 1 lines plus the new
        // event, rewritten atomically (temp + rename).
        let mut kept: Vec<&String> = lines
            .iter()
            .filter(|line| !line.trim().is_empty())
            .rev()
            .take(EVENT_CAP - 1)
            .collect();
        kept.reverse();
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        for line in kept {
            writeln!(tmp, "{line}")?;
        }
        writeln!(tmp, "{line}")?;
        tmp.persist(&path).map_err(|e| e.error)?;
        Ok(())
    }

    /// Events with `seq` greater than `after_seq`, in file order.
    pub fn events_after(&self, id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, AppError> {
        let path = self.experiment_dir(id)?.join(EVENTS_FILE);
        let Ok(body) = fs::read_to_string(&path) else {
            return Ok(Vec::new());
        };
        let mut events: Vec<TaskEvent> = body
            .lines()
            .filter(|line| !line.trim().is_empty())
            .filter_map(parse_event)
            .filter(|event| event.seq > after_seq)
            .collect();
        events.sort_by_key(|event| event.seq);
        Ok(events)
    }

    fn experiments_dir(&self) -> PathBuf {
        self.vault_root.join(EXPERIMENTS_DIR)
    }

    fn experiment_dir(&self, id: &str) -> Result<PathBuf, AppError> {
        if !is_safe_id(id) {
            return Err(AppError::domain(
                "task_id_invalid",
                format!("invalid experiment id {id:?}"),
            ));
        }
        Ok(self.experiments_dir().join(id))
    }
}

fn parse_record(body: &str) -> Result<TaskRecord, serde_json::Error> {
    serde_json::from_str(body)
}

fn parse_event(line: &str) -> Option<TaskEvent> {
    serde_json::from_str(line).ok()
}

fn read_event_lines(path: &Path) -> Result<Vec<String>, AppError> {
    let body = match fs::read_to_string(path) {
        Ok(body) => body,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    Ok(body.lines().map(str::to_owned).collect())
}

/// Ids become directory names: refuse path separators, dots and anything
/// outside `[a-z0-9-]`.
fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Cut `text` to at most `cap` bytes without splitting a UTF-8 character.
fn truncate_text(text: &str, cap: usize) -> std::borrow::Cow<'_, str> {
    if text.len() <= cap {
        return std::borrow::Cow::Borrowed(text);
    }
    let mut end = cap;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    std::borrow::Cow::Borrowed(&text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::tasks::model::{
        event_type, ExperimentId, LaunchSpec, NodeRef, ResourceReqs, TaskSpec, TaskStatus,
        TaskTimes,
    };
    use std::collections::HashMap;

    fn store() -> (TaskVaultStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (TaskVaultStore::new(dir.path().to_path_buf()), dir)
    }

    fn record(id: &str) -> TaskRecord {
        TaskRecord {
            id: ExperimentId::new(id),
            title: Some("Atlas sweep".to_string()),
            created_at: "2026-12-03T00:00:00.000Z".to_string(),
            spec: TaskSpec {
                prompt: "sweep batch sizes".to_string(),
                title: None,
                launch: LaunchSpec {
                    program: "python".to_string(),
                    args: vec!["main.py".to_string()],
                    env: HashMap::new(),
                },
                resources: ResourceReqs {
                    gpus: 1,
                    gpu_mem_gb: 24,
                    ..Default::default()
                },
                max_duration_secs: 3600,
            },
            status: TaskStatus::Submitted,
            status_reason: None,
            node: NodeRef {
                destination: "gpu-box".to_string(),
                vault_path: "/srv/vault".to_string(),
            },
            agent_label: "lab-agent".to_string(),
            artifacts: Vec::new(),
            result: None,
            timestamps: TaskTimes {
                submitted_at: Some("2026-12-03T00:00:00.000Z".to_string()),
                ..Default::default()
            },
        }
    }

    fn event(seq: u64, text: &str) -> TaskEvent {
        TaskEvent {
            seq,
            at: format!("2026-12-03T00:00:{seq:02}.000Z"),
            r#type: event_type::STDOUT.to_string(),
            text: Some(text.to_string()),
            payload: None,
        }
    }

    #[test]
    fn record_roundtrip_and_load_missing() {
        let (store, _dir) = store();
        store.save_record(&record("exp-000000000001")).unwrap();

        let loaded = store.load_record("exp-000000000001").unwrap();
        assert_eq!(loaded, record("exp-000000000001"));

        let err = store.load_record("exp-ffffffffffff").unwrap_err();
        assert_eq!(err.code(), "task_not_found");
    }

    #[test]
    fn list_returns_records_and_skips_unparsable() {
        let (store, _dir) = store();
        let mut second = record("exp-000000000002");
        second.created_at = "2026-12-03T00:00:01.000Z".to_string();
        store.save_record(&record("exp-000000000001")).unwrap();
        store.save_record(&second).unwrap();

        // A directory without a record file and one with junk are skipped.
        let junk_dir = store.experiments_dir().join("exp-000000000003");
        fs::create_dir_all(&junk_dir).unwrap();
        fs::write(junk_dir.join(RECORD_FILE), "not json").unwrap();
        let empty_dir = store.experiments_dir().join("exp-000000000004");
        fs::create_dir_all(&empty_dir).unwrap();

        let listed = store.list_records().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id.as_str(), "exp-000000000001");
        assert_eq!(listed[1].id.as_str(), "exp-000000000002");

        let fresh = TaskVaultStore::new(std::env::temp_dir().join("agentero-tasks-no-such-vault"));
        assert!(fresh.list_records().unwrap().is_empty());
    }

    #[test]
    fn rejects_unsafe_ids() {
        let (store, _dir) = store();
        for id in ["", "..", "a/b", "a\\b", "exp_1", "exp.1", "Exp1", "exp 1"] {
            assert!(store.load_record(id).is_err(), "{id:?}");
            assert!(store.append_event(id, &event(1, "x")).is_err(), "{id:?}");
        }
    }

    #[test]
    fn append_rejects_non_monotonic_seq() {
        let (store, _dir) = store();
        let id = "exp-000000000001";
        store.append_event(id, &event(3, "third")).unwrap();

        let err = store.append_event(id, &event(3, "same")).unwrap_err();
        assert_eq!(err.code(), "task_event_seq");
        let err = store.append_event(id, &event(2, "older")).unwrap_err();
        assert_eq!(err.code(), "task_event_seq");

        store.append_event(id, &event(4, "fourth")).unwrap();
        let events = store.events_after(id, 0).unwrap();
        assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3, 4]);
    }

    #[test]
    fn long_text_is_truncated_to_the_cap() {
        let (store, _dir) = store();
        let id = "exp-000000000001";
        let long = "é".repeat(EVENT_TEXT_CAP);
        assert!(long.len() > EVENT_TEXT_CAP); // multi-byte chars guarantee overflow
        store.append_event(id, &event(1, &long)).unwrap();
        let events = store.events_after(id, 0).unwrap();
        let stored = events[0].text.as_deref().unwrap();
        assert!(stored.len() <= EVENT_TEXT_CAP);
        assert!(stored.chars().all(|c| c == 'é'));

        // ASCII shorter than the cap is stored verbatim.
        store.append_event(id, &event(2, "ok")).unwrap();
        assert_eq!(
            store.events_after(id, 1).unwrap()[0].text.as_deref(),
            Some("ok")
        );
    }

    #[test]
    fn event_journal_is_capped_by_rewrite() {
        let (store, _dir) = store();
        let id = "exp-000000000001";
        for seq in 1..=EVENT_CAP as u64 {
            store.append_event(id, &event(seq, "x")).unwrap();
        }
        // At the cap a plain append would exceed it; the rewrite keeps the
        // newest EVENT_CAP events (seq 2..=EVENT_CAP+1).
        store
            .append_event(id, &event(EVENT_CAP as u64 + 1, "newest"))
            .unwrap();

        let events = store.events_after(id, 0).unwrap();
        assert_eq!(events.len(), EVENT_CAP);
        assert_eq!(events.first().unwrap().seq, 2);
        assert_eq!(events.last().unwrap().seq, EVENT_CAP as u64 + 1);
        assert_eq!(events.last().unwrap().text.as_deref(), Some("newest"));

        // Cursor queries keep working against the rewritten journal.
        assert_eq!(store.events_after(id, 3).unwrap().len(), EVENT_CAP - 2);
    }

    #[test]
    fn events_after_cursor_on_missing_task_is_empty() {
        let (store, _dir) = store();
        assert!(store
            .events_after("exp-000000000001", 0)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn record_write_is_atomic_via_temp_file() {
        let (store, dir) = store();
        store.save_record(&record("exp-000000000001")).unwrap();
        // No temp file is left behind next to the record.
        let experiment_dir = dir.path().join(EXPERIMENTS_DIR).join("exp-000000000001");
        let names: Vec<String> = fs::read_dir(&experiment_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![RECORD_FILE]);
    }
}
