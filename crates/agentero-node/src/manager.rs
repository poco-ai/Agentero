//! Task manager: admission, queueing, execution lifecycle and finalization.
//!
//! Ownership split: the journal (SQLite, XDG state dir) is the API's query
//! surface; the vault's `experiments/<id>/` mirror (`task.json`,
//! `events.jsonl`, artifacts, `RUN.md`) is the user-visible record and is
//! written best-effort — a vault write failure degrades the board, never the
//! task. One experiment runs at a time per node in this stage, mirroring the
//! delegate slot model; the supervisor promotes held tasks when the probe
//! frees up and starts the next queued task when the slot opens.

use crate::probe::{ResourceSnapshot, SnapshotCache};
use crate::runner::{self, LineAdapter};
use agentero_core::error::AppError;
use agentero_core::features::tasks::store::{EVENTS_FILE, EXPERIMENTS_DIR, RECORD_FILE};
use agentero_core::features::tasks::{
    event_type, ExperimentId, NodeRef, TaskEvent, TaskOutcome, TaskRecord, TaskSpec, TaskStatus,
    TaskTimes, TaskVaultStore,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::watch;

/// How long [`TaskManager::cancel`] waits for a running task to finalize.
const CANCEL_WAIT: Duration = Duration::from_secs(3);

/// Grace after TERM before the process group gets KILL on timeout.
const KILL_GRACE: Duration = Duration::from_secs(3);

/// Cap on artifact paths reported per task (huge sweeps stay on disk).
const ARTIFACT_CAP: usize = 200;

/// Tail of stdout text kept for the result summary.
const SUMMARY_CHARS: usize = 500;

/// Submit request body.
#[derive(Debug, Clone)]
pub struct SubmitRequest {
    pub spec: TaskSpec,
    pub agent_label: String,
    /// Display label of the node as the submitter sees it (ssh alias).
    pub destination: String,
    /// Idempotency key; `None` disables replay detection.
    pub idempotency_key: Option<String>,
    /// Skip the resource gate (still bounded by duration and cancel).
    pub force: bool,
}

/// Result of a submit call.
pub struct SubmitOutcome {
    pub record: TaskRecord,
    pub replayed: bool,
}

struct ActiveRun {
    id: String,
    pid: u32,
    cancelled: Arc<AtomicBool>,
    cancel_tx: watch::Sender<bool>,
}

/// Node-side experiment lifecycle owner.
pub struct TaskManager {
    vault: PathBuf,
    store: TaskVaultStore,
    journal: Mutex<crate::journal::TaskJournal>,
    snapshot_cache: SnapshotCache,
    active: Mutex<Option<Arc<ActiveRun>>>,
    daemon_user: String,
}

impl TaskManager {
    /// Build the manager over an open journal. `daemon_user` decides whose
    /// GPU processes count as "someone else's".
    pub fn new(vault: PathBuf, journal: crate::journal::TaskJournal, daemon_user: String) -> Self {
        let store = TaskVaultStore::new(vault.clone());
        Self {
            vault,
            store,
            journal: Mutex::new(journal),
            snapshot_cache: SnapshotCache::new(),
            active: Mutex::new(None),
            daemon_user,
        }
    }

    /// Seed the probe cache (tests pin a fixed snapshot).
    pub fn seed_snapshot(&self, snapshot: ResourceSnapshot) {
        self.snapshot_cache.replace(snapshot);
    }

    /// The vault root this node serves.
    pub fn vault(&self) -> &Path {
        &self.vault
    }

    /// Mark journal rows left `running`/`collecting` by a previous daemon
    /// life as failed. Reattaching to a live process is a later stage; failing
    /// loudly is the honest behavior for now.
    pub fn reconcile_on_start(&self) {
        let orphans = self
            .with_journal(|journal| journal.running_tasks())
            .ok()
            .unwrap_or_default();
        for mut record in orphans {
            record.status = TaskStatus::Failed;
            record.status_reason = Some("node restarted while the task was running".to_string());
            record.timestamps.ended_at = Some(agentero_core::time::now_rfc3339_millis());
            self.with_journal(|journal| journal.upsert_task(&record, None))
                .ok();
            self.persist_record(&record);
            self.emit(
                record.id.as_str(),
                event_type::FAILED,
                Some("node restarted while the task was running".to_string()),
                None,
            );
        }
    }

    /// Admit (or replay) a submitted task.
    pub async fn submit(&self, request: SubmitRequest) -> Result<SubmitOutcome, AppError> {
        let prompt = request.spec.prompt.trim();
        if prompt.is_empty() {
            return Err(AppError::domain("invalid_task", "prompt is required"));
        }
        if request.spec.launch.program.trim().is_empty() {
            return Err(AppError::domain(
                "invalid_task",
                "launch program is required",
            ));
        }
        let mut spec = request.spec.clone();
        spec.prompt = prompt.to_string();
        if spec
            .title
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            spec.title = None;
        }

        if let Some(key) = request.idempotency_key.as_deref() {
            let key = key.trim();
            if !key.is_empty() {
                if let Some(record) = self
                    .with_journal(|journal| journal.find_by_request_hash(key))
                    .ok()
                    .flatten()
                {
                    return Ok(SubmitOutcome {
                        record,
                        replayed: true,
                    });
                }
            }
        }

        let now = agentero_core::time::now_rfc3339_millis();
        let mut record = TaskRecord {
            id: ExperimentId::generate(),
            title: spec.title.clone(),
            created_at: now.clone(),
            spec: spec.clone(),
            status: TaskStatus::Submitted,
            status_reason: None,
            node: NodeRef {
                destination: request.destination,
                vault_path: self.vault.to_string_lossy().to_string(),
            },
            agent_label: request.agent_label,
            artifacts: Vec::new(),
            result: None,
            timestamps: TaskTimes {
                submitted_at: Some(now),
                started_at: None,
                ended_at: None,
            },
        };

        let hold = if request.force {
            None
        } else {
            let snapshot = self.snapshot_cache.fresh(&self.vault).await?;
            snapshot
                .gpu_hold_reason(&spec.resources, &self.daemon_user)
                .map(|reason| (reason, snapshot.summary()))
        };

        match hold {
            Some((reason, payload)) => {
                record.status = TaskStatus::Held;
                record.status_reason = Some(reason.clone());
                self.with_journal(|journal| {
                    journal.upsert_task(&record, request.idempotency_key.as_deref())
                })?;
                self.persist_record(&record);
                self.emit(
                    record.id.as_str(),
                    event_type::HELD,
                    Some(reason),
                    Some(payload),
                );
            }
            None => {
                record.status = TaskStatus::Queued;
                self.with_journal(|journal| {
                    journal.upsert_task(&record, request.idempotency_key.as_deref())
                })?;
                self.persist_record(&record);
                self.emit(record.id.as_str(), event_type::QUEUED, None, None);
            }
        }
        Ok(SubmitOutcome {
            record,
            replayed: false,
        })
    }

    /// Request cancellation. Terminal tasks return a domain error; running
    /// tasks are signalled and awaited up to [`CANCEL_WAIT`].
    pub async fn cancel(&self, id: &str) -> Result<TaskRecord, AppError> {
        let record = self
            .with_journal(|journal| journal.get_task(id))
            .ok()
            .flatten()
            .ok_or_else(|| AppError::domain("task_not_found", format!("unknown task {id}")))?;
        if record.status.is_terminal() {
            return Err(AppError::domain(
                "task_already_finished",
                format!("task {id} is already {}", record.status.as_str()),
            ));
        }

        let active = self.lock_active().clone();
        if let Some(run) = active.filter(|run| run.id == id) {
            run.cancelled.store(true, Ordering::SeqCst);
            let _ = run.cancel_tx.send(true);
            runner::terminate_group(run.pid);
            let deadline = tokio::time::Instant::now() + CANCEL_WAIT;
            loop {
                if let Some(record) = self
                    .with_journal(|journal| journal.get_task(id))
                    .ok()
                    .flatten()
                {
                    if record.status.is_terminal() {
                        return Ok(record);
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            return self
                .with_journal(|journal| journal.get_task(id))
                .ok()
                .flatten()
                .ok_or_else(|| AppError::message("task vanished during cancel"));
        }

        // Not running: cancel directly.
        let mut record = record;
        record.status = TaskStatus::Cancelled;
        record.status_reason = Some("cancelled".to_string());
        record.timestamps.ended_at = Some(agentero_core::time::now_rfc3339_millis());
        self.with_journal(|journal| journal.upsert_task(&record, None))?;
        self.persist_record(&record);
        self.emit(record.id.as_str(), event_type::CANCELLED, None, None);
        Ok(record)
    }

    /// Current resource snapshot (cached).
    pub async fn snapshot(&self) -> Result<ResourceSnapshot, AppError> {
        self.snapshot_cache.fresh(&self.vault).await
    }

    /// All tasks from the journal.
    pub fn list_tasks(&self) -> Result<Vec<TaskRecord>, AppError> {
        self.with_journal(|journal| journal.list_tasks())
    }

    /// One task by id.
    pub fn get_task(&self, id: &str) -> Result<Option<TaskRecord>, AppError> {
        self.with_journal(|journal| journal.get_task(id))
    }

    /// Events of one task after a cursor.
    pub fn events_after(&self, id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, AppError> {
        self.with_journal(|journal| journal.events_after(id, after_seq))
    }

    /// Spawn the supervisor loop (promote held tasks, start queued tasks).
    pub fn start_supervisor(self: &Arc<Self>) {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                manager.tick().await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }

    /// One supervisor pass.
    pub async fn tick(self: &Arc<Self>) {
        self.promote_held().await;
        self.start_next_queued();
    }

    async fn promote_held(&self) {
        let held: Vec<TaskRecord> = self
            .list_tasks()
            .unwrap_or_default()
            .into_iter()
            .filter(|record| record.status == TaskStatus::Held)
            .collect();
        if held.is_empty() {
            return;
        }
        let snapshot = match self.snapshot().await {
            Ok(snapshot) => snapshot,
            Err(err) => {
                log::warn!(target: "agentero::node", "held re-check probe failed: {err}");
                return;
            }
        };
        for mut record in held {
            match snapshot.gpu_hold_reason(&record.spec.resources, &self.daemon_user) {
                None => {
                    record.status = TaskStatus::Queued;
                    record.status_reason = None;
                    self.with_journal(|journal| journal.upsert_task(&record, None))
                        .ok();
                    self.persist_record(&record);
                    let id = record.id.as_str().to_string();
                    self.emit(
                        &id,
                        event_type::RESOURCE_CHECK,
                        None,
                        Some(snapshot.summary()),
                    );
                    self.emit(&id, event_type::QUEUED, None, None);
                }
                Some(reason) => {
                    if record.status_reason.as_deref() != Some(reason.as_str()) {
                        record.status_reason = Some(reason);
                        self.with_journal(|journal| journal.upsert_task(&record, None))
                            .ok();
                        self.persist_record(&record);
                    }
                }
            }
        }
    }

    fn start_next_queued(self: &Arc<Self>) {
        if self.lock_active().is_some() {
            return;
        }
        let next = self
            .list_tasks()
            .unwrap_or_default()
            .into_iter()
            .find(|record| record.status == TaskStatus::Queued);
        let Some(record) = next else {
            return;
        };
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            run_task(manager, record).await;
        });
    }

    fn lock_active(&self) -> std::sync::MutexGuard<'_, Option<Arc<ActiveRun>>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with_journal<T>(
        &self,
        run: impl FnOnce(&crate::journal::TaskJournal) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let journal = self.journal.lock().unwrap_or_else(|e| e.into_inner());
        run(&journal)
    }

    /// Best-effort vault mirror write.
    fn persist_record(&self, record: &TaskRecord) {
        if let Err(err) = self.store.save_record(record) {
            log::warn!(
                target: "agentero::node",
                "vault mirror write for {} failed: {err}",
                record.id
            );
        }
    }

    /// Append an event to the journal (seq assigned inside the lock) and
    /// mirror it to the vault store.
    fn emit(&self, id: &str, kind: &str, text: Option<String>, payload: Option<serde_json::Value>) {
        let event = self
            .with_journal(|journal| {
                let seq = journal.last_seq(id)? + 1;
                let event = TaskEvent {
                    seq,
                    at: agentero_core::time::now_rfc3339_millis(),
                    r#type: kind.to_string(),
                    text,
                    payload,
                };
                journal.append_event(id, &event)?;
                Ok(event)
            })
            .ok();
        if let Some(event) = event {
            if let Err(err) = self.store.append_event(id, &event) {
                log::warn!(
                    target: "agentero::node",
                    "vault event mirror for {id} failed: {err}"
                );
            }
        }
    }
}

/// Execute one task to a terminal state. Runs as its own tokio task; all
/// state changes go through the manager so the API and the board agree.
///
/// Note: `next_line` is not cancellation-safe, so a timeout or cancel that
/// lands mid-line can drop that partial line; terminal events carry the
/// outcome, the log tail is best-effort.
async fn run_task(manager: Arc<TaskManager>, mut record: TaskRecord) {
    let id = record.id.as_str().to_string();
    let now = agentero_core::time::now_rfc3339_millis();

    let spawned = runner::spawn(&manager.vault, &record.spec.launch);
    let run = match spawned {
        Ok(run) => run,
        Err(err) => {
            finalize_failure(&manager, &mut record, format!("spawn failed: {err}"), None);
            return;
        }
    };

    record.status = TaskStatus::Running;
    record.status_reason = None;
    record.timestamps.started_at = Some(now);
    manager
        .with_journal(|journal| journal.upsert_task(&record, None))
        .ok();
    manager.persist_record(&record);
    manager.emit(
        &id,
        event_type::STARTED,
        Some(format!("pid {}", run.pid)),
        None,
    );

    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let active = Arc::new(ActiveRun {
        id: id.clone(),
        pid: run.pid,
        cancelled: Arc::new(AtomicBool::new(false)),
        cancel_tx,
    });
    *manager.lock_active() = Some(Arc::clone(&active));

    let mut child = run.child;
    let pid = run.pid;
    let mut stdout = child.stdout.take().map(|pipe| BufReader::new(pipe).lines());
    let mut stderr = child.stderr.take().map(|pipe| BufReader::new(pipe).lines());
    let mut adapter = LineAdapter::new();
    let mut stdout_tail: Vec<String> = Vec::new();

    let budget = record.spec.max_duration_secs.clamp(1, 30 * 24 * 3600);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(budget);
    let mut timed_out = false;

    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                timed_out = true;
                runner::terminate_group(pid);
                break;
            }
            _ = cancel_rx.changed() => {
                runner::terminate_group(pid);
                break;
            }
            line = async {
                match stdout.as_mut() {
                    Some(lines) => lines.next_line().await,
                    None => std::future::pending().await,
                }
            } => {
                match line {
                    Ok(Some(text)) => {
                        if let Some(event) = adapter.adapt(&text) {
                            let tailable = event.kind == event_type::STDOUT;
                            let tail_text = event.text.clone();
                            manager.emit(&id, event.kind, event.text, event.payload);
                            if tailable {
                                if let Some(tail) = tail_text.as_deref().and_then(tail_line) {
                                    stdout_tail.push(tail.to_string());
                                    if stdout_tail.len() > 20 {
                                        stdout_tail.remove(0);
                                    }
                                }
                            }
                        }
                    }
                    Ok(None) | Err(_) => {
                        stdout = None;
                        if stderr.is_none() {
                            break;
                        }
                    }
                }
            }
            line = async {
                match stderr.as_mut() {
                    Some(lines) => lines.next_line().await,
                    None => std::future::pending().await,
                }
            } => {
                match line {
                    Ok(Some(text)) => {
                        let trimmed = text.trim_end_matches(['\r', '\n']);
                        if !trimmed.is_empty() {
                            manager.emit(&id, event_type::LOG, Some(trimmed.to_string()), None);
                        }
                    }
                    Ok(None) | Err(_) => {
                        stderr = None;
                        if stdout.is_none() {
                            break;
                        }
                    }
                }
            }
        }
    }

    // Reap; on timeout escalate to KILL after a grace period.
    let mut exit = child.wait().await;
    if timed_out {
        match tokio::time::timeout(KILL_GRACE, child.wait()).await {
            Ok(result) => exit = result,
            Err(_) => {
                runner::kill_group(pid);
                exit = child.wait().await;
            }
        }
    }
    let exit_code = exit.ok().and_then(|status| status.code());

    let cancelled = active.cancelled.load(Ordering::SeqCst);
    let (status, reason) = if cancelled {
        (TaskStatus::Cancelled, Some("cancelled".to_string()))
    } else if timed_out {
        (
            TaskStatus::Failed,
            Some(format!("exceeded max duration ({budget}s)")),
        )
    } else if exit_code.unwrap_or(1) == 0 {
        (TaskStatus::Succeeded, None)
    } else {
        (
            TaskStatus::Failed,
            Some(format!(
                "exit code {}",
                exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_string())
            )),
        )
    };

    record.status = TaskStatus::Collecting;
    manager
        .with_journal(|journal| journal.upsert_task(&record, None))
        .ok();
    manager.persist_record(&record);

    let summary = stdout_tail.last().map(|tail| {
        let cut = tail
            .char_indices()
            .nth(SUMMARY_CHARS)
            .map(|(i, _)| i)
            .unwrap_or(tail.len());
        tail[..cut].to_string()
    });

    record.status = status;
    record.status_reason = reason;
    record.result = Some(TaskOutcome { exit_code, summary });
    record.timestamps.ended_at = Some(agentero_core::time::now_rfc3339_millis());
    // The report exists before the scan so it is itself an artifact; the
    // second write adds the artifact list (the status on it is final).
    write_run_md(
        &manager.vault,
        &record,
        &[],
        &stdout_tail,
        exit_code,
        &record.status_reason,
    );
    let artifacts = scan_artifacts(&manager.vault, &id);
    write_run_md(
        &manager.vault,
        &record,
        &artifacts,
        &stdout_tail,
        exit_code,
        &record.status_reason,
    );
    record.artifacts = artifacts.clone();
    manager
        .with_journal(|journal| journal.upsert_task(&record, None))
        .ok();
    manager.persist_record(&record);

    let terminal = match record.status {
        TaskStatus::Succeeded => event_type::COMPLETED,
        TaskStatus::Failed => event_type::FAILED,
        _ => event_type::CANCELLED,
    };
    manager.emit(
        &id,
        terminal,
        record.status_reason.clone(),
        exit_code.map(|code| serde_json::json!({ "exitCode": code })),
    );
    for artifact in &artifacts {
        manager.emit(&id, event_type::ARTIFACT, Some(artifact.clone()), None);
    }

    let still_ours = manager
        .lock_active()
        .as_ref()
        .is_some_and(|run| run.id == id);
    if still_ours {
        *manager.lock_active() = None;
    }
}

