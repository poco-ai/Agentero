//! Non-blocking background shell task engine (`BackgroundManager`, `task_output`, `task_stop`).
//!
//! Commands launched via `bash(..., background: true)` run in their own process
//! group (Unix) or Windows Job Object (`agentero_core::process::ProcessTree`),
//! with lightweight async reader tasks draining stdout + stderr into a bounded
//! ring buffer (`MAX_LOG_BYTES`). All active background jobs and their process
//! trees are terminated cleanly on `task_stop`, `stop_all`, or when the last
//! handle to [`BackgroundManager`] drops.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// Maximum number of concurrently running background jobs per session.
pub const MAX_ACTIVE_JOBS: usize = 12;
/// Maximum total tracked jobs (active + finished) before oldest finished entries are reaped.
pub const MAX_TOTAL_JOBS: usize = 24;
/// Bounded per-job combined stdout/stderr ring buffer size (128 KiB).
pub const MAX_LOG_BYTES: usize = 128 * 1024;

const DEFAULT_TAIL_CHARS: usize = 8_000;
const MIN_TAIL_CHARS: usize = 200;
const MAX_TAIL_CHARS: usize = 30_000;
const MAX_WAIT_SECONDS: u64 = 30;
const POLL_INTERVAL: Duration = Duration::from_millis(200);
const STOP_SNIPPET_CHARS: usize = 2_000;

/// Lifecycle state of a background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BgStatus {
    Running,
    Completed(i32),
    Failed(i32),
    Stopped,
}

impl BgStatus {
    pub fn is_running(&self) -> bool {
        matches!(self, Self::Running)
    }

    pub fn is_finished(&self) -> bool {
        !self.is_running()
    }
}

impl fmt::Display for BgStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Running => f.write_str("running"),
            Self::Completed(code) => write!(f, "completed (exit {code})"),
            Self::Failed(code) => write!(f, "failed (exit {code})"),
            Self::Stopped => f.write_str("stopped"),
        }
    }
}

/// Metadata returned immediately when a background job starts.
#[derive(Debug, Clone)]
pub struct BgJobInfo {
    pub id: String,
    pub label: String,
    pub workdir: PathBuf,
    pub pid: Option<u32>,
}

/// Compact status entry returned by [`BackgroundManager::list_jobs`].
#[derive(Debug, Clone)]
pub struct BgJobSummary {
    pub id: String,
    pub label: String,
    pub workdir: PathBuf,
    pub pid: Option<u32>,
    pub status: BgStatus,
    pub elapsed: Duration,
    pub total_bytes: usize,
}

/// Output snapshot returned by [`BackgroundManager::read_output`].
#[derive(Debug, Clone)]
pub struct BgOutputSnapshot {
    pub id: String,
    pub label: String,
    pub workdir: PathBuf,
    pub status: BgStatus,
    pub elapsed: Duration,
    pub output: String,
    pub dropped_bytes: usize,
    pub total_bytes: usize,
    pub incremental: bool,
    pub truncated: bool,
}

struct BgJobShared {
    /// Live OS PID cleared immediately on reap or termination so we never signal a recycled PID.
    live_pid: Option<u32>,
    status: BgStatus,
    started_at: Instant,
    finished_at: Option<Instant>,
    log: VecDeque<u8>,
    dropped_bytes: usize,
    total_bytes: usize,
    read_cursor: usize,
}

impl BgJobShared {
    fn elapsed(&self) -> Duration {
        match self.finished_at {
            Some(end) => end.saturating_duration_since(self.started_at),
            None => self.started_at.elapsed(),
        }
    }

    fn append_log(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        if bytes.len() >= MAX_LOG_BYTES {
            let skip = bytes.len() - MAX_LOG_BYTES;
            self.dropped_bytes = self.dropped_bytes.saturating_add(self.log.len() + skip);
            self.log.clear();
            self.log.extend(&bytes[skip..]);
            return;
        }
        self.log.extend(bytes);
        if self.log.len() > MAX_LOG_BYTES {
            let excess = self.log.len() - MAX_LOG_BYTES;
            self.log.drain(..excess);
            self.dropped_bytes = self.dropped_bytes.saturating_add(excess);
        }
    }
}

