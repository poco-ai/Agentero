//! Priority lane queues, concurrency caps, dependency readiness, and
//! locked state transitions for [`JobCenter`](super::scheduler::JobCenter).

use super::cancel::TaskCancelRegistration;
use super::types::{
    is_terminal_state, BackfillProbe, DepPolicy, Job, JobId, JobKey, JobKind, JobLane, JobRunner,
    JobSnapshot, JobState, LayoutBackendSource, RendererId, StartedJob,
};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// Reserved before leaving the scheduler lock. The runner supervisor keeps
/// this guard until the worker exits, including unwinds and early returns.
#[derive(Debug)]
pub(super) struct HostPermit {
    slots: Arc<AtomicUsize>,
    changed: Arc<tokio::sync::Notify>,
}

impl Drop for HostPermit {
    fn drop(&mut self) {
        self.slots.fetch_sub(1, Ordering::SeqCst);
        self.changed.notify_waiters();
    }
}

use tokio_util::sync::CancellationToken;

#[derive(Debug, Default)]
pub(super) struct LaneQueues {
    pub(super) focus: VecDeque<JobId>,
    pub(super) normal: VecDeque<JobId>,
    pub(super) idle: VecDeque<JobId>,
}

impl LaneQueues {
    pub(super) fn push(&mut self, lane: JobLane, id: JobId) {
        self.queue_mut(lane).push_back(id);
    }

    pub(super) fn promote_to_focus(&mut self, id: &JobId) {
        self.remove(id);
        self.focus.push_back(id.clone());
    }

    pub(super) fn remove(&mut self, id: &JobId) {
        for queue in [&mut self.focus, &mut self.normal, &mut self.idle] {
            if let Some(index) = queue.iter().position(|candidate| candidate == id) {
                queue.remove(index);
                return;
            }
        }
    }

    #[cfg(test)]
    pub(super) fn next_eligible(&self) -> Option<JobId> {
        self.focus
            .front()
            .or_else(|| self.normal.front())
            .or_else(|| self.idle.front())
            .cloned()
    }

    fn queue_mut(&mut self, lane: JobLane) -> &mut VecDeque<JobId> {
        match lane {
            JobLane::Focus => &mut self.focus,
            JobLane::Normal => &mut self.normal,
            JobLane::Idle => &mut self.idle,
        }
    }
}

#[derive(Default)]
pub(super) struct JobCenterInner {
    pub(super) next_seq: u64,
    pub(super) closing: bool,
    pub(super) jobs: HashMap<JobId, Job>,
    pub(super) active_keys: HashMap<JobKey, JobId>,
    pub(super) lanes: LaneQueues,
    /// Number of currently `Running` jobs per kind, used to enforce the
    /// per-kind concurrency caps from paper-pipeline-orchestration.md §7.3.
    pub(super) running_by_kind: HashMap<JobKind, usize>,
    /// Number of reserved and executing Host runners per kind.
    /// Kept independently from `running_by_kind` so immediate cancellation
    /// (`cancel_locked`) cannot launch an overlapping host runner (e.g. a
    /// second `latexmk` or `liteparse`) before the cancelled runner exits.
    pub(super) live_host_slots: HashMap<JobKind, Arc<AtomicUsize>>,
    /// Signaled whenever `live_host_slots` drops to zero so shutdown can
    /// perform a bounded drain.
    pub(super) live_runners_notify: Arc<tokio::sync::Notify>,
    /// Live cancellation tokens of `Running` jobs, keyed by the unique job id.
    /// Created by `mark_running_locked`, fired and removed by `cancel`, and
    /// removed on every other terminal transition — cancel state therefore
    /// cannot leak from a crashed job or poison a later job.
    pub(super) cancel_tokens: HashMap<JobId, CancellationToken>,
    pub(super) renderer_owners: HashMap<JobId, RendererId>,
    pub(super) terminal_waiters: HashMap<JobId, Arc<tokio::sync::Notify>>,
    pub(super) finished: VecDeque<JobId>,
    /// Runtime concurrency overrides keyed by [`JobKind`]. Unlisted kinds fall
    /// back to `kind.spec().default_concurrency`.
    pub(super) concurrency_overrides: HashMap<JobKind, usize>,
    /// Per-kind runners registered by business domains at app startup.
    pub(super) runners: HashMap<JobKind, JobRunner>,
    /// Registered by the app assembly; re-read by `refresh_layout_backend`.
    pub(super) layout_backend_source: Option<LayoutBackendSource>,
    /// Per-kind backfill probes registered by the owning domain.
    pub(super) backfill_probes: HashMap<JobKind, BackfillProbe>,
}

