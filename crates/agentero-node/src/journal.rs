//! SQLite journal for the node daemon.
//!
//! The journal lives outside the vault (`<state_dir>/journal.db`, XDG state
//! dir by default) and is the daemon's own bookkeeping: the authoritative
//! task record is the vault's `experiments/<id>/task.json`, the journal keeps
//! daemon-local columns (pid, request hash) and an event log with a uniqueness
//! guarantee on `(task_id, seq)`.
//!
//! Schema versioning uses `PRAGMA user_version` with a forward-only ladder;
//! the connection setup reuses core's standard PRAGMA batch.

use agentero_core::error::AppError;
use agentero_core::features::tasks::{TaskEvent, TaskRecord, TaskStatus};
use agentero_core::sqlite::STANDARD_PRAGMAS;
use rusqlite::Connection;
use std::path::Path;

/// File name of the journal inside the state dir.
pub const JOURNAL_FILE: &str = "journal.db";

/// Highest schema version this build understands.
const SCHEMA_VERSION: i64 = 1;

/// v1: initial tables.
const V1_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    request_hash TEXT,
    record TEXT NOT NULL,
    pid INTEGER,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    task_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    text TEXT,
    payload TEXT,
    PRIMARY KEY (task_id, seq)
);";

/// SQLite-backed task journal.
pub struct TaskJournal {
    conn: Connection,
}