struct BgJob {
    seq: u64,
    id: String,
    label: String,
    workdir: PathBuf,
    pid: Option<u32>,
    shared: Arc<Mutex<BgJobShared>>,
    stop_token: CancellationToken,
    done_notify: Arc<Notify>,
    reaped_notify: Arc<Notify>,
}

struct BackgroundInner {
    jobs: Mutex<HashMap<String, BgJob>>,
    next_seq: AtomicU64,
}

impl Drop for BackgroundInner {
    fn drop(&mut self) {
        stop_all_locked(&self.jobs);
    }
}

/// Thread-safe per-session manager for background shell jobs.
///
/// Cloning shares the same job registry; when the last reference drops, all
/// still-running background jobs and their process trees are terminated cleanly.
#[derive(Clone)]
pub struct BackgroundManager {
    inner: Arc<BackgroundInner>,
}

impl Default for BackgroundManager {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for BackgroundManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.inner.jobs.lock().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("BackgroundManager")
            .field("jobs", &count)
            .finish()
    }
}

/// Terminate an entire process group on Unix (safe/idempotent if already dead).
#[cfg(unix)]
pub(crate) fn kill_process_tree(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    if pid == 0 || pid > i32::MAX as u32 {
        return;
    }
    let pgid = pid as libc::pid_t;
    // SAFETY: plain POSIX syscall targeting the child's dedicated process group
    // created via `Command::process_group(0)`. A stale pgid returns ESRCH.
    unsafe {
        libc::killpg(pgid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
pub(crate) fn kill_process_tree(_pid: Option<u32>) {
    // On Windows, `agentero_core::process::ProcessTree` binds the child to a
    // kill-on-close Job Object, so `start_kill()` / drop terminates descendants.
}

fn exit_status_to_bg_status(status: std::process::ExitStatus) -> BgStatus {
    match status.code() {
        Some(0) => BgStatus::Completed(0),
        Some(code) => BgStatus::Failed(code),
        None => {
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                let code = status.signal().map(|sig| 128 + sig).unwrap_or(-1);
                BgStatus::Failed(code)
            }
            #[cfg(not(unix))]
            {
                BgStatus::Failed(-1)
            }
        }
    }
}

/// Return the number of trailing bytes (0..=3) that form an incomplete UTF-8
/// code point at the end of `slice`.
fn trailing_incomplete_utf8_len(slice: &[u8]) -> usize {
    let len = slice.len();
    if len == 0 {
        return 0;
    }
    // Walk back up to 3 bytes looking for a leading byte of a multi-byte char.
    let max_back = len.min(3);
    for back in 1..=max_back {
        let b = slice[len - back];
        if (b & 0b1000_0000) == 0 {
            // Pure ASCII byte -> everything up to here is complete.
            return 0;
        }
        if (b & 0b1100_0000) != 0b1000_0000 {
            // Found a UTF-8 lead byte at `len - back`.
            let expected = if (b & 0b1110_0000) == 0b1100_0000 {
                2
            } else if (b & 0b1111_0000) == 0b1110_0000 {
                3
            } else if (b & 0b1111_1000) == 0b1111_0000 {
                4
            } else {
                return 0;
            };
            return if back < expected { back } else { 0 };
        }
    }
    0
}

fn trim_evicted_utf8_prefix(slice: &[u8]) -> &[u8] {
    let mut skip = 0usize;
    while skip < slice.len() && skip < 3 && (slice[skip] & 0b1100_0000) == 0b1000_0000 {
        skip += 1;
    }
    &slice[skip..]
}

fn take_tail_chars(text: &str, max_chars: usize) -> (String, bool) {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return (text.to_string(), false);
    }
    let skip = char_count - max_chars;
    let start_byte = text
        .char_indices()
        .nth(skip)
        .map(|(idx, _)| idx)
        .unwrap_or(text.len());
    (text[start_byte..].to_string(), true)
}

async fn drain_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    shared: Arc<Mutex<BgJobShared>>,
) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                st.append_log(&buf[..n]);
            }
        }
    }
}