impl JobCenterInner {
    pub(super) fn has_host_work(&self) -> bool {
        self.live_host_slots
            .values()
            .any(|slots| slots.load(Ordering::SeqCst) != 0)
    }

    pub(super) fn bump_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.saturating_add(1);
        self.next_seq
    }
}

impl std::fmt::Debug for JobCenterInner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JobCenterInner")
            .field("jobs", &self.jobs)
            .field("active_keys", &self.active_keys)
            .field("lanes", &self.lanes)
            .field("running_by_kind", &self.running_by_kind)
            .field(
                "cancel_tokens",
                &self.cancel_tokens.keys().collect::<Vec<_>>(),
            )
            .field("concurrency_overrides", &self.concurrency_overrides)
            .field("runners", &self.runners.keys().collect::<Vec<_>>())
            .field(
                "layout_backend_source",
                &self.layout_backend_source.is_some(),
            )
            .field(
                "backfill_probes",
                &self.backfill_probes.keys().collect::<Vec<_>>(),
            )
            .finish()
    }
}

/// Per-kind concurrency cap (§7.3). Runtime-configurable kinds read their
/// live cap from `concurrency_overrides`; all other kinds come directly from
/// [`JobKind::spec`].
pub(super) fn kind_concurrency(inner: &JobCenterInner, kind: JobKind) -> usize {
    inner
        .concurrency_overrides
        .get(&kind)
        .copied()
        .unwrap_or_else(|| kind.spec().default_concurrency)
}

/// Effective occupied slots for `kind`: max of logical `Running` jobs and
/// physically executing `Host` runner tasks.
pub(super) fn kind_effective_running(inner: &JobCenterInner, kind: JobKind) -> usize {
    let logical = inner.running_by_kind.get(&kind).copied().unwrap_or(0);
    let physical = inner
        .live_host_slots
        .get(&kind)
        .map_or(0, |slots| slots.load(Ordering::SeqCst));
    logical.max(physical)
}

/// Strip heavy ephemeral blobs from `params` when a job transitions to a
/// terminal state, so neither the terminal broadcast nor the retained `finished`
/// ring keeps large payloads in memory. Small metadata fields needed by UI/
/// consumers (`purpose`, `mode`, `op`, `label`, `layoutTranslate` progress
/// metadata, `RecognizeMetadata` warnings, `JevSmartHighlights` `result.highlights`)
/// are preserved.
pub(super) fn compact_terminal_params(kind: JobKind, params: &mut Option<serde_json::Value>) {
    let Some(root) = params.as_mut().and_then(serde_json::Value::as_object_mut) else {
        return;
    };
    match kind {
        JobKind::LayoutTranslate => {
            if let Some(lt) = root
                .get_mut("layoutTranslate")
                .and_then(serde_json::Value::as_object_mut)
            {
                lt.remove("items");
            }
        }
        JobKind::Import => {
            root.remove("texts");
            root.remove("entries");
            root.remove("selections");
        }
        JobKind::MetadataRefresh => {
            root.remove("papers");
            root.remove("syncPaths");
        }
        JobKind::LatexCompile => {
            root.remove("options");
        }
        _ => {}
    }
}

// All terminal transitions release ownership under the scheduler lock.
// Only an explicit cancel signals the runner. A renderer report is already final.
pub(super) fn settle_locked(
    inner: &mut JobCenterInner,
    id: &JobId,
    state: JobState,
) -> Option<JobSnapshot> {
    debug_assert!(is_terminal_state(state));
    {
        let job = inner.jobs.get(id)?;
        if is_terminal_state(job.state) {
            return None;
        }
    }
    let seq = inner.bump_seq();
    let job = inner.jobs.get_mut(id)?;
    let key = JobKey {
        kind: job.kind,
        vault_path: job.vault_path.clone(),
        paper_path: job.paper_path.clone(),
        fingerprint: job.fingerprint.clone(),
    };
    let previous = job.state;
    let kind = job.kind;
    job.state = state;
    job.seq = seq;
    compact_terminal_params(kind, &mut job.params);
    let snapshot = job.snapshot();
    inner.active_keys.remove(&key);
    if previous == JobState::Running {
        if let Some(count) = inner.running_by_kind.get_mut(&kind) {
            *count = count.saturating_sub(1);
        }
    } else {
        inner.lanes.remove(id);
    }
    inner.cancel_tokens.remove(id);
    inner.renderer_owners.remove(id);
    if let Some(waiter) = inner.terminal_waiters.get(id) {
        waiter.notify_one();
    }
    // Keep recent results for late clients. Active dependents and waiting
    // runners pin their input even when a large batch settles all at once.
    inner.finished.push_back(id.clone());
    if inner.finished.len() > 512 {
        let protected: std::collections::HashSet<_> = inner
            .jobs
            .values()
            .filter(|j| j.state == JobState::Queued)
            .flat_map(|j| j.depends_on.iter().cloned())
            .collect();
        let mut index = 0;
        while index < inner.finished.len().saturating_sub(512) {
            let old = &inner.finished[index];
            if protected.contains(old) || inner.terminal_waiters.contains_key(old) {
                index += 1;
            } else {
                inner.jobs.remove(old);
                inner.finished.remove(index);
            }
        }
    }
    Some(snapshot)
}