impl TaskJournal {
    /// Open (and if needed create + migrate) the journal at `path`, applying
    /// the standard PRAGMA batch. Parent directories are created.
    pub fn open(path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)
            .map_err(|e| AppError::message(format!("open node journal {}: {e}", path.display())))?;
        conn.execute_batch(STANDARD_PRAGMAS)
            .map_err(|e| AppError::message(format!("node journal pragma: {e}")))?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| AppError::message(format!("node journal user_version: {e}")))?;
        if version > SCHEMA_VERSION {
            return Err(AppError::message(format!(
                "node journal schema version {version} is newer than this node supports ({SCHEMA_VERSION}); upgrade agentero"
            )));
        }
        if version < SCHEMA_VERSION {
            conn.execute_batch(&format!(
                "BEGIN;\n{V1_SCHEMA}\nPRAGMA user_version = {SCHEMA_VERSION};\nCOMMIT;"
            ))
            .map_err(|e| {
                AppError::message(format!("node journal migrate v{SCHEMA_VERSION}: {e}"))
            })?;
        }
        Ok(Self { conn })
    }

    /// Insert or update a task row. `request_hash` (the idempotency key of
    /// the submit call) is stored on insert and kept when `None` on update;
    /// `pid` is left for the execution stage.
    pub fn upsert_task(
        &self,
        record: &TaskRecord,
        request_hash: Option<&str>,
    ) -> Result<(), AppError> {
        let record_json = serde_json::to_string(record)
            .map_err(|e| AppError::message(format!("node journal encode task: {e}")))?;
        let now = agentero_core::time::now_rfc3339_millis();
        self.conn
            .execute(
                "INSERT INTO tasks (id, request_hash, record, pid, updated_at)
                 VALUES (?1, ?2, ?3, NULL, ?4)
                 ON CONFLICT(id) DO UPDATE SET
                    request_hash = COALESCE(excluded.request_hash, request_hash),
                    record = excluded.record,
                    updated_at = excluded.updated_at",
                rusqlite::params![record.id.as_str(), request_hash, record_json, now],
            )
            .map_err(|e| AppError::message(format!("node journal upsert task: {e}")))?;
        Ok(())
    }

    /// One task by id, `None` when unknown.
    pub fn get_task(&self, id: &str) -> Result<Option<TaskRecord>, AppError> {
        match self.conn.query_row(
            "SELECT record FROM tasks WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get::<_, String>(0),
        ) {
            Ok(body) => parse_record(&body)
                .map(Some)
                .map_err(|e| AppError::message(format!("node journal record {id}: {e}"))),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(err) => Err(AppError::message(format!("node journal get task: {err}"))),
        }
    }

    /// All tasks, oldest update first.
    pub fn list_tasks(&self) -> Result<Vec<TaskRecord>, AppError> {
        let mut stmt = self
            .conn
            .prepare("SELECT record FROM tasks ORDER BY updated_at, id")
            .map_err(|e| AppError::message(format!("node journal list tasks: {e}")))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| AppError::message(format!("node journal list tasks: {e}")))?;
        let mut records = Vec::new();
        for row in rows {
            let body =
                row.map_err(|e| AppError::message(format!("node journal list tasks: {e}")))?;
            records.push(
                parse_record(&body)
                    .map_err(|e| AppError::message(format!("node journal record: {e}")))?,
            );
        }
        Ok(records)
    }

    /// Tasks whose status is `running` or `collecting`.
    pub fn running_tasks(&self) -> Result<Vec<TaskRecord>, AppError> {
        Ok(self
            .list_tasks()?
            .into_iter()
            .filter(|record| matches!(record.status, TaskStatus::Running | TaskStatus::Collecting))
            .collect())
    }

    /// The task submitted with this idempotency key, `None` when unseen.
    pub fn find_by_request_hash(&self, key: &str) -> Result<Option<TaskRecord>, AppError> {
        match self.conn.query_row(
            "SELECT record FROM tasks WHERE request_hash = ?1 ORDER BY updated_at LIMIT 1",
            rusqlite::params![key],
            |row| row.get::<_, String>(0),
        ) {
            Ok(body) => parse_record(&body)
                .map(Some)
                .map_err(|e| AppError::message(format!("node journal record: {e}"))),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(err) => Err(AppError::message(format!(
                "node journal find by request: {err}"
            ))),
        }
    }

    /// Highest event seq recorded for the task (`0` when none).
    pub fn last_seq(&self, id: &str) -> Result<u64, AppError> {
        let seq: Option<i64> = self
            .conn
            .query_row(
                "SELECT MAX(seq) FROM events WHERE task_id = ?1",
                rusqlite::params![id],
                |row| row.get(0),
            )
            .map_err(|e| AppError::message(format!("node journal last seq: {e}")))?;
        Ok(seq.map(|seq| seq as u64).unwrap_or(0))
    }

    /// Append one event. A duplicate `(task_id, seq)` pair fails with
    /// `event_seq_conflict`; seq monotonicity is the caller's contract.
    pub fn append_event(&self, id: &str, event: &TaskEvent) -> Result<(), AppError> {
        let payload = event.payload.as_ref().map(|p| p.to_string());
        let result = self.conn.execute(
            "INSERT INTO events (task_id, seq, at, type, text, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                id,
                event.seq as i64,
                event.at,
                event.r#type,
                event.text,
                payload
            ],
        );
        match result {
            Ok(_) => Ok(()),
            Err(err) => {
                let conflict = matches!(
                    &err,
                    rusqlite::Error::SqliteFailure(failure, _)
                        if failure.code == rusqlite::ErrorCode::ConstraintViolation
                );
                if conflict {
                    Err(AppError::domain(
                        "event_seq_conflict",
                        format!("event seq {} for task {id} already exists", event.seq),
                    ))
                } else {
                    Err(AppError::message(format!(
                        "node journal append event: {err}"
                    )))
                }
            }
        }
    }

    /// Events of one task with `seq` greater than `after_seq`, ordered by seq.
    pub fn events_after(&self, id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, AppError> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT seq, at, type, text, payload FROM events
                 WHERE task_id = ?1 AND seq > ?2 ORDER BY seq",
            )
            .map_err(|e| AppError::message(format!("node journal events: {e}")))?;
        let rows = stmt
            .query_map(rusqlite::params![id, after_seq as i64], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(|e| AppError::message(format!("node journal events: {e}")))?;
        let mut events = Vec::new();
        for row in rows {
            let (seq, at, kind, text, payload) =
                row.map_err(|e| AppError::message(format!("node journal events: {e}")))?;
            events.push(TaskEvent {
                seq: seq as u64,
                at,
                r#type: kind,
                text,
                payload: payload
                    .map(|p| serde_json::from_str(&p))
                    .transpose()
                    .map_err(|e| AppError::message(format!("node journal event payload: {e}")))?,
            });
        }
        Ok(events)
    }
}