fn stop_all_locked(jobs_mutex: &Mutex<HashMap<String, BgJob>>) {
    let jobs = jobs_mutex.lock().unwrap_or_else(|e| e.into_inner());
    for job in jobs.values() {
        let was_running = {
            let mut st = job.shared.lock().unwrap_or_else(|e| e.into_inner());
            if st.status.is_running() {
                st.status = BgStatus::Stopped;
                st.finished_at = Some(Instant::now());
                let live_pid = st.live_pid.take();
                kill_process_tree(live_pid);
                true
            } else {
                false
            }
        };
        if was_running {
            job.stop_token.cancel();
            job.done_notify.notify_waiters();
        }
    }
}

impl BackgroundManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(BackgroundInner {
                jobs: Mutex::new(HashMap::new()),
                next_seq: AtomicU64::new(0),
            }),
        }
    }

    /// Spawn `cmd` in the background, capturing stdout/stderr into a bounded ring
    /// buffer and tracking its process group for clean teardown.
    pub fn start(
        &self,
        mut cmd: tokio::process::Command,
        label: String,
        workdir: PathBuf,
    ) -> Result<BgJobInfo, String> {
        let handle = tokio::runtime::Handle::try_current()
            .map_err(|_| "no active Tokio runtime for background job".to_string())?;

        let mut jobs = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());

        // Enforce active job cap.
        let active_count = jobs
            .values()
            .filter(|job| {
                job.shared
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .status
                    .is_running()
            })
            .count();
        if active_count >= MAX_ACTIVE_JOBS {
            return Err(format!(
                "maximum active background jobs reached ({active_count}/{MAX_ACTIVE_JOBS}); \
                 stop an existing job with `task_stop` before starting another"
            ));
        }

        // Auto-reap oldest finished jobs when total entries would exceed MAX_TOTAL_JOBS.
        if jobs.len() >= MAX_TOTAL_JOBS {
            let mut finished: Vec<(String, Instant, u64)> = jobs
                .iter()
                .filter_map(|(id, job)| {
                    let st = job.shared.lock().unwrap_or_else(|e| e.into_inner());
                    if st.status.is_finished() {
                        let ts = st.finished_at.unwrap_or(st.started_at);
                        Some((id.clone(), ts, job.seq))
                    } else {
                        None
                    }
                })
                .collect();
            finished.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.2.cmp(&b.2)));
            let to_remove = jobs.len().saturating_sub(MAX_TOTAL_JOBS - 1);
            for (id, _, _) in finished.into_iter().take(to_remove) {
                jobs.remove(&id);
            }
        }

        cmd.current_dir(&workdir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        agentero_core::process::hide_console_window_tokio(&mut cmd);

        let mut child = agentero_core::process::ProcessTree::spawn(&mut cmd)
            .map_err(|e| format!("failed to spawn background process: {e}"))?;
        let pid = child.id();
        let stdout = child.stdout().take();
        let stderr = child.stderr().take();

        let seq = self.inner.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let id = format!("bg-{seq}");
        let shared = Arc::new(Mutex::new(BgJobShared {
            live_pid: pid,
            status: BgStatus::Running,
            started_at: Instant::now(),
            finished_at: None,
            log: VecDeque::new(),
            dropped_bytes: 0,
            total_bytes: 0,
            read_cursor: 0,
        }));
        let stop_token = CancellationToken::new();
        let done_notify = Arc::new(Notify::new());
        let reaped_notify = Arc::new(Notify::new());

        let out_shared = Arc::clone(&shared);
        let out_task = handle.spawn(async move {
            if let Some(reader) = stdout {
                drain_stream(reader, out_shared).await;
            }
        });
        let err_shared = Arc::clone(&shared);
        let err_task = handle.spawn(async move {
            if let Some(reader) = stderr {
                drain_stream(reader, err_shared).await;
            }
        });

        let sup_shared = Arc::clone(&shared);
        let sup_stop = stop_token.clone();
        let sup_notify = Arc::clone(&done_notify);
        let sup_reaped = Arc::clone(&reaped_notify);
        handle.spawn(async move {
            let mut out_task = out_task;
            let mut err_task = err_task;

            enum Outcome {
                Exited(std::io::Result<std::process::ExitStatus>),
                Stopped,
            }

            let outcome = tokio::select! {
                res = child.wait() => Outcome::Exited(res),
                () = sup_stop.cancelled() => Outcome::Stopped,
            };

            let was_stopped = matches!(outcome, Outcome::Stopped);
            let final_status = match outcome {
                Outcome::Exited(Ok(status)) => exit_status_to_bg_status(status),
                Outcome::Exited(Err(_)) => BgStatus::Failed(-1),
                Outcome::Stopped => {
                    let live_pid = {
                        let mut st = sup_shared.lock().unwrap_or_else(|e| e.into_inner());
                        st.live_pid.take()
                    };
                    kill_process_tree(live_pid);
                    let _ = child.start_kill();
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                    BgStatus::Stopped
                }
            };

            // Bound pipe drain so grandchildren inheriting stdout/stderr cannot
            // stall completion indefinitely. Keep `live_pid` alive during this
            // window so `stop()` can still kill lingering grandchildren.
            let drain_budget = if was_stopped {
                Duration::from_millis(250)
            } else {
                Duration::from_secs(2)
            };
            let drained = {
                let drain_all = async {
                    let _ = (&mut out_task).await;
                    let _ = (&mut err_task).await;
                };
                tokio::select! {
                    () = drain_all => true,
                    () = tokio::time::sleep(drain_budget) => false,
                    () = sup_stop.cancelled(), if !was_stopped => false,
                }
            };
            if !drained {
                out_task.abort();
                err_task.abort();
                // If `stop()` interrupted draining after the root shell exited,
                // terminate any lingering grandchildren in the process group.
                if !was_stopped && sup_stop.is_cancelled() {
                    let live_pid = {
                        let mut st = sup_shared.lock().unwrap_or_else(|e| e.into_inner());
                        st.live_pid.take()
                    };
                    kill_process_tree(live_pid);
                }
            }

            {
                let mut st = sup_shared.lock().unwrap_or_else(|e| e.into_inner());
                st.live_pid = None;
                if st.status.is_running() {
                    st.status = final_status;
                    st.finished_at = Some(Instant::now());
                }
            }
            sup_notify.notify_waiters();
            sup_reaped.notify_waiters();
        });

        jobs.insert(
            id.clone(),
            BgJob {
                seq,
                id: id.clone(),
                label: label.clone(),
                workdir: workdir.clone(),
                pid,
                shared,
                stop_token,
                done_notify,
                reaped_notify,
            },
        );

        Ok(BgJobInfo {
            id,
            label,
            workdir,
            pid,
        })
    }

    /// Wait up to `wait` for `job_id` to finish, waking immediately on completion
    /// or cancellation and polling gently every 200ms.
    pub async fn wait_for_job(
        &self,
        job_id: &str,
        wait: Duration,
        cancel: &CancellationToken,
    ) -> Result<BgStatus, String> {
        let (shared, done_notify) = {
            let jobs = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job) = jobs.get(job_id) else {
                return Err(format!("unknown background job `{job_id}`"));
            };
            (Arc::clone(&job.shared), Arc::clone(&job.done_notify))
        };

        let initial = shared.lock().unwrap_or_else(|e| e.into_inner()).status;
        if initial.is_finished() || wait.is_zero() {
            return Ok(initial);
        }

        let deadline = Instant::now() + wait;
        loop {
            let notified = done_notify.notified();
            tokio::pin!(notified);
            let _ = notified.as_mut().enable();
            let status = shared.lock().unwrap_or_else(|e| e.into_inner()).status;
            if status.is_finished() {
                return Ok(status);
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(status);
            };
            let sleep_for = remaining.min(POLL_INTERVAL);
            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep(sleep_for) => {}
                () = cancel.cancelled() => {
                    return Ok(shared.lock().unwrap_or_else(|e| e.into_inner()).status);
                }
            }
        }
    }

    /// Read buffered output and current status for `job_id`.
    ///
    /// When `incremental` is true, returns only bytes produced since the
    /// previous incremental read and advances the per-job cursor.
    pub fn read_output(
        &self,
        job_id: &str,
        tail_chars: usize,
        incremental: bool,
    ) -> Result<BgOutputSnapshot, String> {
        let (id, label, workdir, shared) = {
            let jobs = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job) = jobs.get(job_id) else {
                return Err(format!("unknown background job `{job_id}`"));
            };
            (
                job.id.clone(),
                job.label.clone(),
                job.workdir.clone(),
                Arc::clone(&job.shared),
            )
        };

        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
        let status = st.status;
        let elapsed = st.elapsed();
        let total_bytes = st.total_bytes;

        let (slice_start, reported_dropped, start_was_evicted) = if incremental {
            let cursor = st.read_cursor;
            if cursor <= st.dropped_bytes {
                let missed = st.dropped_bytes - cursor;
                (0usize, missed, st.dropped_bytes > 0)
            } else {
                let rel = (cursor - st.dropped_bytes).min(st.log.len());
                (rel, 0usize, false)
            }
        } else {
            (0usize, st.dropped_bytes, st.dropped_bytes > 0)
        };

        let buf = st.log.make_contiguous();
        let mut slice = &buf[slice_start..];
        if start_was_evicted && slice_start == 0 {
            slice = trim_evicted_utf8_prefix(slice);
        }
        // Hold back incomplete trailing multi-byte UTF-8 sequences during
        // incremental reads while the job is still running so CJK/emoji
        // characters split across chunk boundaries never turn into U+FFFD.
        let held_back = if incremental && status.is_running() {
            trailing_incomplete_utf8_len(slice)
        } else {
            0
        };
        if held_back > 0 {
            slice = &slice[..slice.len() - held_back];
        }

        let decoded = String::from_utf8_lossy(slice);
        let (output, truncated) = take_tail_chars(&decoded, tail_chars);

        if incremental {
            st.read_cursor = st.total_bytes.saturating_sub(held_back);
        }

        Ok(BgOutputSnapshot {
            id,
            label,
            workdir,
            status,
            elapsed,
            output,
            dropped_bytes: reported_dropped,
            total_bytes,
            incremental,
            truncated,
        })
    }

    /// List all tracked background jobs ordered by creation sequence.
    pub fn list_jobs(&self) -> Vec<BgJobSummary> {
        let jobs = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries: Vec<(u64, BgJobSummary)> = jobs
            .values()
            .map(|job| {
                let st = job.shared.lock().unwrap_or_else(|e| e.into_inner());
                (
                    job.seq,
                    BgJobSummary {
                        id: job.id.clone(),
                        label: job.label.clone(),
                        workdir: job.workdir.clone(),
                        pid: job.pid,
                        status: st.status,
                        elapsed: st.elapsed(),
                        total_bytes: st.total_bytes,
                    },
                )
            })
            .collect();
        entries.sort_by_key(|(seq, _)| *seq);
        entries.into_iter().map(|(_, summary)| summary).collect()
    }

    /// Stop `job_id` (and its entire process tree) cleanly and return a status
    /// summary with the trailing log snippet.
    pub fn stop(&self, job_id: &str) -> Result<String, String> {
        let (report, _, _) = self.stop_inner(job_id)?;
        Ok(report)
    }

    /// Async variant of [`Self::stop`] that waits briefly for the supervisor
    /// task to finish reaping the child (critical on Windows where Job Object
    /// teardown happens inside the supervisor's `child.start_kill()` / drop).
    pub async fn stop_async(&self, job_id: &str) -> Result<String, String> {
        let (report, was_running, reaped_notify) = self.stop_inner(job_id)?;
        if was_running {
            let notified = reaped_notify.notified();
            let _ = tokio::time::timeout(Duration::from_millis(500), notified).await;
        }
        Ok(report)
    }

    fn stop_inner(&self, job_id: &str) -> Result<(String, bool, Arc<Notify>), String> {
        let (id, label, shared, stop_token, done_notify, reaped_notify) = {
            let jobs = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job) = jobs.get(job_id) else {
                return Err(format!("unknown background job `{job_id}`"));
            };
            (
                job.id.clone(),
                job.label.clone(),
                Arc::clone(&job.shared),
                job.stop_token.clone(),
                Arc::clone(&job.done_notify),
                Arc::clone(&job.reaped_notify),
            )
        };

        let (was_running, final_status, elapsed, snippet) = {
            let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
            let was_running = st.status.is_running();
            if was_running {
                st.status = BgStatus::Stopped;
                st.finished_at = Some(Instant::now());
                let live_pid = st.live_pid.take();
                kill_process_tree(live_pid);
            }
            let final_status = st.status;
            let elapsed = st.elapsed();
            let dropped = st.dropped_bytes;
            let buf = st.log.make_contiguous();
            let slice = if dropped > 0 {
                trim_evicted_utf8_prefix(buf)
            } else {
                buf
            };
            let decoded = String::from_utf8_lossy(slice);
            let (tail, _) = take_tail_chars(&decoded, STOP_SNIPPET_CHARS);
            (was_running, final_status, elapsed, tail)
        };

        if was_running {
            stop_token.cancel();
            done_notify.notify_waiters();
        }

        let action = if was_running {
            format!(
                "Stopped background job `{id}` ({final_status} · {:.1}s): {label}",
                elapsed.as_secs_f32()
            )
        } else {
            format!(
                "Background job `{id}` had already finished ({final_status} · {:.1}s): {label}",
                elapsed.as_secs_f32()
            )
        };
        let trimmed = snippet.trim_end();
        let report = if trimmed.is_empty() {
            action
        } else {
            format!("{action}\n\nLast output:\n{trimmed}")
        };
        Ok((report, was_running, reaped_notify))
    }

    /// Terminate every currently running background job cleanly.
    pub fn stop_all(&self) {
        stop_all_locked(&self.inner.jobs);
    }
}