pub(super) fn cancel_locked(inner: &mut JobCenterInner, id: &JobId) -> Option<JobSnapshot> {
    let job = inner.jobs.get_mut(id)?;
    if is_terminal_state(job.state) {
        return None;
    }
    job.progress = None;
    job.phase = Some("cancelled".into());
    if let Some(token) = inner.cancel_tokens.get(id) {
        token.cancel();
    }
    settle_locked(inner, id, JobState::Cancelled)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DepsReadiness {
    Ready,
    Pending,
    Unreachable,
}

pub(super) fn deps_readiness(inner: &JobCenterInner, job: &Job) -> DepsReadiness {
    if job.depends_on.is_empty() {
        return DepsReadiness::Ready;
    }
    let mut states = Vec::with_capacity(job.depends_on.len());
    for dep_id in &job.depends_on {
        match inner.jobs.get(dep_id) {
            Some(dep) => states.push(dep.state),
            None => {
                // Dependency record no longer exists (never created, or pruned):
                // AllSettled treats a missing dep as vacuously settled; AllSucceeded
                // can never be satisfied by a dependency that doesn't exist.
                return match job.dep_policy {
                    DepPolicy::AllSettled => DepsReadiness::Ready,
                    DepPolicy::AllSucceeded => DepsReadiness::Unreachable,
                };
            }
        }
    }
    let all_settled = states.iter().all(|s| {
        matches!(
            s,
            JobState::Succeeded | JobState::Failed | JobState::Cancelled | JobState::Skipped
        )
    });
    if !all_settled {
        return DepsReadiness::Pending;
    }
    match job.dep_policy {
        DepPolicy::AllSettled => DepsReadiness::Ready,
        DepPolicy::AllSucceeded => {
            if states.iter().all(|s| *s == JobState::Succeeded) {
                DepsReadiness::Ready
            } else {
                DepsReadiness::Unreachable
            }
        }
    }
}

pub(super) fn mark_running_locked(inner: &mut JobCenterInner, id: &JobId) -> Option<StartedJob> {
    // Validate all preconditions before mutating any scheduler state.
    {
        let job = inner.jobs.get(id)?;
        if job.state != JobState::Queued {
            return None;
        }
    }
    let seq = inner.bump_seq();
    let job = inner.jobs.get_mut(id)?;
    job.state = JobState::Running;
    job.seq = seq;
    job.attempts = job.attempts.saturating_add(1);
    job.progress = None;
    job.phase = Some("running".into());
    let snapshot = job.snapshot();
    let vault_path = job.vault_path.clone();
    let paper_path = job.paper_path.clone();
    let force = job.force;
    let task_id = job.task_id.clone();
    let kind = job.kind;
    inner.lanes.remove(id);
    *inner.running_by_kind.entry(kind).or_insert(0) += 1;
    let cancel_token = CancellationToken::new();
    inner.cancel_tokens.insert(id.clone(), cancel_token.clone());
    let permit = (job.host == super::ExecHost::Host).then(|| {
        let slots = inner.live_host_slots.entry(kind).or_default().clone();
        slots.fetch_add(1, Ordering::SeqCst);
        HostPermit {
            slots,
            changed: inner.live_runners_notify.clone(),
        }
    });
    Some(StartedJob {
        permit,
        registration: TaskCancelRegistration::new(
            task_id.as_deref().unwrap_or(&snapshot.id),
            &cancel_token,
        ),
        snapshot,
        vault_path,
        paper_path,
        force,
        task_id,
        cancel_token,
    })
}