/// Immediate terminal failure without a process (spawn errors).
fn finalize_failure(
    manager: &Arc<TaskManager>,
    record: &mut TaskRecord,
    reason: String,
    exit_code: Option<i32>,
) {
    record.status = TaskStatus::Failed;
    record.status_reason = Some(reason.clone());
    record.result = Some(TaskOutcome {
        exit_code,
        summary: None,
    });
    record.timestamps.ended_at = Some(agentero_core::time::now_rfc3339_millis());
    manager
        .with_journal(|journal| journal.upsert_task(record, None))
        .ok();
    manager.persist_record(record);
    manager.emit(record.id.as_str(), event_type::FAILED, Some(reason), None);
}

/// One tail line per stdout event, capped in length.
fn tail_line(text: &str) -> Option<String> {
    let trimmed = text.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return None;
    }
    let cut = trimmed
        .char_indices()
        .nth(400)
        .map(|(i, _)| i)
        .unwrap_or(trimmed.len());
    Some(trimmed[..cut].to_string())
}

/// Vault-relative artifact paths under `experiments/<id>/`, skipping the
/// record and event bookkeeping files. Sorted, capped.
fn scan_artifacts(vault: &Path, id: &str) -> Vec<String> {
    let root = vault.join(EXPERIMENTS_DIR).join(id);
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&root) {
        collect_files(&root, entries, vault, &mut out);
    }
    out.sort();
    out.truncate(ARTIFACT_CAP);
    out
}