/// `task_output`: inspect status and logs of a background command, or list all
/// background jobs when `job_id` is omitted.
pub struct TaskOutputTool;

#[async_trait]
impl Tool for TaskOutputTool {
    fn name(&self) -> &str {
        "task_output"
    }

    fn description(&self) -> String {
        "Inspect the status and captured output of a background shell job started with \
         `bash(..., background: true)`. Omit `job_id` to list all background jobs with \
         their status and runtime. Optionally pass `wait_seconds` (0–30) to wait for a \
         running job to finish before reading output, `tail_chars` (200–30000, default \
         8000), or `incremental: true` to read only new output since the last read."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Background job ID (e.g. `bg-1`). Omit to list all background jobs."
                },
                "tail_chars": {
                    "type": "integer",
                    "minimum": MIN_TAIL_CHARS,
                    "maximum": MAX_TAIL_CHARS,
                    "default": DEFAULT_TAIL_CHARS,
                    "description": "Maximum number of trailing characters to return (default 8000, clamped 200..30000)."
                },
                "wait_seconds": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": MAX_WAIT_SECONDS,
                    "default": 0,
                    "description": "Seconds to wait for the job to complete before returning (0..30, default 0)."
                },
                "incremental": {
                    "type": "boolean",
                    "default": false,
                    "description": "When true, return only output produced since the previous incremental read."
                }
            },
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }

    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        match args
            .get("job_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => format!("Task output · {id}"),
            None => "List background tasks".into(),
        }
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let job_id = args
            .get("job_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let Some(job_id) = job_id else {
            let jobs = ctx.background.list_jobs();
            if jobs.is_empty() {
                return ToolOutput::ok("No background jobs.");
            }
            let running = jobs.iter().filter(|j| j.status.is_running()).count();
            let mut lines = vec![format!(
                "Background jobs ({} total, {running} running):",
                jobs.len()
            )];
            for job in jobs {
                lines.push(format!(
                    "- {} [{} · {:.1}s · {} B] — {}",
                    job.id,
                    job.status,
                    job.elapsed.as_secs_f32(),
                    job.total_bytes,
                    job.label
                ));
            }
            return ToolOutput::ok(lines.join("\n"));
        };

        let tail_chars = args
            .get("tail_chars")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TAIL_CHARS as u64)
            .clamp(MIN_TAIL_CHARS as u64, MAX_TAIL_CHARS as u64) as usize;
        let wait_secs = args
            .get("wait_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(MAX_WAIT_SECONDS);
        let incremental = args
            .get("incremental")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if wait_secs > 0 {
            if let Err(e) = ctx
                .background
                .wait_for_job(job_id, Duration::from_secs(wait_secs), &ctx.cancel)
                .await
            {
                return ToolOutput::error(e);
            }
        }

        let snap = match ctx.background.read_output(job_id, tail_chars, incremental) {
            Ok(s) => s,
            Err(e) => return ToolOutput::error(e),
        };

        let mut header = format!(
            "[job {} · {} · {:.1}s · {} B] {}",
            snap.id,
            snap.status,
            snap.elapsed.as_secs_f32(),
            snap.total_bytes,
            snap.label
        );
        if snap.dropped_bytes > 0 {
            header.push_str(&format!(
                "\n[{} earlier bytes evicted from {} KiB ring buffer]",
                snap.dropped_bytes,
                MAX_LOG_BYTES / 1024
            ));
        }
        if snap.truncated {
            header.push_str(&format!("\n[showing last {tail_chars} chars]"));
        }

        let trimmed = snap.output.trim_end();
        let body = if trimmed.is_empty() {
            if snap.incremental {
                "(no new output since last read)".to_string()
            } else if snap.status.is_running() {
                "(no output yet)".to_string()
            } else {
                "(no output)".to_string()
            }
        } else {
            ctx.cap_tool_output("task_output", trimmed, MAX_TOOL_OUTPUT_CHARS)
        };

        ToolOutput::ok(format!("{header}\n{body}"))
    }
}