fn parse_record(body: &str) -> Result<TaskRecord, serde_json::Error> {
    serde_json::from_str(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentero_core::features::tasks::{
        event_type, ExperimentId, LaunchSpec, NodeRef, ResourceReqs, TaskSpec, TaskTimes,
    };

    fn journal() -> (TaskJournal, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let journal = TaskJournal::open(&dir.path().join(JOURNAL_FILE)).unwrap();
        (journal, dir)
    }

    fn record(id: &str, status: TaskStatus) -> TaskRecord {
        TaskRecord {
            id: ExperimentId::new(id),
            title: None,
            created_at: "2026-12-03T00:00:00.000Z".to_string(),
            spec: TaskSpec {
                prompt: "sweep".to_string(),
                title: None,
                launch: LaunchSpec {
                    program: "python".to_string(),
                    args: vec!["main.py".to_string()],
                    env: Default::default(),
                },
                resources: ResourceReqs {
                    gpus: 1,
                    ..Default::default()
                },
                max_duration_secs: 3600,
            },
            status,
            status_reason: None,
            node: NodeRef {
                destination: "gpu-box".to_string(),
                vault_path: "/srv/vault".to_string(),
            },
            agent_label: "lab-agent".to_string(),
            artifacts: Vec::new(),
            result: None,
            timestamps: TaskTimes::default(),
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
    fn task_roundtrip_upsert_and_running_filter() {
        let (journal, dir) = journal();
        journal
            .upsert_task(
                &record("exp-000000000001", TaskStatus::Submitted),
                Some("hash-a"),
            )
            .unwrap();
        journal
            .upsert_task(&record("exp-000000000002", TaskStatus::Running), None)
            .unwrap();

        let got = journal.get_task("exp-000000000001").unwrap().unwrap();
        assert_eq!(got.status, TaskStatus::Submitted);
        assert_eq!(got.id.as_str(), "exp-000000000001");
        assert!(journal.get_task("exp-ffffffffffff").unwrap().is_none());
        assert_eq!(journal.list_tasks().unwrap().len(), 2);

        let running = journal.running_tasks().unwrap();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].id.as_str(), "exp-000000000002");

        // Update keeps the stored request hash and replaces the record.
        let mut updated = record("exp-000000000001", TaskStatus::Failed);
        updated.status_reason = Some("crashed".into());
        journal.upsert_task(&updated, None).unwrap();
        let got = journal.get_task("exp-000000000001").unwrap().unwrap();
        assert_eq!(got.status_reason.as_deref(), Some("crashed"));
        let hash: Option<String> = journal
            .conn
            .query_row(
                "SELECT request_hash FROM tasks WHERE id = 'exp-000000000001'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(hash.as_deref(), Some("hash-a"));
        assert_eq!(journal.running_tasks().unwrap().len(), 1);

        // Reopening the same file skips the v1 migration (idempotent).
        drop(journal);
        TaskJournal::open(&dir.path().join(JOURNAL_FILE)).unwrap();
    }

    #[test]
    fn append_event_rejects_duplicate_seq() {
        let (journal, _dir) = journal();
        journal
            .append_event("exp-000000000001", &event(1, "a"))
            .unwrap();
        let err = journal
            .append_event("exp-000000000001", &event(1, "b"))
            .unwrap_err();
        assert_eq!(err.code(), "event_seq_conflict");
        journal
            .append_event("exp-000000000001", &event(2, "b"))
            .unwrap();
    }

    #[test]
    fn find_by_request_hash_and_last_seq() {
        let (journal, _dir) = journal();
        assert!(journal.find_by_request_hash("missing").unwrap().is_none());
        assert_eq!(journal.last_seq("exp-000000000001").unwrap(), 0);

        journal
            .upsert_task(
                &record("exp-000000000001", TaskStatus::Queued),
                Some("hash-b"),
            )
            .unwrap();
        let found = journal.find_by_request_hash("hash-b").unwrap().unwrap();
        assert_eq!(found.id.as_str(), "exp-000000000001");

        journal
            .append_event("exp-000000000001", &event(1, "a"))
            .unwrap();
        journal
            .append_event("exp-000000000001", &event(2, "b"))
            .unwrap();
        assert_eq!(journal.last_seq("exp-000000000001").unwrap(), 2);
        // Another task's events do not move the cursor.
        journal
            .append_event("exp-000000000002", &event(9, "x"))
            .unwrap();
        assert_eq!(journal.last_seq("exp-000000000001").unwrap(), 2);
    }

    #[test]
    fn events_after_cursor_and_payload_roundtrip() {
        let (journal, _dir) = journal();
        let mut first = event(1, "start");
        first.payload = Some(serde_json::json!({"gpus": 2, "free": 0}));
        journal.append_event("exp-000000000001", &first).unwrap();
        journal
            .append_event("exp-000000000001", &event(2, "epoch 1"))
            .unwrap();
        journal
            .append_event("exp-000000000001", &event(3, "epoch 2"))
            .unwrap();
        // Events of other tasks do not leak into the cursor.
        journal
            .append_event("exp-000000000002", &event(9, "other"))
            .unwrap();

        let after_one = journal.events_after("exp-000000000001", 1).unwrap();
        assert_eq!(
            after_one.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![2, 3]
        );
        let all = journal.events_after("exp-000000000001", 0).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].payload.as_ref().unwrap()["gpus"], 2);
        assert!(all[1].payload.is_none());
        assert!(journal
            .events_after("exp-ffffffffffff", 0)
            .unwrap()
            .is_empty());
    }
}