fn collect_files(dir: &Path, entries: std::fs::ReadDir, vault: &Path, out: &mut Vec<String>) {
    let _ = dir;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if let Ok(children) = std::fs::read_dir(&path) {
                collect_files(&path, children, vault, out);
            }
        } else {
            let depth_ok = path
                .strip_prefix(vault)
                .map(|rel| rel.components().count() <= 8)
                .unwrap_or(false);
            if !depth_ok || name == RECORD_FILE || name == EVENTS_FILE {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(vault) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
        if out.len() >= ARTIFACT_CAP + 50 {
            return;
        }
    }
}

/// Human-facing run report written next to the artifacts.
fn write_run_md(
    vault: &Path,
    record: &TaskRecord,
    artifacts: &[String],
    tail: &[String],
    exit_code: Option<i32>,
    reason: &Option<String>,
) {
    use std::fmt::Write as _;
    let dir = vault.join(EXPERIMENTS_DIR).join(record.id.as_str());
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let title = record.title.clone().unwrap_or_else(|| {
        record
            .spec
            .prompt
            .split_whitespace()
            .take(8)
            .collect::<Vec<_>>()
            .join(" ")
    });
    let mut body = String::new();
    let _ = writeln!(body, "# {}", title);
    let _ = writeln!(body);
    let _ = writeln!(body, "- Status: {}", record.status.as_str());
    let _ = writeln!(
        body,
        "- Node: {} ({})",
        record.node.destination, record.node.vault_path
    );
    let _ = writeln!(body, "- Agent: {}", record.agent_label);
    let _ = writeln!(
        body,
        "- Started: {}",
        record.timestamps.started_at.as_deref().unwrap_or("-")
    );
    let _ = writeln!(
        body,
        "- Ended: {}",
        record.timestamps.ended_at.as_deref().unwrap_or("-")
    );
    let _ = writeln!(
        body,
        "- Exit code: {}",
        exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "-".to_string())
    );
    if let Some(reason) = reason {
        let _ = writeln!(body, "- Reason: {}", reason);
    }
    let _ = writeln!(body);
    let _ = writeln!(body, "## Task");
    let _ = writeln!(body);
    let _ = writeln!(body, "```");
    let _ = writeln!(body, "{}", record.spec.prompt);
    let _ = writeln!(body, "```");
    if !tail.is_empty() {
        let _ = writeln!(body);
        let _ = writeln!(body, "## Last output");
        let _ = writeln!(body);
        let _ = writeln!(body, "```");
        for line in tail {
            let _ = writeln!(body, "{}", line);
        }
        let _ = writeln!(body, "```");
    }
    if !artifacts.is_empty() {
        let _ = writeln!(body);
        let _ = writeln!(body, "## Artifacts");
        let _ = writeln!(body);
        for artifact in artifacts {
            let _ = writeln!(body, "- {}", artifact);
        }
    }
    let _ = std::fs::write(dir.join("RUN.md"), body);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::TaskJournal;
    use crate::probe::GpuInfo;
    use agentero_core::features::tasks::{LaunchSpec, ResourceReqs, TaskEvent};

    fn free_snapshot() -> ResourceSnapshot {
        ResourceSnapshot {
            at: "2026-12-03T00:00:00.000Z".into(),
            gpus: vec![GpuInfo {
                index: 0,
                name: "NVIDIA A100".into(),
                mem_total_mb: 40960,
                mem_used_mb: 0,
                util_pct: 0,
                bus_id: "00000000:07:00.0".into(),
                procs: Vec::new(),
            }],
            load1: None,
            mem_total_mb: None,
            mem_available_mb: None,
            interactive_users: Vec::new(),
            disks: Vec::new(),
        }
    }

    fn busy_snapshot() -> ResourceSnapshot {
        ResourceSnapshot {
            gpus: vec![GpuInfo {
                index: 0,
                name: "NVIDIA A100".into(),
                mem_total_mb: 40960,
                mem_used_mb: 40000,
                util_pct: 100,
                bus_id: "00000000:07:00.0".into(),
                procs: vec![crate::probe::GpuProc {
                    pid: 111,
                    user: "alice".to_string(),
                    mem_mb: 40000,
                }],
            }],
            ..free_snapshot()
        }
    }

    fn manager() -> (Arc<TaskManager>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let state = dir.path().join("state");
        std::fs::create_dir_all(&state).unwrap();
        let journal = TaskJournal::open(&state.join(crate::journal::JOURNAL_FILE)).unwrap();
        (
            Arc::new(TaskManager::new(vault, journal, "tester".to_string())),
            dir,
        )
    }

    fn spec(program: &str, script: &str) -> TaskSpec {
        TaskSpec {
            prompt: "train the model".to_string(),
            title: Some("smoke".to_string()),
            launch: LaunchSpec {
                program: program.to_string(),
                args: vec!["-c".to_string(), script.to_string()],
                env: Default::default(),
            },
            resources: ResourceReqs::default(),
            max_duration_secs: 60,
        }
    }

    async fn submit_ok(manager: &TaskManager, spec: TaskSpec, key: Option<&str>) -> TaskRecord {
        manager
            .submit(SubmitRequest {
                spec,
                agent_label: "opencode".to_string(),
                destination: "gpu-lab".to_string(),
                idempotency_key: key.map(str::to_string),
                force: false,
            })
            .await
            .unwrap()
            .record
    }

    /// Poll until the task reaches a terminal state (bounded).
    async fn wait_terminal(manager: &TaskManager, id: &str) -> TaskRecord {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(record) = manager.get_task(id).unwrap() {
                if record.status.is_terminal() {
                    return record;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "task never finished"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn wait_running(manager: &TaskManager, id: &str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while manager.get_task(id).unwrap().unwrap().status != TaskStatus::Running {
            assert!(tokio::time::Instant::now() < deadline, "task never started");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test]
    async fn submit_run_succeeds_with_events_artifacts_and_run_md() {
        let (manager, dir) = manager();
        manager.seed_snapshot(free_snapshot());
        let record = submit_ok(
            &manager,
            spec("/bin/sh", "echo epoch-1; echo done"),
            Some("key-1"),
        )
        .await;
        assert_eq!(record.status, TaskStatus::Queued);

        // Idempotent replay returns the same record.
        let replay = submit_ok(&manager, spec("/bin/sh", "echo x"), Some("key-1")).await;
        assert_eq!(replay.id, record.id);

        manager.tick().await;
        let finished = wait_terminal(&manager, record.id.as_str()).await;
        assert_eq!(finished.status, TaskStatus::Succeeded);
        assert_eq!(finished.result.as_ref().unwrap().exit_code, Some(0));

        let events: Vec<TaskEvent> = manager.events_after(record.id.as_str(), 0).unwrap();
        let kinds: Vec<&str> = events.iter().map(|event| event.r#type.as_str()).collect();
        assert!(kinds.contains(&"queued"));
        assert!(kinds.contains(&"started"));
        assert!(kinds.contains(&"stdout"));
        assert!(kinds.contains(&"completed"));
        assert!(kinds.contains(&"artifact"));
        let stdout: Vec<&str> = events
            .iter()
            .filter(|event| event.r#type == "stdout")
            .filter_map(|event| event.text.as_deref())
            .collect();
        assert!(stdout.contains(&"done"));

        let experiments = dir.path().join("vault").join(EXPERIMENTS_DIR);
        let run_md = experiments.join(record.id.as_str()).join("RUN.md");
        assert!(run_md.is_file());
        let body = std::fs::read_to_string(&run_md).unwrap();
        assert!(body.contains("# smoke"));
        assert!(body.contains("Status: succeeded"));
        assert!(finished.artifacts.iter().any(|a| a.ends_with("RUN.md")));
        assert!(experiments
            .join(record.id.as_str())
            .join(RECORD_FILE)
            .is_file());
    }

    #[tokio::test]
    async fn held_task_is_promoted_when_resources_free() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(busy_snapshot());
        let mut held_spec = spec("/bin/sh", "echo hi");
        held_spec.resources = ResourceReqs {
            gpus: 1,
            ..Default::default()
        };
        let record = submit_ok(&manager, held_spec, None).await;
        assert_eq!(record.status, TaskStatus::Held);
        assert!(record
            .status_reason
            .as_deref()
            .unwrap()
            .contains("needs 1 GPU"));

        // Still held while busy.
        manager.tick().await;
        assert_eq!(
            manager
                .get_task(record.id.as_str())
                .unwrap()
                .unwrap()
                .status,
            TaskStatus::Held
        );

        // Free up: the supervisor promotes and starts it.
        manager.seed_snapshot(free_snapshot());
        manager.tick().await;
        let finished = wait_terminal(&manager, record.id.as_str()).await;
        assert_eq!(finished.status, TaskStatus::Succeeded);
    }

    #[tokio::test]
    async fn cancel_terminates_a_running_task() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(free_snapshot());
        let record = submit_ok(&manager, spec("/bin/sh", "echo start; sleep 30"), None).await;
        manager.tick().await;
        wait_running(&manager, record.id.as_str()).await;
        let cancelled = manager.cancel(record.id.as_str()).await.unwrap();
        assert_eq!(cancelled.status, TaskStatus::Cancelled);
        // Cancelling again reports the terminal state.
        let err = manager.cancel(record.id.as_str()).await.unwrap_err();
        assert_eq!(err.code(), "task_already_finished");
    }

    #[tokio::test]
    async fn timeout_fails_a_runaway_task() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(free_snapshot());
        let mut slow = spec("/bin/sh", "echo start; sleep 30");
        slow.max_duration_secs = 1;
        let record = submit_ok(&manager, slow, None).await;
        manager.tick().await;
        let finished = wait_terminal(&manager, record.id.as_str()).await;
        assert_eq!(finished.status, TaskStatus::Failed);
        assert!(finished
            .status_reason
            .as_deref()
            .unwrap()
            .contains("max duration"));
    }

    #[tokio::test]
    async fn non_zero_exit_fails_and_spawn_errors_are_terminal() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(free_snapshot());
        let record = submit_ok(&manager, spec("/bin/sh", "echo boom >&2; exit 3"), None).await;
        manager.tick().await;
        let finished = wait_terminal(&manager, record.id.as_str()).await;
        assert_eq!(finished.status, TaskStatus::Failed);
        assert_eq!(finished.result.as_ref().unwrap().exit_code, Some(3));

        let missing = submit_ok(&manager, spec("/no/such/program-xyz", "x"), None).await;
        manager.tick().await;
        let finished = wait_terminal(&manager, missing.id.as_str()).await;
        assert_eq!(finished.status, TaskStatus::Failed);
        assert!(finished
            .status_reason
            .as_deref()
            .unwrap()
            .contains("spawn failed"));
    }

    #[tokio::test]
    async fn force_bypasses_the_resource_gate() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(busy_snapshot());
        let mut gpu_spec = spec("/bin/sh", "echo forced");
        gpu_spec.resources = ResourceReqs {
            gpus: 1,
            ..Default::default()
        };
        let record = manager
            .submit(SubmitRequest {
                spec: gpu_spec,
                agent_label: "opencode".to_string(),
                destination: "gpu-lab".to_string(),
                idempotency_key: None,
                force: true,
            })
            .await
            .unwrap()
            .record;
        assert_eq!(record.status, TaskStatus::Queued);
    }

    #[tokio::test]
    async fn reconcile_fails_orphans_from_a_previous_daemon_life() {
        let (manager, _dir) = manager();
        manager.seed_snapshot(free_snapshot());
        let record = submit_ok(&manager, spec("/bin/sh", "sleep 30"), None).await;
        manager.tick().await;
        wait_running(&manager, record.id.as_str()).await;
        // Simulate a daemon restart by calling reconcile directly.
        manager.reconcile_on_start();
        let record = manager.get_task(record.id.as_str()).unwrap().unwrap();
        assert_eq!(record.status, TaskStatus::Failed);
        assert!(record
            .status_reason
            .as_deref()
            .unwrap()
            .contains("node restarted"));
    }
}