/// `task_stop`: terminate a running background job and its process tree.
pub struct TaskStopTool;

#[async_trait]
impl Tool for TaskStopTool {
    fn name(&self) -> &str {
        "task_stop"
    }

    fn description(&self) -> String {
        "Stop a running background job (and its entire process tree) started by \
         `bash(..., background: true)` and return its final status and last output snippet."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Background job ID to stop (e.g. `bg-1`)."
                }
            },
            "required": ["job_id"],
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Execute
    }

    fn effect(&self) -> ToolEffect {
        ToolEffect::Exec
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        match args
            .get("job_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => format!("Stop task · {id}"),
            None => "Stop background task".into(),
        }
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(job_id) = args
            .get("job_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return ToolOutput::error("missing required argument `job_id`");
        };
        match ctx.background.stop_async(job_id).await {
            Ok(report) => ToolOutput::ok(report),
            Err(e) => ToolOutput::error(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_buffer_evicts_oldest_bytes_and_tail_chars_preserves_utf8() {
        let mut shared = BgJobShared {
            live_pid: None,
            status: BgStatus::Running,
            started_at: Instant::now(),
            finished_at: None,
            log: VecDeque::new(),
            dropped_bytes: 0,
            total_bytes: 0,
            read_cursor: 0,
        };
        let chunk = vec![b'a'; 64 * 1024];
        shared.append_log(&chunk);
        shared.append_log(&chunk);
        shared.append_log(b"tail-marker");
        assert_eq!(shared.log.len(), MAX_LOG_BYTES);
        assert_eq!(shared.dropped_bytes, 11);
        assert_eq!(shared.total_bytes, MAX_LOG_BYTES + 11);
        let text = String::from_utf8_lossy(shared.log.make_contiguous());
        assert!(text.ends_with("tail-marker"));

        let (tail, truncated) = take_tail_chars("科研测试🚀hello", 6);
        assert!(truncated);
        assert_eq!(tail, "🚀hello");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_short_command_and_reads_full_and_incremental_output() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = BackgroundManager::new();
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.args(["-c", "echo hello_stdout; echo hello_stderr 1>&2"]);

        let info = mgr
            .start(cmd, "short echo".into(), dir.path().to_path_buf())
            .expect("start background job");
        let status = mgr
            .wait_for_job(&info.id, Duration::from_secs(5), &CancellationToken::new())
            .await
            .expect("wait for job");
        assert_eq!(status, BgStatus::Completed(0));

        let full = mgr.read_output(&info.id, 8_000, false).expect("read full");
        assert_eq!(full.status, BgStatus::Completed(0));
        assert!(full.output.contains("hello_stdout"), "{}", full.output);
        assert!(full.output.contains("hello_stderr"), "{}", full.output);
        assert!(!full.truncated);

        let inc1 = mgr.read_output(&info.id, 8_000, true).expect("read inc1");
        assert!(inc1.output.contains("hello_stdout"), "{}", inc1.output);
        let inc2 = mgr.read_output(&info.id, 8_000, true).expect("read inc2");
        assert!(
            inc2.output.is_empty(),
            "expected empty incremental read: {}",
            inc2.output
        );

        let jobs = mgr.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, info.id);
        assert_eq!(jobs[0].status, BgStatus::Completed(0));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stops_long_running_process_tree_without_leaking() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = BackgroundManager::new();
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.args(["-c", "echo ready; sleep 30 & sleep 30"]);

        let info = mgr
            .start(cmd, "long sleep tree".into(), dir.path().to_path_buf())
            .expect("start sleep job");

        // Wait until the child has started and flushed "ready".
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snap = mgr.read_output(&info.id, 4_000, false).expect("poll");
            if snap.output.contains("ready") {
                assert_eq!(snap.status, BgStatus::Running);
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for job start");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let report = mgr.stop(&info.id).expect("stop job");
        assert!(report.contains("Stopped"), "{report}");
        assert!(report.contains("ready"), "{report}");

        let after = mgr
            .read_output(&info.id, 4_000, false)
            .expect("read after stop");
        assert_eq!(after.status, BgStatus::Stopped);

        // Verify the entire process group (shell + grandchild `sleep 30`) is gone.
        if let Some(pid) = info.pid {
            let reap_deadline = Instant::now() + Duration::from_secs(3);
            loop {
                // SAFETY: signal 0 only probes process-group existence without sending a signal.
                let alive = unsafe { libc::killpg(pid as libc::pid_t, 0) } == 0;
                if !alive {
                    break;
                }
                assert!(
                    Instant::now() < reap_deadline,
                    "process group {pid} still alive after stop"
                );
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enforces_active_cap_and_reaps_finished_jobs() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = BackgroundManager::new();
        let cancel = CancellationToken::new();

        // Run 26 short jobs in small batches and verify total tracked entries cap at MAX_TOTAL_JOBS.
        for batch in 0..4 {
            let count = if batch == 3 { 5 } else { 7 };
            let mut ids = Vec::new();
            for i in 0..count {
                let mut cmd = tokio::process::Command::new("/bin/sh");
                cmd.args(["-c", "true"]);
                let info = mgr
                    .start(cmd, format!("batch-{batch}-{i}"), dir.path().to_path_buf())
                    .expect("start short job");
                ids.push(info.id);
            }
            for id in ids {
                let st = mgr
                    .wait_for_job(&id, Duration::from_secs(5), &cancel)
                    .await
                    .expect("wait short job");
                assert_eq!(st, BgStatus::Completed(0));
            }
        }
        assert!(mgr.list_jobs().len() <= MAX_TOTAL_JOBS);

        // Fill all MAX_ACTIVE_JOBS slots and verify the next launch is rejected.
        for i in 0..MAX_ACTIVE_JOBS {
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.args(["-c", "sleep 30"]);
            mgr.start(cmd, format!("sleeper-{i}"), dir.path().to_path_buf())
                .expect("start active sleeper");
        }
        let mut overflow = tokio::process::Command::new("/bin/sh");
        overflow.args(["-c", "sleep 30"]);
        let err = mgr
            .start(overflow, "overflow".into(), dir.path().to_path_buf())
            .expect_err("expected active cap rejection");
        assert!(err.contains("maximum active background jobs"), "{err}");

        mgr.stop_all();
        assert!(mgr.list_jobs().iter().all(|j| j.status.is_finished()));
    }
}
