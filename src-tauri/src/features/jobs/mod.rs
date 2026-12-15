pub mod commands;
mod layout_readiness;

use crate::core::error::AppError;
use crate::core::fs::canonicalize_best_effort;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub const JOB_CHANGED_EVENT: &str = "job:changed";
pub const JOB_OFFER_EVENT: &str = "job:offer";

const RENDERER_JOB_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobOfferPayload {
    pub job_id: String,
    pub kind: JobKind,
    pub vault_path: String,
    pub paper_path: Option<String>,
    pub force: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct JobId(pub String);

// Derive the registration check and execution site from the same list.
macro_rules! job_kinds {
    (host: [$($host:ident),*], renderer: [$($web:ident),*]) => {
        #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, specta::Type)]
        #[serde(rename_all = "camelCase")]
        pub enum JobKind { $($host,)* $($web,)* }
        impl JobKind {
            const HOST: &[Self] = &[$(Self::$host,)*];
            const RENDERER: &[Self] = &[$(Self::$web,)*];
        }
    }
}

job_kinds!(
    host: [ParseRefs, ParseBody, DownloadAssets, RecognizeMetadata, ModelDownload, LatexCompile, JevSmartHighlights, CitationCheck, ClaimCheck],
    renderer: [LayoutAnalyze, LayoutTranslate, Import, CitingScan, LibraryIo, MetadataRefresh]
);

impl JobKind {
    /// Dedupe fingerprint for enqueued jobs. The strings are part of the
    /// active-key contract and must stay stable (tests assert them). When
    /// `params` are present they are folded in so otherwise-identical jobs
    /// carrying different payloads (e.g. two import URLs) do not dedupe, while
    /// the same payload does.
    fn fingerprint(self, force: bool, params: Option<&serde_json::Value>) -> String {
        let label = match self {
            JobKind::ParseRefs => "parseRefs",
            JobKind::ParseBody => "parseBody",
            JobKind::LayoutAnalyze => "layoutAnalyze",
            JobKind::LayoutTranslate => "layoutTranslate",
            JobKind::DownloadAssets => "downloadAssets",
            JobKind::RecognizeMetadata => "recognizeMetadata",
            JobKind::Import => "import",
            JobKind::ModelDownload => "modelDownload",
            JobKind::CitingScan => "citingScan",
            JobKind::LibraryIo => "libraryIo",
            JobKind::MetadataRefresh => "metadataRefresh",
            JobKind::LatexCompile => "latexCompile",
            JobKind::JevSmartHighlights => "jevSmartHighlights",
            JobKind::CitationCheck => "citationCheck",
            JobKind::ClaimCheck => "claimCheck",
        };
        // ParseRefs always runs with online lookup enabled; the segment is
        // kept for fingerprint compatibility with pre-refactor jobs.
        let online = if self == JobKind::ParseRefs {
            ":online:true"
        } else {
            ""
        };
        let base = format!("{label}:v1{online}:force:{force}");
        match params {
            // Tauri enables serde_json's `preserve_order`, so `to_string`
            // keeps insertion order; each call site builds its params with a
            // fixed key order, so identical payloads digest identically.
            Some(value) => {
                use std::hash::{Hash, Hasher};
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                value.to_string().hash(&mut hasher);
                format!("{base}:params:{:016x}", hasher.finish())
            }
            None => base,
        }
    }

    pub fn exec_host(self) -> ExecHost {
        if Self::RENDERER.contains(&self) {
            ExecHost::Renderer
        } else {
            ExecHost::Host
        }
    }
}

#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, Default, specta::Type,
)]
#[serde(rename_all = "camelCase")]
pub enum JobLane {
    Focus,
    #[default]
    Normal,
    Idle,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Skipped,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum DepPolicy {
    AllSettled,
    AllSucceeded,
}

/// Where a job's business logic executes: in a Rust runner ([`ExecHost::Host`])
/// or in the renderer through the `job:offer` / `job_report` protocol
/// ([`ExecHost::Renderer`]). See [`JobKind::exec_host`].
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ExecHost {
    Host,
    Renderer,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    pub id: String,
    pub kind: JobKind,
    pub lane: JobLane,
    pub state: JobState,
    /// Vault root as passed by the enqueuing caller, verbatim (lossy string).
    /// Frontend-initiated jobs carry the exact frontend `getVaultPath()`
    /// string, so consumers can filter by active vault; host-internal jobs
    /// (watcher / recognize helpers) carry the Host's own form, usually
    /// canonical (Windows: `\\?\` prefix). `vault_path` below stays the
    /// canonical path used for filesystem access and the dedupe key.
    pub vault_id: String,
    /// Canonical vault root: filesystem operations + dedupe identity.
    pub vault_path: String,
    pub paper_path: Option<String>,
    pub fingerprint: String,
    pub depends_on: Vec<String>,
    pub dep_policy: DepPolicy,
    pub progress: Option<f32>,
    pub phase: Option<String>,
    pub error: Option<String>,
    pub force: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
    pub host: ExecHost,
}

impl JobSnapshot {
    pub fn skipped(
        kind: JobKind,
        vault_path: String,
        paper_path: Option<String>,
        lane: JobLane,
        phase: impl Into<String>,
    ) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            lane,
            state: JobState::Skipped,
            // Skipped snapshots never register or touch the filesystem, so no
            // canonicalization happens: both fields carry the caller's string.
            vault_id: vault_path.clone(),
            vault_path,
            paper_path,
            fingerprint: kind.fingerprint(false, None),
            depends_on: Vec::new(),
            dep_policy: DepPolicy::AllSucceeded,
            progress: None,
            phase: Some(phase.into()),
            error: None,
            force: false,
            params: None,
            host: kind.exec_host(),
        }
    }
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobChangedPayload {
    pub job: JobSnapshot,
}

/// Everything a runner needs to execute a job that `try_start` has already
/// transitioned to `Running`. Runners must not re-mark the job themselves.
#[derive(Debug)]
pub struct StartedJob {
    pub snapshot: JobSnapshot,
    pub vault_path: PathBuf,
    pub paper_path: String,
    pub force: bool,
    pub task_id: Option<String>,
    /// Per-job cancellation signal, fired by [`JobCenter::cancel`]. Fresh for
    /// every started job and dropped when the job settles, so cancel state can
    /// neither leak from a crashed job nor poison a later job reusing the same
    /// task id. Deep cooperative pollers see it through the task-id registry
    /// ([`is_task_cancelled`]) populated before the first claim.
    pub cancel_token: CancellationToken,
    registration: Arc<TaskCancelRegistration>,
}

/// Outcome of `JobCenter::try_start`: whether a `Queued` job could actually
/// transition to `Running` given its `depends_on`/`dep_policy`.
#[derive(Debug)]
pub enum StartOutcome {
    /// Dependencies satisfied; caller should spawn the matching runner.
    Started(StartedJob),
    /// Dependencies not yet settled; the job stays `Queued` until woken.
    Waiting,
    /// Dependencies settled but unsatisfiable under `DepPolicy::AllSucceeded`;
    /// the job was transitioned to `Skipped`.
    Skipped(JobSnapshot),
}

/// Terminal result of a runner's business logic, mapped by `run_job` onto
/// `finish` (state/progress/phase/error kept identical to the pre-refactor
/// runners).
pub enum RunOutcome {
    /// `Succeeded`, progress 100, phase "completed".
    Succeeded,
    /// `Failed`, phase "failed", with the reported error (if any).
    Failed(Option<String>),
    /// A failure with a phase that identifies an actionable result.
    FailedWithPhase { phase: &'static str, error: String },
    /// `Cancelled`, phase "cancelled" (renderer-executed jobs only).
    Cancelled,
}

/// A job executor registered per [`JobKind`]. Business features define
/// runners in their own domain and register them at app startup, so the
/// JobCenter stays a pure scheduler with no edges into business features.
/// Runners are built on [`JobCenter::run_job`] and must not call `finish`
/// themselves.
pub type JobRunner = Arc<
    dyn Fn(
            JobCenter,
            tauri::AppHandle,
            StartedJob,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// Reads the current layout backend string from settings. Registered by the
/// app assembly at startup so the scheduler does not depend on the settings
/// store directly.
type LayoutBackendSource = Arc<dyn Fn() -> String + Send + Sync>;

/// Per-kind check whether a paper needs a backfill job. Registered by the
/// owning domain (e.g. refs for the cite sidecar) so reconcile commands do
/// not reach into business features.
type BackfillProbe = Arc<dyn Fn(&Path, &str) -> bool + Send + Sync>;

#[derive(Debug, Clone)]
struct Job {
    id: JobId,
    kind: JobKind,
    lane: JobLane,
    /// Canonical vault root: filesystem operations + dedupe key.
    vault_path: PathBuf,
    /// Vault root as passed by the enqueuing caller (see `JobSnapshot.vault_id`).
    vault_id: String,
    paper_path: Option<String>,
    fingerprint: String,
    depends_on: Vec<JobId>,
    dep_policy: DepPolicy,
    attempts: u8,
    renderer_claimed: bool,
    state: JobState,
    progress: Option<f32>,
    phase: Option<String>,
    error: Option<String>,
    force: bool,
    host: ExecHost,
    params: Option<serde_json::Value>,
    task_id: Option<String>,
}

impl Job {
    fn snapshot(&self) -> JobSnapshot {
        JobSnapshot {
            id: self.id.0.clone(),
            kind: self.kind,
            lane: self.lane,
            state: self.state,
            vault_id: self.vault_id.clone(),
            vault_path: self.vault_path.to_string_lossy().to_string(),
            paper_path: self.paper_path.clone(),
            fingerprint: self.fingerprint.clone(),
            depends_on: self.depends_on.iter().map(|id| id.0.clone()).collect(),
            dep_policy: self.dep_policy,
            progress: self.progress,
            phase: self.phase.clone(),
            error: self.error.clone(),
            force: self.force,
            params: self.params.clone(),
            host: self.host,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct JobKey {
    kind: JobKind,
    vault_path: PathBuf,
    paper_path: Option<String>,
    fingerprint: String,
}

#[derive(Debug, Default)]
struct LaneQueues {
    focus: VecDeque<JobId>,
    normal: VecDeque<JobId>,
    idle: VecDeque<JobId>,
}

impl LaneQueues {
    fn push(&mut self, lane: JobLane, id: JobId) {
        self.queue_mut(lane).push_back(id);
    }

    fn promote_to_focus(&mut self, id: &JobId) {
        self.remove(id);
        self.focus.push_back(id.clone());
    }

    fn remove(&mut self, id: &JobId) {
        for queue in [&mut self.focus, &mut self.normal, &mut self.idle] {
            if let Some(index) = queue.iter().position(|candidate| candidate == id) {
                queue.remove(index);
                return;
            }
        }
    }

    /// Rewrite the relative order of the given queued ids inside `lane`.
    /// Ids that already started (or never queued here) are ignored, and every
    /// other job keeps the position it already had. Returns whether the lane
    /// order actually changed.
    fn reorder(&mut self, lane: JobLane, ordered: &[JobId]) -> bool {
        let queue = self.queue_mut(lane);
        let present: Vec<JobId> = ordered
            .iter()
            .filter(|id| queue.contains(id))
            .cloned()
            .collect();
        if present.len() < 2 {
            return false;
        }
        let positions: Vec<usize> = queue
            .iter()
            .enumerate()
            .filter(|(_, id)| present.contains(id))
            .map(|(index, _)| index)
            .collect();
        let before: Vec<JobId> = queue.iter().cloned().collect();
        for (position, id) in positions.into_iter().zip(present) {
            queue[position] = id;
        }
        before != queue.iter().cloned().collect::<Vec<_>>()
    }

    #[cfg(test)]
    fn next_eligible(&self) -> Option<JobId> {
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

/// Tauri supplies the label, the WebView supplies a fresh instance per load.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RendererId {
    pub label: String,
    pub instance: String,
}

#[derive(Default)]
struct JobCenterInner {
    jobs: HashMap<JobId, Job>,
    active_keys: HashMap<JobKey, JobId>,
    lanes: LaneQueues,
    /// Number of currently `Running` jobs per kind, used to enforce the
    /// per-kind concurrency caps from paper-pipeline-orchestration.md §7.3.
    running_by_kind: HashMap<JobKind, usize>,
    /// Live cancellation tokens of `Running` jobs, keyed by the unique job id.
    /// Created by `mark_running_locked`, fired and removed by `cancel`, and
    /// removed on every other terminal transition — cancel state therefore
    /// cannot leak from a crashed job or poison a later job.
    cancel_tokens: HashMap<JobId, CancellationToken>,
    renderer_owners: HashMap<JobId, RendererId>,
    terminal_waiters: HashMap<JobId, Arc<tokio::sync::Notify>>,
    finished: VecDeque<JobId>,
    /// `LayoutAnalyze` cap: 1 for local ONNX, unlimited for the remote API.
    layout_analyze_cap: LayoutAnalyzeCap,
    /// `Import` cap: seeded from the `batch_import_concurrency` setting.
    import_cap: ImportCap,
    /// `LayoutTranslate` cap: seeded from the
    /// `translate.autoTranslateImportConcurrency` setting (default 1).
    layout_translate_cap: LayoutTranslateCap,
    /// Per-kind runners registered by business domains at app startup.
    runners: HashMap<JobKind, JobRunner>,
    /// Registered by the app assembly; re-read by `refresh_layout_backend`.
    layout_backend_source: Option<LayoutBackendSource>,
    /// Per-kind backfill probes registered by the owning domain.
    backfill_probes: HashMap<JobKind, BackfillProbe>,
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
            .field("layout_analyze_cap", &self.layout_analyze_cap)
            .field("import_cap", &self.import_cap)
            .field("layout_translate_cap", &self.layout_translate_cap)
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

/// Default local-ONNX cap. `Default` on `usize` would be 0 and stall the queue.
#[derive(Debug, Clone, Copy)]
struct LayoutAnalyzeCap(usize);

impl Default for LayoutAnalyzeCap {
    fn default() -> Self {
        Self(1)
    }
}

/// Default `Import` cap when unseeded (headless / tests); the app seeds it from
/// the `batch_import_concurrency` setting. `Default` on `usize` would stall the
/// queue at 0.
#[derive(Debug, Clone, Copy)]
struct ImportCap(usize);

impl Default for ImportCap {
    fn default() -> Self {
        Self(3)
    }
}

/// Default background import-translation cap when unseeded (headless / tests);
/// the app seeds it from the `translate.autoTranslateImportConcurrency`
/// setting. `Default` on `usize` would stall the queue at 0.
#[derive(Debug, Clone, Copy)]
struct LayoutTranslateCap(usize);

impl Default for LayoutTranslateCap {
    fn default() -> Self {
        Self(1)
    }
}

/// Per-kind concurrency cap (§7.3). `usize::MAX` = uncapped at the JobCenter
/// level (the kind is either not yet scheduled here or throttled elsewhere).
fn kind_concurrency(inner: &JobCenterInner, kind: JobKind) -> usize {
    match kind {
        JobKind::ParseBody => 1,
        JobKind::LayoutAnalyze => inner.layout_analyze_cap.0,
        JobKind::ParseRefs => 2,
        JobKind::DownloadAssets => 3,
        // Seeded from `translate.autoTranslateImportConcurrency` (1–5): the
        // number of papers the import-triggered background translation runs
        // at once. Inside one paper the batch pool still applies.
        JobKind::LayoutTranslate => inner.layout_translate_cap.0,
        // The liteparse probe subprocess is additionally globally capped at 2
        // (pdf_parse::MAX_CONCURRENT_PDF_PARSE); the kind cap keeps queue
        // order fair when many PDFs are imported at once.
        JobKind::RecognizeMetadata => 2,
        // Renderer-orchestrated imports (magic wand / local PDF / plaza /
        // papers.cool); seeded from the `batch_import_concurrency` setting.
        JobKind::Import => inner.import_cap.0,
        // Global one-shot download (XDG cache); dedupe collapses re-triggers,
        // the cap guards distinct force-enqueues.
        JobKind::ModelDownload => 1,
        // Online scans / dialog-driven file IO / polite metadata batches:
        // one library-scope renderer job of each kind at a time.
        JobKind::CitingScan | JobKind::LibraryIo | JobKind::MetadataRefresh => 1,
        // One latexmk build at a time: TeX runs are CPU-heavy and the compile
        // button is interactive, so a second file waits instead of competing.
        JobKind::LatexCompile => 1,
        // jEV smart highlights issue one network request per batch; keep one
        // paper at a time to avoid hammering the API and to keep progress
        // meaningful.
        JobKind::JevSmartHighlights => 1,
        // One citation audit at a time: it walks the scholarly APIs reference
        // by reference and its progress is per-reference.
        JobKind::CitationCheck => 1,
        // Tier-2 claim verification: one provider request per claim plus
        // evidence downloads; keep it serialized.
        JobKind::ClaimCheck => 1,
    }
}

/// Remote layout jobs are just HTTP; they must not share the ONNX cap of 1.
/// Any non-`local` backend is treated as remote so new providers need no
/// change here.
pub fn layout_analyze_concurrency(backend: &str) -> usize {
    let backend = backend.trim();
    if backend.is_empty() || backend.eq_ignore_ascii_case("local") {
        1
    } else {
        usize::MAX
    }
}

fn is_terminal_state(state: JobState) -> bool {
    matches!(
        state,
        JobState::Succeeded | JobState::Failed | JobState::Cancelled | JobState::Skipped
    )
}

// All terminal transitions release ownership under the scheduler lock.
// Only an explicit cancel signals the runner. A renderer report is already final.
fn settle_locked(inner: &mut JobCenterInner, id: &JobId, state: JobState) -> Option<JobSnapshot> {
    debug_assert!(is_terminal_state(state));
    let job = inner.jobs.get_mut(id)?;
    if is_terminal_state(job.state) {
        return None;
    }
    inner.active_keys.remove(&JobKey {
        kind: job.kind,
        vault_path: job.vault_path.clone(),
        paper_path: job.paper_path.clone(),
        fingerprint: job.fingerprint.clone(),
    });
    let previous = job.state;
    job.state = state;
    let snapshot = job.snapshot();
    if previous == JobState::Running {
        if let Some(count) = inner.running_by_kind.get_mut(&job.kind) {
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

fn cancel_locked(inner: &mut JobCenterInner, id: &JobId) -> Option<JobSnapshot> {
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
enum DepsReadiness {
    Ready,
    Pending,
    Unreachable,
}

fn deps_readiness(inner: &JobCenterInner, job: &Job) -> DepsReadiness {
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

fn mark_running_locked(inner: &mut JobCenterInner, id: &JobId) -> Option<StartedJob> {
    let job = inner.jobs.get_mut(id)?;
    if job.state != JobState::Queued {
        return None;
    }
    job.state = JobState::Running;
    job.attempts = job.attempts.saturating_add(1);
    job.progress = None;
    job.phase = Some("running".into());
    let snapshot = job.snapshot();
    let vault_path = job.vault_path.clone();
    let paper_path = job.paper_path.clone()?;
    let force = job.force;
    let task_id = job.task_id.clone();
    let kind = job.kind;
    inner.lanes.remove(id);
    *inner.running_by_kind.entry(kind).or_insert(0) += 1;
    let cancel_token = CancellationToken::new();
    inner.cancel_tokens.insert(id.clone(), cancel_token.clone());
    Some(StartedJob {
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

#[derive(Clone, Debug)]
pub struct JobCenter {
    inner: Arc<Mutex<JobCenterInner>>,
}

impl JobCenter {
    pub fn new() -> Self {
        let center = Self {
            inner: Arc::new(Mutex::new(JobCenterInner::default())),
        };
        // Renderer-executed kinds are part of the scheduler's offer/report
        // protocol (no business feature involved), so this runner is built in
        // instead of registered by a domain.
        for &kind in JobKind::RENDERER {
            center.register_runner(kind, Arc::new(renderer_offer_runner));
        }
        center
    }

    pub fn handle(&self) -> Self {
        self.clone()
    }

    /// Seed the layout-analyze cap from the current settings backend.
    pub fn with_layout_backend(backend: &str) -> Self {
        let center = Self::new();
        if let Ok(mut inner) = center.inner.try_lock() {
            inner.layout_analyze_cap = LayoutAnalyzeCap(layout_analyze_concurrency(backend));
        }
        center
    }

    /// Seed the `Import` concurrency cap (chainable after
    /// [`JobCenter::with_layout_backend`]).
    pub fn with_import_concurrency(self, cap: usize) -> Self {
        if let Ok(mut inner) = self.inner.try_lock() {
            inner.import_cap = ImportCap(cap.max(1));
        }
        self
    }

    /// Seed the `LayoutTranslate` background-translation cap (chainable).
    pub fn with_layout_translate_concurrency(self, cap: usize) -> Self {
        if let Ok(mut inner) = self.inner.try_lock() {
            inner.layout_translate_cap = LayoutTranslateCap(cap.max(1));
        }
        self
    }

    pub async fn set_layout_analyze_cap(&self, cap: usize) {
        self.inner.lock().await.layout_analyze_cap = LayoutAnalyzeCap(cap.max(1));
    }

    pub async fn apply_import_concurrency(&self, cap: usize) {
        self.inner.lock().await.import_cap = ImportCap(cap.max(1));
    }

    /// Update the `LayoutTranslate` cap after the setting changes. Callers
    /// follow with `drain_and_spawn` so a raised cap starts queued papers.
    pub async fn apply_layout_translate_concurrency(&self, cap: usize) {
        self.inner.lock().await.layout_translate_cap = LayoutTranslateCap(cap.max(1));
    }

    pub async fn apply_layout_backend(&self, backend: &str) {
        self.set_layout_analyze_cap(layout_analyze_concurrency(backend))
            .await;
    }

    /// Register the runner that executes jobs of `kind`. Called by business
    /// domains at app startup; registration happens before any job can run,
    /// so the center is guaranteed to be idle.
    pub fn register_runner(&self, kind: JobKind, runner: JobRunner) {
        let mut inner = self
            .inner
            .try_lock()
            .expect("job center is idle while runners are registered");
        assert!(
            inner.runners.insert(kind, runner).is_none(),
            "duplicate runner for {kind:?}"
        );
    }

    pub(crate) fn validate_runners(&self) {
        let inner = self.inner.try_lock().expect("job center idle at setup");
        for kind in JobKind::HOST {
            #[cfg(any(target_os = "ios", target_os = "android"))]
            if *kind == JobKind::JevSmartHighlights {
                continue;
            }
            assert!(
                inner.runners.contains_key(kind),
                "missing runner for {kind:?}"
            );
        }
    }

    /// Register the settings reader `refresh_layout_backend` re-reads
    /// (provided by the app assembly).
    pub fn set_layout_backend_source(&self, source: impl Fn() -> String + Send + Sync + 'static) {
        self.inner
            .try_lock()
            .expect("job center is idle while runners are registered")
            .layout_backend_source = Some(Arc::new(source));
    }

    /// Register the per-kind backfill probe used by the reconcile commands
    /// (provided by the owning domain, e.g. refs for the cite sidecar).
    pub fn register_backfill_probe(
        &self,
        kind: JobKind,
        probe: impl Fn(&Path, &str) -> bool + Send + Sync + 'static,
    ) {
        self.inner
            .try_lock()
            .expect("job center is idle while runners are registered")
            .backfill_probes
            .insert(kind, Arc::new(probe));
    }

    /// Whether the registered probe for `kind` says the paper needs a
    /// backfill job. Kinds without a probe never need backfill.
    pub async fn backfill_needed(&self, kind: JobKind, vault: &Path, path: &str) -> bool {
        let probe = self.inner.lock().await.backfill_probes.get(&kind).cloned();
        probe.is_some_and(|probe| probe(vault, path))
    }

    /// Re-read the registered layout-backend source (settings) and re-apply
    /// the `LayoutAnalyze` concurrency cap. No-op when no source is
    /// registered (headless / tests).
    pub async fn refresh_layout_backend(&self) {
        let source = self.inner.lock().await.layout_backend_source.clone();
        if let Some(source) = source {
            self.apply_layout_backend(&source()).await;
        }
    }

    pub async fn enqueue_parse_refs(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(JobKind::ParseRefs, vault, path, lane, force, None, None)
            .await
    }

    /// Enqueue a citation existence check (`agentero-citation-check.json`).
    pub async fn enqueue_citation_check(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(JobKind::CitationCheck, vault, path, lane, force, None, None)
            .await
    }

    /// Enqueue a tier-2 claim entailment check (same sidecar, `claims`).
    pub async fn enqueue_claim_check(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(JobKind::ClaimCheck, vault, path, lane, force, None, None)
            .await
    }

    pub async fn enqueue_parse_body(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        task_id: Option<String>,
    ) -> JobSnapshot {
        self.enqueue_core(JobKind::ParseBody, vault, path, lane, force, task_id, None)
            .await
    }

    pub async fn enqueue_layout_analyze(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(JobKind::LayoutAnalyze, vault, path, lane, force, None, None)
            .await
    }

    /// Enqueue a background `LayoutTranslate` job that only starts after
    /// `dependency` succeeded: layout analysis is its input, so a failed or
    /// cancelled analysis settles it as `Skipped` instead of spending
    /// translation requests on a missing sidecar.
    pub async fn enqueue_layout_translate_after(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        dependency: JobId,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_core_with_deps(
            JobKind::LayoutTranslate,
            vault,
            path,
            lane,
            force,
            None,
            params,
            vec![dependency],
            DepPolicy::AllSucceeded,
            None,
        )
        .await
    }

    /// Queue layout analysis and, when `auto_translate` is set, the dependent
    /// background translation. Shared by import / download, manual reparse,
    /// and bulk reparse so those entries queue the same pair.
    ///
    /// A dedupe hit returns the already-active layout job and does not retarget
    /// an existing translation job's dependency; the translation stays queued
    /// behind the job it was created for.
    pub async fn enqueue_layout_analysis_with_translate(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        auto_translate: bool,
    ) -> (JobSnapshot, Option<JobSnapshot>) {
        let vault = vault.into();
        let path = path.into();
        let layout = self
            .enqueue_layout_analyze(vault.clone(), path.clone(), lane, force)
            .await;
        let translate = if auto_translate {
            Some(
                self.enqueue_layout_translate_after(
                    vault,
                    path,
                    lane,
                    force,
                    JobId(layout.id.clone()),
                    None,
                )
                .await,
            )
        } else {
            None
        };
        (layout, translate)
    }

    pub async fn enqueue_download_assets(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(
            JobKind::DownloadAssets,
            vault,
            path,
            lane,
            force,
            None,
            None,
        )
        .await
    }

    pub async fn enqueue_recognize_metadata(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(
            JobKind::RecognizeMetadata,
            vault,
            path,
            lane,
            force,
            None,
            None,
        )
        .await
    }

    /// Interactive jobs retain the originating window's dialogs and local callbacks.
    #[allow(clippy::too_many_arguments)]
    async fn enqueue_window_job(
        &self,
        owner: RendererId,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_core_with_deps(
            kind,
            vault,
            path,
            lane,
            force,
            None,
            params,
            Vec::new(),
            DepPolicy::AllSucceeded,
            Some(owner),
        )
        .await
    }

    /// Enqueue the global layout-model download. The model lives in the XDG
    /// cache (no vault / paper target), so every trigger shares the empty
    /// scope and concurrent re-triggers dedupe into one active job.
    pub async fn enqueue_model_download(&self, lane: JobLane, force: bool) -> JobSnapshot {
        self.enqueue_core(JobKind::ModelDownload, "", "", lane, force, None, None)
            .await
    }

    /// Enqueue a latexmk build. `path` is the .tex source (the job's identity
    /// for dedupe / cancel-for-paper); `params` carries `{ texPath, engine }`
    /// so the fingerprint folds in the engine choice.
    pub async fn enqueue_latex_compile(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_core(
            JobKind::LatexCompile,
            vault,
            path,
            lane,
            force,
            None,
            params,
        )
        .await
    }

    /// Enqueue a jEV smart-highlight pass for one paper.
    pub async fn enqueue_jev_smart_highlights(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
    ) -> JobSnapshot {
        self.enqueue_core(
            JobKind::JevSmartHighlights,
            vault,
            path,
            lane,
            force,
            None,
            None,
        )
        .await
    }

    /// Shared enqueue path for every kind: normalize, dedupe on
    /// (kind, vault, paper, fingerprint), then register on the lane.
    /// Adding a new kind only needs a `JobKind` variant (with fingerprint +
    /// concurrency cap) and a thin wrapper like the ones above.
    #[allow(clippy::too_many_arguments)]
    async fn enqueue_core(
        &self,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        task_id: Option<String>,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_core_with_deps(
            kind,
            vault,
            path,
            lane,
            force,
            task_id,
            params,
            Vec::new(),
            DepPolicy::AllSucceeded,
            None,
        )
        .await
    }

    /// [`JobCenter::enqueue_core`] with scheduler dependencies. A dedupe hit
    /// returns the existing active job unchanged, including its dependencies.
    #[allow(clippy::too_many_arguments)]
    async fn enqueue_core_with_deps(
        &self,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        task_id: Option<String>,
        params: Option<serde_json::Value>,
        depends_on: Vec<JobId>,
        dep_policy: DepPolicy,
        owner: Option<RendererId>,
    ) -> JobSnapshot {
        // `canonicalize_best_effort` does a synchronous `fs::canonicalize`; run
        // it on the blocking pool so a slow filesystem never stalls a tokio
        // worker. This happens before the center lock is taken, so no lock is
        // held across the await. On the (practically impossible) blocking join
        // error fall back to the raw path, mirroring `canonicalize_best_effort`'s
        // own `unwrap_or` fallback.
        let raw_vault = vault.into();
        // `vault_id` keeps the caller's string verbatim: the frontend's own
        // `getVaultPath()` string for frontend-initiated jobs, the Host's form
        // for internal enqueues. Only `vault_path` below is canonicalized
        // (filesystem operations + the `JobKey` dedupe identity).
        let vault_id = raw_vault.to_string_lossy().to_string();
        let vault_for_blocking = raw_vault.clone();
        let vault_path = match tokio::task::spawn_blocking(move || {
            canonicalize_best_effort(&vault_for_blocking)
        })
        .await
        {
            Ok(normalized) => normalized,
            Err(_) => raw_vault,
        };
        let paper_path = path.into();
        let fingerprint = kind.fingerprint(force, params.as_ref());
        let key = JobKey {
            kind,
            vault_path: vault_path.clone(),
            paper_path: Some(paper_path.clone()),
            fingerprint: fingerprint.clone(),
        };

        let mut inner = self.inner.lock().await;
        // A paper has one active document translation across all entrypoints.
        if kind == JobKind::LayoutTranslate {
            if let Some(existing) = inner.jobs.values().find(|job| {
                job.kind == kind
                    && job.vault_path == vault_path
                    && job.paper_path.as_deref() == Some(paper_path.as_str())
                    && matches!(job.state, JobState::Queued | JobState::Running)
            }) {
                return existing.snapshot();
            }
        }
        if let Some(existing_id) = inner.active_keys.get(&key) {
            if let Some(existing) = inner.jobs.get(existing_id) {
                return existing.snapshot();
            }
        }

        let id = JobId(uuid::Uuid::new_v4().to_string());
        let job = Job {
            id: id.clone(),
            kind,
            lane,
            vault_path,
            vault_id,
            paper_path: Some(paper_path),
            fingerprint,
            depends_on,
            dep_policy,
            attempts: 0,
            renderer_claimed: false,
            state: JobState::Queued,
            progress: Some(0.0),
            phase: Some("queued".into()),
            error: None,
            force,
            host: kind.exec_host(),
            params,
            task_id,
        };
        let snapshot = job.snapshot();
        if let Some(owner) = owner {
            inner.renderer_owners.insert(id.clone(), owner);
        }
        inner.active_keys.insert(key, id.clone());
        inner.lanes.push(lane, id.clone());
        inner.jobs.insert(id, job);
        snapshot
    }

    /// Promote a translation and its queued prerequisites without interrupting
    /// work that already owns a slot.
    pub async fn focus_layout_translate(&self, job_id: &str) -> Vec<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let mut pending = vec![JobId(job_id.to_string())];
        let mut seen = std::collections::HashSet::new();
        let mut snapshots = Vec::new();
        while let Some(id) = pending.pop() {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(job) = inner.jobs.get_mut(&id) else {
                continue;
            };
            if job.state != JobState::Queued {
                continue;
            }
            pending.extend(job.depends_on.clone());
            job.lane = JobLane::Focus;
            snapshots.push(job.snapshot());
            // Opening another paper also promotes its background jobs. An
            // explicit translate action takes the next available slot.
            inner.lanes.remove(&id);
            inner.lanes.focus.push_front(id);
        }
        snapshots
    }

    /// Broadcast renderer offers execute in one window: every window gets the
    /// `job:offer`, the first claim wins and the losers follow `job:changed`.
    /// A reload gets a new instance and cannot replay the previous instance's writes.
    /// Ownership is released when the job reaches a terminal state.
    pub async fn claim_renderer(&self, job_id: &str, window: RendererId) -> bool {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        if !inner.jobs.get(&id).is_some_and(|job| {
            job.kind.exec_host() == ExecHost::Renderer && job.state == JobState::Running
        }) {
            return false;
        }
        if inner
            .renderer_owners
            .entry(id.clone())
            .or_insert_with(|| window.clone())
            != &window
        {
            return false;
        }
        inner
            .jobs
            .get_mut(&id)
            .expect("running job")
            .renderer_claimed = true;
        true
    }

    pub async fn release_renderer(
        &self,
        app: &tauri::AppHandle,
        label: &str,
        instance: Option<&str>,
    ) {
        let snapshots: Vec<_> = {
            let mut inner = self.inner.lock().await;
            // A delayed Destroyed callback must not cancel work from a new
            // window which already reused the old label.
            if instance.is_none() && app.get_webview_window(label).is_some() {
                return;
            }
            let ids: Vec<_> = inner
                .renderer_owners
                .iter()
                .filter(|(_, owner)| {
                    owner.label == label && instance.is_none_or(|id| id == owner.instance)
                })
                .map(|(id, _)| id.clone())
                .collect();
            ids.iter()
                .filter_map(|id| cancel_locked(&mut inner, id))
                .collect()
        };
        if !snapshots.is_empty() {
            for snapshot in snapshots {
                emit_job_changed(app, snapshot);
            }
            self.drain_and_spawn(app).await;
        }
    }

    pub async fn promote_paper(&self, vault: &Path, path: &str) -> Vec<JobSnapshot> {
        let vault = canonicalize_best_effort(vault);
        let mut snapshots = Vec::new();
        let mut inner = self.inner.lock().await;
        let ids: Vec<JobId> = inner
            .jobs
            .iter()
            .filter(|(_, job)| {
                job.state == JobState::Queued
                    && job.vault_path == vault
                    && job.paper_path.as_deref() == Some(path)
            })
            .map(|(id, _)| id.clone())
            .collect();

        for id in ids {
            if let Some(job) = inner.jobs.get_mut(&id) {
                job.lane = JobLane::Focus;
                snapshots.push(job.snapshot());
            }
            inner.lanes.promote_to_focus(&id);
        }
        snapshots
    }

    /// Reorder the queued jobs in `job_ids` to the given relative order.
    /// Running / unknown ids are ignored; each lane is rewritten independently
    /// and unlisted jobs keep their positions. Returns whether any lane moved.
    pub async fn reorder_queued(&self, job_ids: &[String]) -> bool {
        let mut inner = self.inner.lock().await;
        let mut seen = std::collections::HashSet::new();
        let mut requested: Vec<(JobId, JobLane)> = Vec::new();
        for raw in job_ids {
            let id = JobId(raw.clone());
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(job) = inner.jobs.get(&id) else {
                continue;
            };
            if job.state != JobState::Queued {
                continue;
            }
            requested.push((id, job.lane));
        }
        let mut changed = false;
        for lane in [JobLane::Focus, JobLane::Normal, JobLane::Idle] {
            let ordered: Vec<JobId> = requested
                .iter()
                .filter(|(_, job_lane)| *job_lane == lane)
                .map(|(id, _)| id.clone())
                .collect();
            changed |= inner.lanes.reorder(lane, &ordered);
        }
        changed
    }

    /// A user request keeps the slot and dedupe key while the executor stops.
    /// Queued jobs and unclaimed offers have no worker to acknowledge a stop.
    async fn request_cancel(&self, job_id: &str) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_owned());
        let job = inner.jobs.get(&id)?;
        if job.state != JobState::Running
            || (job.host == ExecHost::Renderer && !job.renderer_claimed)
        {
            return cancel_locked(&mut inner, &id);
        }
        inner.cancel_tokens.get(&id)?.cancel();
        let job = inner.jobs.get_mut(&id)?;
        job.phase = Some("cancelling".into());
        Some(job.snapshot())
    }

    /// Invalidate work immediately when its target or owning window goes away.
    pub async fn cancel(&self, job_id: &str) -> bool {
        let mut inner = self.inner.lock().await;
        cancel_locked(&mut inner, &JobId(job_id.to_owned())).is_some()
    }

    async fn cancel_matching(
        &self,
        vault: &Path,
        matches: impl Fn(&Job) -> bool,
    ) -> Vec<JobSnapshot> {
        let vault = canonicalize_best_effort(vault);
        let mut inner = self.inner.lock().await;
        let ids: Vec<_> = inner
            .jobs
            .iter()
            .filter(|(_, job)| {
                job.vault_path == vault && !is_terminal_state(job.state) && matches(job)
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.iter()
            .filter_map(|id| cancel_locked(&mut inner, id))
            .collect()
    }

    /// Cancel every queued/running job for one paper (or for papers nested
    /// under `rel`), e.g. when the paper folder moves to the recycle bin.
    /// Returns the snapshots of the cancelled jobs so callers can emit
    /// `job:changed` and drain freed slots.
    pub async fn cancel_for_paper(&self, vault: &Path, rel: &str) -> Vec<JobSnapshot> {
        let prefix = format!("{rel}/");
        self.cancel_matching(vault, |job| {
            job.paper_path
                .as_deref()
                .is_some_and(|p| p == rel || p.starts_with(&prefix))
        })
        .await
    }

    /// Cancel every queued/running job for one vault, e.g. when the app
    /// switches away from that vault and releases its session resources.
    /// Returns the snapshots of the cancelled jobs so callers can emit
    /// `job:changed` and drain freed slots.
    pub async fn cancel_for_vault(&self, vault: &Path) -> Vec<JobSnapshot> {
        self.cancel_matching(vault, |_| true).await
    }

    /// Returns true if there is an active (Queued or Running) job of `kind`
    /// targeting `path` in `vault`.
    pub async fn has_active_job_of_kind(&self, vault: &Path, path: &str, kind: JobKind) -> bool {
        let vault = canonicalize_best_effort(vault);
        let inner = self.inner.lock().await;
        inner.jobs.values().any(|j| {
            j.vault_path == vault
                && j.paper_path.as_deref() == Some(path)
                && j.kind == kind
                && matches!(j.state, JobState::Queued | JobState::Running)
        })
    }

    /// Current snapshot for a job id, if it exists.
    pub async fn snapshot(&self, job_id: &str) -> Option<JobSnapshot> {
        let inner = self.inner.lock().await;
        inner
            .jobs
            .get(&JobId(job_id.to_string()))
            .map(Job::snapshot)
    }

    pub async fn list(&self, vault: Option<&Path>, path: Option<&str>) -> Vec<JobSnapshot> {
        self.list_filtered(vault, path, false).await
    }

    async fn list_filtered(
        &self,
        vault: Option<&Path>,
        path: Option<&str>,
        active_only: bool,
    ) -> Vec<JobSnapshot> {
        let vault = vault.map(canonicalize_best_effort);
        let inner = self.inner.lock().await;
        inner
            .jobs
            .values()
            .filter(|job| {
                (!active_only || !is_terminal_state(job.state))
                    && vault.as_ref().is_none_or(|vault| &job.vault_path == vault)
                    && path.is_none_or(|path| job.paper_path.as_deref() == Some(path))
            })
            .map(Job::snapshot)
            .collect()
    }

    pub async fn try_start(&self, job_id: &str) -> StartOutcome {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        let readiness = {
            let Some(job) = inner.jobs.get(&id) else {
                return StartOutcome::Waiting;
            };
            if job.state != JobState::Queued {
                return StartOutcome::Waiting;
            }
            deps_readiness(&inner, job)
        };
        match readiness {
            DepsReadiness::Pending => StartOutcome::Waiting,
            DepsReadiness::Unreachable => {
                let job = inner.jobs.get_mut(&id).expect("job exists");
                job.phase = Some("dependency failed".into());
                let snapshot =
                    settle_locked(&mut inner, &id, JobState::Skipped).expect("queued job");
                StartOutcome::Skipped(snapshot)
            }
            DepsReadiness::Ready => {
                let Some(kind) = inner.jobs.get(&id).map(|job| job.kind) else {
                    return StartOutcome::Waiting;
                };
                // Dependency wakeups and direct enqueue tails also enter here.
                // They must honor a user-focused translation already waiting.
                if kind == JobKind::LayoutTranslate {
                    let first = [&inner.lanes.focus, &inner.lanes.normal, &inner.lanes.idle]
                        .into_iter()
                        .flat_map(|queue| queue.iter())
                        .find(|candidate| {
                            inner.jobs.get(*candidate).is_some_and(|job| {
                                job.kind == kind
                                    && job.state == JobState::Queued
                                    && deps_readiness(&inner, job) == DepsReadiness::Ready
                            })
                        });
                    if first.is_some_and(|first| first != &id) {
                        return StartOutcome::Waiting;
                    }
                }
                let running = inner.running_by_kind.get(&kind).copied().unwrap_or(0);
                if running >= kind_concurrency(&inner, kind) {
                    // Kind is at its concurrency cap; stay queued until a slot
                    // frees and the post-finish drain re-tries this job.
                    return StartOutcome::Waiting;
                }
                match mark_running_locked(&mut inner, &id) {
                    Some(started) => StartOutcome::Started(started),
                    None => StartOutcome::Waiting,
                }
            }
        }
    }

    /// Re-evaluate every `Queued` job whose `depends_on` includes `finished_id`,
    /// now that it has settled. Callers spawn the returned `Started` jobs and
    /// emit `job:changed` for `Skipped` ones; `Waiting` entries are left queued.
    async fn wake_dependents(&self, finished_id: &str) -> Vec<StartOutcome> {
        let finished = JobId(finished_id.to_string());
        let candidate_ids: Vec<JobId> = {
            let inner = self.inner.lock().await;
            inner
                .jobs
                .values()
                .filter(|job| job.state == JobState::Queued && job.depends_on.contains(&finished))
                .map(|job| job.id.clone())
                .collect()
        };
        let mut outcomes = Vec::with_capacity(candidate_ids.len());
        for id in candidate_ids {
            outcomes.push(self.try_start(&id.0).await);
        }
        outcomes
    }

    /// Shared runner skeleton: announce the started job, await the kind-specific
    /// `work`, map its [`RunOutcome`] onto `finish`, then wake dependents.
    /// `work` receives a center handle, the app handle and the started job; it
    /// must not call `finish` itself. Public so business domains can build
    /// their registered runners on it. Boxed to avoid an unresolvable
    /// recursive opaque-`Future` type: runners call
    /// `wake_and_spawn_dependents`, which may spawn and run this same
    /// skeleton for a newly-ready dependent job.
    pub fn run_job<F, Fut>(
        self,
        app: tauri::AppHandle,
        started: StartedJob,
        work: F,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
    where
        F: FnOnce(JobCenter, tauri::AppHandle, StartedJob) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = RunOutcome> + Send + 'static,
    {
        Box::pin(async move {
            let job_id = started.snapshot.id.clone();
            let token = started.cancel_token.clone();
            let outcome = if token.is_cancelled() {
                RunOutcome::Cancelled
            } else {
                emit_job_changed(&app, started.snapshot.clone());
                match work(self.handle(), app.clone(), started).await {
                    RunOutcome::Failed(_) if token.is_cancelled() => RunOutcome::Cancelled,
                    result => result,
                }
            };
            let snapshot = match outcome {
                RunOutcome::Succeeded => {
                    self.finish(
                        &job_id,
                        JobState::Succeeded,
                        Some(100.0),
                        Some("completed"),
                        None,
                    )
                    .await
                }
                RunOutcome::Failed(error) => {
                    self.finish(&job_id, JobState::Failed, None, Some("failed"), error)
                        .await
                }
                RunOutcome::FailedWithPhase { phase, error } => {
                    self.finish(&job_id, JobState::Failed, None, Some(phase), Some(error))
                        .await
                }
                RunOutcome::Cancelled => {
                    self.finish(&job_id, JobState::Cancelled, None, Some("cancelled"), None)
                        .await
                }
            };
            if let Some(snapshot) = snapshot {
                emit_job_changed(&app, snapshot);
            }
            self.wake_and_spawn_dependents(&app, &job_id).await;
        })
    }

    /// Run the registered runner for a job `try_start` just moved to `Running`
    /// and supervise it to completion. The runner executes in a child task so
    /// a panic inside it surfaces here as a join error instead of silently
    /// skipping the finish bookkeeping — an unsupervised crash would hold the
    /// kind's concurrency slot and dedupe key forever, wedging every later job
    /// of that kind in `Queued`. On crash the job is marked `Failed`,
    /// `job:changed` is emitted and freed slots drain the queue. The job's
    /// cancel token is indexed by task id ([`is_task_cancelled`]) for the
    /// runner's lifetime and cleaned up on every exit path. A missing runner fails the job and releases its slot.
    pub async fn run_started(&self, app: &tauri::AppHandle, started: StartedJob) {
        let runner = {
            let inner = self.inner.lock().await;
            inner.runners.get(&started.snapshot.kind).cloned()
        };
        let Some(runner) = runner else {
            let id = &started.snapshot.id;
            if let Some(snapshot) = self
                .finish(
                    id,
                    JobState::Failed,
                    None,
                    Some("failed"),
                    Some(format!(
                        "No runner registered for {:?}",
                        started.snapshot.kind
                    )),
                )
                .await
            {
                emit_job_changed(app, snapshot);
            }
            self.wake_and_spawn_dependents(app, id).await;
            return;
        };
        let job_id = started.snapshot.id.clone();
        let registration = started.registration.clone();
        let center = self.handle();
        let runner_app = app.clone();
        let join = tauri::async_runtime::spawn(async move {
            runner(center, runner_app, started).await;
        })
        .await;
        // A successor may already own this task id. Drop only our registration.
        drop(registration);
        if let Err(err) = join {
            if let Some(snapshot) = self.settle_crashed_runner(&job_id, &err).await {
                emit_job_changed(app, snapshot);
            }
            // The crashed runner never reached its own wake/drain tail.
            self.wake_and_spawn_dependents(app, &job_id).await;
        }
    }

    /// Crash half of the `run_started` supervisor: mark the job `Failed`
    /// (which releases its concurrency slot and dedupe key) so the queue for
    /// that kind keeps moving. Returns the terminal snapshot to emit, or
    /// `None` when the job already settled (e.g. cancelled mid-run), in which
    /// case `finish` keeps the earlier terminal state.
    async fn settle_crashed_runner(&self, job_id: &str, err: &tauri::Error) -> Option<JobSnapshot> {
        log::error!(
            target: "agentero::jobs",
            "job runner crashed: id={job_id} error={err}"
        );
        self.finish(
            job_id,
            JobState::Failed,
            None,
            Some("failed"),
            Some(format!("job runner crashed: {err}")),
        )
        .await
    }

    /// Spawn the runner for a job `try_start` just moved to `Running`.
    pub fn spawn_runner(&self, app: &tauri::AppHandle, started: StartedJob) {
        let center = self.handle();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            center.run_started(&app, started).await;
        });
    }

    /// Wake `Queued` jobs depending on `finished_id` and spawn any that became
    /// runnable; emits `job:changed` for jobs that transitioned to `Skipped`.
    async fn wake_and_spawn_dependents(&self, app: &tauri::AppHandle, finished_id: &str) {
        for outcome in self.wake_dependents(finished_id).await {
            match outcome {
                StartOutcome::Started(started) => self.spawn_runner(app, started),
                StartOutcome::Skipped(snapshot) => emit_job_changed(app, snapshot),
                StartOutcome::Waiting => {}
            }
        }
        self.drain_and_spawn(app).await;
    }

    /// Start any `Queued` job whose dependencies are ready and whose kind has
    /// a free concurrency slot, spawning its runner. Runs after every finish so
    /// a freed slot progresses the queue (lane order: focus, normal, idle).
    ///
    /// Jobs whose dependencies can never be satisfied (a failed / cancelled
    /// dependency under `AllSucceeded`, including a job cancelled without the
    /// finish path) are settled as `Skipped` here, so a dependent
    /// `LayoutTranslate` never stays queued forever after its layout analysis
    /// is cancelled.
    pub async fn drain_and_spawn(&self, app: &tauri::AppHandle) {
        loop {
            let candidate = {
                let inner = self.inner.lock().await;
                let mut found = None;
                'outer: for queue in [&inner.lanes.focus, &inner.lanes.normal, &inner.lanes.idle] {
                    for id in queue {
                        let Some(job) = inner.jobs.get(id) else {
                            continue;
                        };
                        if job.state != JobState::Queued {
                            continue;
                        }
                        let readiness = deps_readiness(&inner, job);
                        if readiness == DepsReadiness::Unreachable {
                            // `try_start` turns this into `Skipped` + emit; it
                            // needs no slot, so do not wait on the kind's cap.
                            found = Some(id.clone());
                            break 'outer;
                        }
                        if readiness != DepsReadiness::Ready {
                            continue;
                        }
                        let kind = job.kind;
                        let running = inner.running_by_kind.get(&kind).copied().unwrap_or(0);
                        if running >= kind_concurrency(&inner, kind) {
                            continue;
                        }
                        found = Some(id.clone());
                        break 'outer;
                    }
                }
                found
            };
            let Some(id) = candidate else {
                return;
            };
            match self.try_start(&id.0).await {
                StartOutcome::Started(started) => self.spawn_runner(app, started),
                StartOutcome::Skipped(snapshot) => emit_job_changed(app, snapshot),
                // Slot filled between the scan and try_start, or not startable;
                // stop draining and let the next finish re-try.
                StartOutcome::Waiting => return,
            }
        }
    }

    /// Merge keys into a running job's `params` (e.g. soft warnings before
    /// `Succeeded`). No-op when the job is missing or already terminal.
    pub async fn merge_running_job_params(&self, job_id: &str, patch: serde_json::Value) {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        let Some(job) = inner.jobs.get_mut(&id) else {
            return;
        };
        if job.state != JobState::Running {
            return;
        }
        Self::merge_params(job, patch);
    }

    fn merge_params(job: &mut Job, patch: serde_json::Value) {
        let mut params = job.params.take().unwrap_or_else(|| serde_json::json!({}));
        match (params.as_object_mut(), patch.as_object()) {
            (Some(dst), Some(src)) => {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            _ => params = patch,
        }
        job.params = Some(params);
    }

    async fn finish(
        &self,
        job_id: &str,
        state: JobState,
        progress: Option<f32>,
        phase: Option<&str>,
        error: Option<String>,
    ) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        let job = inner.jobs.get_mut(&id)?;
        // A late runner must not overwrite cancellation or a renderer report.
        if is_terminal_state(job.state) {
            return None;
        }
        job.progress = progress;
        job.phase = phase.map(str::to_string);
        job.error = error;
        settle_locked(&mut inner, &id, state)
    }

    /// Publish the exact snapshot updated under the lock, never a later re-read.
    pub async fn report_progress(
        &self,
        app: &tauri::AppHandle,
        job_id: &str,
        progress: f32,
        phase: String,
    ) {
        if let Some(snapshot) = self
            .job_report(job_id, Some(progress), Some(phase), None, None)
            .await
        {
            emit_job_changed(app, snapshot);
        }
    }

    // Host runners are already bound to the job. Renderer reports enter only
    // through report_renderer, which checks the caller before mutating anything.
    pub async fn job_report(
        &self,
        job_id: &str,
        progress: Option<f32>,
        phase: Option<String>,
        error: Option<String>,
        state: Option<JobState>,
    ) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        Self::apply_report(
            &mut inner,
            &JobId(job_id.to_owned()),
            progress,
            phase,
            error,
            state,
            None,
        )
    }

    async fn report_renderer(
        &self,
        label: &str,
        args: commands::JobReportArgs,
    ) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let id = JobId(args.job_id);
        let owner = inner.renderer_owners.get(&id)?;
        let job = inner.jobs.get(&id)?;
        if !job.renderer_claimed || owner.label != label || owner.instance != args.instance {
            return None;
        }
        // Translation progress is the only renderer output in the snapshot.
        // A patch must never be allowed to rewrite the job's input.
        if let Some(patch) = &args.params {
            let fields = patch.as_object()?;
            if job.kind != JobKind::LayoutTranslate
                || fields.len() != 1
                || !fields.contains_key("layoutTranslate")
            {
                return None;
            }
        }
        Self::apply_report(
            &mut inner,
            &id,
            args.progress,
            args.phase,
            args.error,
            args.state,
            args.params,
        )
    }

    fn apply_report(
        inner: &mut JobCenterInner,
        id: &JobId,
        progress: Option<f32>,
        phase: Option<String>,
        error: Option<String>,
        state: Option<JobState>,
        patch: Option<serde_json::Value>,
    ) -> Option<JobSnapshot> {
        let job = inner.jobs.get_mut(id)?;
        if job.state != JobState::Running || state == Some(JobState::Queued) {
            return None;
        }
        if inner
            .cancel_tokens
            .get(id)
            .is_some_and(CancellationToken::is_cancelled)
        {
            if !state.is_some_and(is_terminal_state) {
                return None;
            }
            job.phase = None;
        }
        if let Some(patch) = patch {
            Self::merge_params(job, patch);
        }
        if progress.is_some() {
            job.progress = progress;
        }
        if phase.is_some() {
            job.phase = phase;
        }
        if error.is_some() {
            job.error = error;
        }
        if let Some(next) = state.filter(|s| is_terminal_state(*s)) {
            return settle_locked(inner, id, next);
        }
        Some(job.snapshot())
    }

    async fn wait_for_terminal(
        &self,
        job_id: &str,
        timeout: std::time::Duration,
    ) -> Option<JobState> {
        let id = JobId(job_id.to_owned());
        let waiter = {
            let mut inner = self.inner.lock().await;
            let state = inner.jobs.get(&id)?.state;
            if is_terminal_state(state) {
                return Some(state);
            }
            inner
                .terminal_waiters
                .entry(id.clone())
                .or_default()
                .clone()
        };
        let _ = tokio::time::timeout(timeout, waiter.notified()).await;
        let mut inner = self.inner.lock().await;
        inner.terminal_waiters.remove(&id);
        let state = inner.jobs.get(&id)?.state;
        is_terminal_state(state).then_some(state)
    }

    #[cfg(test)]
    async fn mark_succeeded_for_test(&self, job_id: &str) {
        self.finish(
            job_id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await;
    }

    #[cfg(test)]
    async fn next_queued_for_test(&self) -> Option<String> {
        self.inner.lock().await.lanes.next_eligible().map(|id| id.0)
    }

    #[cfg(test)]
    async fn enqueue_for_test(
        &self,
        kind: JobKind,
        vault: PathBuf,
        path: &str,
        depends_on: Vec<JobId>,
        dep_policy: DepPolicy,
    ) -> JobId {
        let id = JobId(uuid::Uuid::new_v4().to_string());
        let job = Job {
            id: id.clone(),
            kind,
            lane: JobLane::Normal,
            vault_path: canonicalize_best_effort(&vault),
            vault_id: vault.to_string_lossy().to_string(),
            paper_path: Some(path.to_string()),
            fingerprint: format!("test:{}", id.0),
            depends_on,
            dep_policy,
            attempts: 0,
            renderer_claimed: false,
            state: JobState::Queued,
            progress: Some(0.0),
            phase: Some("queued".into()),
            error: None,
            force: false,
            host: kind.exec_host(),
            params: None,
            task_id: None,
        };
        let mut inner = self.inner.lock().await;
        inner.lanes.push(JobLane::Normal, id.clone());
        inner.jobs.insert(id.clone(), job);
        id
    }

    #[cfg(test)]
    async fn state_for_test(&self, job_id: &str) -> Option<JobState> {
        let inner = self.inner.lock().await;
        inner.jobs.get(&JobId(job_id.to_string())).map(|j| j.state)
    }

    #[cfg(test)]
    async fn running_count_for_test(&self, kind: JobKind) -> usize {
        self.inner
            .lock()
            .await
            .running_by_kind
            .get(&kind)
            .copied()
            .unwrap_or(0)
    }

    #[cfg(test)]
    async fn cancel_token_count_for_test(&self) -> usize {
        self.inner.lock().await.cancel_tokens.len()
    }
}

impl Default for JobCenter {
    fn default() -> Self {
        Self::new()
    }
}

/// Built-in runner for renderer-executed kinds ([`ExecHost::Renderer`], e.g.
/// `LayoutAnalyze` / `Import`): offer the job to the frontend and wait for a
/// terminal `job_report`. The renderer runs the work (ONNX model, or the
/// multi-command import orchestration) and calls back with progress / success /
/// failure. Lives in the scheduler (not a business domain) because it is the
/// renderer-offer protocol itself.
fn renderer_offer_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let snapshot = started.snapshot;
        let job_id = snapshot.id;
        let offer = JobOfferPayload {
            job_id: job_id.clone(),
            kind: snapshot.kind,
            // UI drafts use the caller's spelling. Dedupe still uses the canonical root.
            vault_path: snapshot.vault_id,
            paper_path: snapshot.paper_path,
            force: snapshot.force,
            params: snapshot.params,
        };
        let target = center
            .inner
            .lock()
            .await
            .renderer_owners
            .get(&JobId(job_id.clone()))
            .cloned();
        let offered = match target {
            Some(owner) => app.emit_to(
                tauri::EventTarget::webview_window(owner.label),
                JOB_OFFER_EVENT,
                offer,
            ),
            None => app.emit(JOB_OFFER_EVENT, offer),
        };
        if let Err(error) = offered {
            return RunOutcome::Failed(Some(error.to_string()));
        }

        match center
            .wait_for_terminal(&job_id, RENDERER_JOB_TIMEOUT)
            .await
        {
            // The renderer has already committed the immutable result, including
            // its diagnostics. The supervisor's finish is a no-op for terminals.
            Some(JobState::Succeeded | JobState::Skipped) => RunOutcome::Succeeded,
            Some(JobState::Failed) => RunOutcome::Failed(None),
            Some(JobState::Cancelled) => RunOutcome::Cancelled,
            _ => RunOutcome::Failed(Some("renderer job report timeout".into())),
        }
    })
}

pub fn emit_job_changed(app: &tauri::AppHandle, job: JobSnapshot) {
    let payload = JobChangedPayload { job };
    let _ = app.emit(JOB_CHANGED_EVENT, &payload);
    crate::features::lifecycle::emit_job_terminal(app, &payload.job);
}

/// Byte/count progress for a projected job row. Host-side emitters (model
/// download runner, citing-scan command) go through this; `agentero-core`
/// emitters (asset downloads, import batches) share the event-name constant
/// because core cannot reach the JobCenter.
pub fn emit_job_progress(
    app: &tauri::AppHandle,
    payload: &agentero_core::features::paper::import::download::AssetDownloadProgress,
) {
    let _ = app.emit(
        agentero_core::features::paper::import::download::JOB_PROGRESS_EVENT,
        payload,
    );
}

pub fn parse_lane(lane: Option<JobLane>) -> JobLane {
    lane.unwrap_or_default()
}

pub fn validate_job_paper(vault_path: &str, path_raw: &str) -> Result<(PathBuf, String), AppError> {
    let vault = crate::core::fs::resolve_vault(vault_path)?;
    let (_, path) = crate::core::fs::resolve_paper_dir(&vault, path_raw)?;
    Ok((vault, path))
}

/// Start an already-enqueued job right away. No-op while its dependencies are
/// pending; `Skipped` snapshots are re-emitted. Dependent jobs are normally
/// woken by their dependency's finish, but that finish can land between the two
/// enqueues, so import pipelines call this once after registering the pair.
pub async fn start_enqueued_job(
    app: &tauri::AppHandle,
    center: &JobCenter,
    snapshot: &JobSnapshot,
) {
    match center.try_start(&snapshot.id).await {
        StartOutcome::Started(started) => center.spawn_runner(app, started),
        StartOutcome::Skipped(skipped) => emit_job_changed(app, skipped),
        StartOutcome::Waiting => {}
    }
}

/// Import follow-up for entry points that write the PDF outside the
/// `DownloadAssets` runner (plaza, Connector attachments): enqueue and start
/// layout analysis and, when Settings → Translate → auto-translate-after-import
/// is on, its dependent background translation. No-op without an app handle
/// (headless / CLI).
pub fn spawn_layout_after_import(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        let settings = app.state::<crate::features::system::settings::AppSettingsStore>();
        let backend = settings.layout_backend();
        let auto_translate = settings.auto_translate_import();
        center.apply_layout_backend(&backend).await;
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                &vault,
                &path_rel,
                JobLane::Normal,
                false,
                auto_translate,
            )
            .await;
        emit_job_changed(&app, layout.clone());
        if let Some(translate) = translate {
            emit_job_changed(&app, translate.clone());
            // The layout job may already have settled (dedupe hit); wake the
            // dependent here instead of relying on a finish event.
            start_enqueued_job(&app, &center, &translate).await;
        }
        start_enqueued_job(&app, &center, &layout).await;
    });
}

pub fn spawn_parse_body_after_assets(
    app: Option<&tauri::AppHandle>,
    vault: &Path,
    path_rel: &str,
    force: bool,
) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        let snapshot = center
            .enqueue_parse_body(&vault, &path_rel, JobLane::Normal, force, None)
            .await;
        emit_job_changed(&app, snapshot.clone());
        match center.try_start(&snapshot.id).await {
            StartOutcome::Started(started) => {
                center.run_started(&app, started).await;
            }
            StartOutcome::Skipped(skipped) => emit_job_changed(&app, skipped),
            StartOutcome::Waiting => {}
        }
    });
}

/// Enqueue + try-start one deferred-recognition job for a freshly committed
/// local PDF import (see `import_one_local_pdf`).
pub fn spawn_recognize_metadata(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        let key = canonicalize_best_effort(&vault);
        if !app
            .state::<crate::app::vault_session::VaultHolders>()
            .is_held(&key.to_string_lossy())
        {
            return;
        }
        let snapshot = center
            .enqueue_recognize_metadata(&vault, &path_rel, JobLane::Normal, false)
            .await;
        emit_job_changed(&app, snapshot.clone());
        match center.try_start(&snapshot.id).await {
            StartOutcome::Started(started) => {
                center.run_started(&app, started).await;
            }
            StartOutcome::Skipped(skipped) => emit_job_changed(&app, skipped),
            StartOutcome::Waiting => {}
        }
    });
}

/// Cancel tokens of running jobs indexed by the cooperative-polling task id
/// (the job's own id, or its explicit `task_id` override). Host command chains
/// poll [`is_task_cancelled`] directly, and the app assembly installs the same
/// lookup as the `agentero_core::cancel` probe so deep core code (pdf parse
/// engines, asset downloaders, citing scans) sees job cancellation too.
/// A renderer proxy can exit before its native command. Both hold the
/// registration, so the signal remains discoverable until the last exit.
static TASK_CANCEL_TOKENS: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, std::sync::Weak<TaskCancelRegistration>>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

pub(crate) fn task_cancel_token(task_id: &str) -> Option<Arc<TaskCancelRegistration>> {
    TASK_CANCEL_TOKENS.lock().ok()?.get(task_id)?.upgrade()
}

pub fn is_task_cancelled(task_id: &str) -> bool {
    task_cancel_token(task_id).is_some_and(|registration| registration.is_cancelled())
}

#[derive(Debug)]
pub(crate) struct TaskCancelRegistration {
    task_id: String,
    token: CancellationToken,
}

impl TaskCancelRegistration {
    fn new(task_id: &str, token: &CancellationToken) -> Arc<Self> {
        let registration = Arc::new(Self {
            task_id: task_id.into(),
            token: token.clone(),
        });
        if let Ok(mut tokens) = TASK_CANCEL_TOKENS.lock() {
            tokens.insert(task_id.into(), Arc::downgrade(&registration));
        }
        registration
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }
}

impl Drop for TaskCancelRegistration {
    fn drop(&mut self) {
        if let Ok(mut tokens) = TASK_CANCEL_TOKENS.lock() {
            if tokens
                .get(&self.task_id)
                .is_some_and(|entry| std::ptr::eq(entry.as_ptr(), self))
            {
                tokens.remove(&self.task_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn renderer(label: &str) -> RendererId {
        RendererId {
            label: label.into(),
            instance: "webview".into(),
        }
    }

    fn vault(name: &str) -> PathBuf {
        PathBuf::from(format!("/tmp/agentero-job-center-{name}"))
    }

    #[tokio::test]
    async fn enqueue_dedupes_active_job() {
        let center = JobCenter::new();
        let first = center
            .enqueue_parse_refs(vault("dedupe"), "papers/a", JobLane::Normal, false)
            .await;
        let duplicate = center
            .enqueue_parse_refs(vault("dedupe"), "papers/a", JobLane::Normal, false)
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(center.list(None, None).await.len(), 1);
    }

    #[tokio::test]
    async fn reorder_queued_rewrites_the_lane_order() {
        let center = JobCenter::new();
        let vault = vault("reorder");
        let mut ids = Vec::new();
        for path in ["papers/a", "papers/b", "papers/c"] {
            ids.push(
                center
                    .enqueue_for_test(
                        JobKind::Import,
                        vault.clone(),
                        path,
                        Vec::new(),
                        DepPolicy::AllSettled,
                    )
                    .await,
            );
        }
        let requested: Vec<String> = ids.iter().rev().map(|id| id.0.clone()).collect();

        assert!(center.reorder_queued(&requested).await);

        let inner = center.inner.lock().await;
        let order: Vec<String> = inner.lanes.normal.iter().map(|id| id.0.clone()).collect();
        assert_eq!(order, requested);
    }

    #[tokio::test]
    async fn reorder_queued_ignores_running_jobs() {
        let center = JobCenter::new();
        let vault = vault("reorder-running");
        let first = center
            .enqueue_for_test(
                JobKind::Import,
                vault.clone(),
                "papers/a",
                Vec::new(),
                DepPolicy::AllSettled,
            )
            .await;
        let second = center
            .enqueue_for_test(
                JobKind::Import,
                vault.clone(),
                "papers/b",
                Vec::new(),
                DepPolicy::AllSettled,
            )
            .await;
        let third = center
            .enqueue_for_test(
                JobKind::Import,
                vault,
                "papers/c",
                Vec::new(),
                DepPolicy::AllSettled,
            )
            .await;
        assert!(matches!(
            center.try_start(&first.0).await,
            StartOutcome::Started(_)
        ));

        // The running job is not in the lane; only the queued tail can move.
        assert!(
            center
                .reorder_queued(&[third.0.clone(), second.0.clone()])
                .await
        );
        let inner = center.inner.lock().await;
        let order: Vec<String> = inner.lanes.normal.iter().map(|id| id.0.clone()).collect();
        assert_eq!(order, vec![third.0, second.0]);
    }

    #[tokio::test]
    async fn snapshot_keeps_the_raw_caller_vault_as_vault_id() {
        // A real directory so canonicalization actually rewrites the input
        // (drops the trailing separator; macOS resolves the temp symlink, and
        // Windows additionally adds the `\\?\` prefix). `vault_id` must keep
        // the caller's string verbatim — frontend filtering compares it with
        // `getVaultPath()`.
        let dir = std::env::temp_dir().join("agentero-job-vault-id-test");
        std::fs::create_dir_all(&dir).expect("create temp vault dir");
        let raw = format!("{}{}", dir.display(), std::path::MAIN_SEPARATOR);
        let center = JobCenter::new();
        let first = center
            .enqueue_parse_refs(PathBuf::from(&raw), "papers/a", JobLane::Normal, false)
            .await;
        assert_eq!(first.vault_id, raw);
        assert_ne!(first.vault_path, raw);

        // Dedupe still keys on the canonical path: re-enqueueing with the
        // other spelling returns the same job.
        let second = center
            .enqueue_parse_refs(dir.clone(), "papers/a", JobLane::Normal, false)
            .await;
        assert_eq!(first.id, second.id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn enqueue_dedupes_active_parse_body_job() {
        let center = JobCenter::new();
        let first = center
            .enqueue_parse_body(
                vault("dedupe-body"),
                "papers/a",
                JobLane::Normal,
                false,
                None,
            )
            .await;
        let duplicate = center
            .enqueue_parse_body(
                vault("dedupe-body"),
                "papers/a",
                JobLane::Normal,
                false,
                None,
            )
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::ParseBody);
        assert_eq!(first.fingerprint, "parseBody:v1:force:false");
        assert_eq!(center.list(None, None).await.len(), 1);
    }

    #[tokio::test]
    async fn completed_job_releases_dedupe_key() {
        let center = JobCenter::new();
        let first = center
            .enqueue_parse_refs(vault("release"), "papers/a", JobLane::Normal, false)
            .await;

        center.mark_succeeded_for_test(&first.id).await;

        let next = center
            .enqueue_parse_refs(vault("release"), "papers/a", JobLane::Normal, false)
            .await;
        assert_ne!(first.id, next.id);
    }

    #[tokio::test]
    async fn focus_promotes_matching_paper_jobs() {
        let center = JobCenter::new();
        let vault = vault("focus");
        let target = center
            .enqueue_parse_refs(vault.clone(), "papers/a", JobLane::Normal, false)
            .await;
        center
            .enqueue_parse_refs(vault.clone(), "papers/b", JobLane::Normal, false)
            .await;

        let promoted = center.promote_paper(&vault, "papers/a").await;

        assert_eq!(promoted.len(), 1);
        assert_eq!(promoted[0].id, target.id);
        assert_eq!(promoted[0].lane, JobLane::Focus);
        assert_eq!(
            center.next_queued_for_test().await.as_deref(),
            Some(target.id.as_str())
        );
    }

    #[tokio::test]
    async fn list_filters_by_vault_and_path() {
        let center = JobCenter::new();
        let vault_a = vault("list-a");
        let vault_b = vault("list-b");
        center
            .enqueue_parse_refs(vault_a.clone(), "papers/a", JobLane::Normal, false)
            .await;
        center
            .enqueue_parse_refs(vault_a.clone(), "papers/b", JobLane::Normal, false)
            .await;
        center
            .enqueue_parse_refs(vault_b.clone(), "papers/a", JobLane::Normal, false)
            .await;

        assert_eq!(center.list(Some(&vault_a), None).await.len(), 2);
        let filtered = center.list(Some(&vault_a), Some("papers/a")).await;
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].paper_path.as_deref(), Some("papers/a"));
    }

    #[tokio::test]
    async fn cancel_marks_queued_job_cancelled() {
        let center = JobCenter::new();
        let job = center
            .enqueue_parse_refs(vault("cancel"), "papers/a", JobLane::Normal, false)
            .await;

        assert!(center.cancel(&job.id).await);
        let jobs = center.list(None, Some("papers/a")).await;
        assert_eq!(jobs[0].state, JobState::Cancelled);
    }

    #[tokio::test]
    async fn cancel_for_paper_cancels_matching_and_nested_jobs() {
        let center = JobCenter::new();
        let vault = vault("cancel-paper");
        center
            .enqueue_parse_refs(vault.clone(), "papers/a", JobLane::Normal, false)
            .await;
        center
            .enqueue_parse_body(vault.clone(), "papers/a", JobLane::Normal, false, None)
            .await;
        center
            .enqueue_parse_refs(vault.clone(), "papers/a/sub", JobLane::Normal, false)
            .await;
        let sibling = center
            .enqueue_parse_refs(vault.clone(), "papers/ab", JobLane::Normal, false)
            .await;
        let other = center
            .enqueue_parse_refs(vault.clone(), "papers/b", JobLane::Normal, false)
            .await;

        let cancelled = center.cancel_for_paper(&vault, "papers/a").await;
        assert_eq!(cancelled.len(), 3);
        assert!(cancelled.iter().all(|job| job.state == JobState::Cancelled));

        assert_eq!(
            center.snapshot(&sibling.id).await.unwrap().state,
            JobState::Queued
        );
        assert_eq!(
            center.snapshot(&other.id).await.unwrap().state,
            JobState::Queued
        );
        // Idempotent: nothing left to cancel for that paper.
        assert!(center.cancel_for_paper(&vault, "papers/a").await.is_empty());
    }

    #[tokio::test]
    async fn cancel_for_vault_cancels_only_matching_active_jobs() {
        let center = JobCenter::new();
        let vault_a = vault("cancel-vault-a");
        let vault_b = vault("cancel-vault-b");
        let a = center
            .enqueue_parse_refs(vault_a.clone(), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_parse_refs(vault_b.clone(), "papers/b", JobLane::Normal, false)
            .await;
        assert_eq!(a.state, JobState::Queued);
        assert_eq!(b.state, JobState::Queued);

        let cancelled = center.cancel_for_vault(&vault_a).await;
        assert_eq!(cancelled.len(), 1);
        assert_eq!(cancelled[0].vault_path, vault_a.to_string_lossy());
        assert_eq!(cancelled[0].state, JobState::Cancelled);
        assert_eq!(
            center.snapshot(&b.id).await.expect("other job").state,
            JobState::Queued
        );
    }

    #[test]
    fn dependency_policy_shape_round_trips() {
        let settled = serde_json::to_value(DepPolicy::AllSettled).unwrap();
        let succeeded = serde_json::to_value(DepPolicy::AllSucceeded).unwrap();
        assert_eq!(settled, serde_json::json!("allSettled"));
        assert_eq!(succeeded, serde_json::json!("allSucceeded"));
    }

    #[tokio::test]
    async fn try_start_returns_ready_when_no_deps() {
        let center = JobCenter::new();
        let id = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault("try-start-no-deps"),
                "papers/a",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        match center.try_start(&id.0).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn try_start_waits_when_dependency_pending() {
        let center = JobCenter::new();
        let vault = vault("try-start-pending");
        let dep = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault.clone(),
                "papers/dep",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        let dependent = center
            .enqueue_for_test(
                JobKind::ParseBody,
                vault,
                "papers/a",
                vec![dep],
                DepPolicy::AllSucceeded,
            )
            .await;
        match center.try_start(&dependent.0).await {
            StartOutcome::Waiting => {}
            other => panic!("expected Waiting, got {other:?}"),
        }
        assert_eq!(
            center.state_for_test(&dependent.0).await,
            Some(JobState::Queued)
        );
    }

    #[tokio::test]
    async fn try_start_skips_when_all_succeeded_policy_hits_failed_dependency() {
        let center = JobCenter::new();
        let vault = vault("try-start-unreachable");
        let dep = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault.clone(),
                "papers/dep",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        center
            .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
            .await;
        let dependent = center
            .enqueue_for_test(
                JobKind::ParseBody,
                vault,
                "papers/a",
                vec![dep],
                DepPolicy::AllSucceeded,
            )
            .await;
        match center.try_start(&dependent.0).await {
            StartOutcome::Skipped(snapshot) => {
                assert_eq!(snapshot.state, JobState::Skipped);
            }
            other => panic!("expected Skipped, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn try_start_ready_when_all_settled_policy_hits_failed_dependency() {
        let center = JobCenter::new();
        let vault = vault("try-start-all-settled");
        let dep = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault.clone(),
                "papers/dep",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        center
            .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
            .await;
        let dependent = center
            .enqueue_for_test(
                JobKind::ParseBody,
                vault,
                "papers/a",
                vec![dep],
                DepPolicy::AllSettled,
            )
            .await;
        match center.try_start(&dependent.0).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn finish_wakes_ready_dependent_job() {
        let center = JobCenter::new();
        let vault = vault("wake-ready");
        let dep = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault.clone(),
                "papers/dep",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        let dependent = center
            .enqueue_for_test(
                JobKind::ParseBody,
                vault,
                "papers/a",
                vec![dep.clone()],
                DepPolicy::AllSucceeded,
            )
            .await;

        center.mark_succeeded_for_test(&dep.0).await;
        let woken = center.wake_dependents(&dep.0).await;

        assert_eq!(woken.len(), 1);
        match &woken[0] {
            StartOutcome::Started(started) => {
                assert_eq!(started.snapshot.kind, JobKind::ParseBody);
                assert_eq!(started.snapshot.id, dependent.0);
            }
            other => panic!("expected Started, got {other:?}"),
        }
        assert_eq!(
            center.state_for_test(&dependent.0).await,
            Some(JobState::Running)
        );
    }

    #[tokio::test]
    async fn finish_skips_dependent_when_dependency_failed_under_all_succeeded() {
        let center = JobCenter::new();
        let vault = vault("wake-skip");
        let dep = center
            .enqueue_for_test(
                JobKind::ParseRefs,
                vault.clone(),
                "papers/dep",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        let dependent = center
            .enqueue_for_test(
                JobKind::ParseBody,
                vault,
                "papers/a",
                vec![dep.clone()],
                DepPolicy::AllSucceeded,
            )
            .await;

        center
            .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
            .await;
        let woken = center.wake_dependents(&dep.0).await;

        assert_eq!(woken.len(), 1);
        match &woken[0] {
            StartOutcome::Skipped(snapshot) => assert_eq!(snapshot.state, JobState::Skipped),
            other => panic!("expected Skipped, got {other:?}"),
        }
        assert_eq!(
            center.state_for_test(&dependent.0).await,
            Some(JobState::Skipped)
        );
    }

    #[tokio::test]
    async fn enqueue_dedupes_active_layout_analyze_job() {
        let center = JobCenter::new();
        let first = center
            .enqueue_layout_analyze(vault("dedupe-layout"), "papers/a", JobLane::Normal, false)
            .await;
        let duplicate = center
            .enqueue_layout_analyze(vault("dedupe-layout"), "papers/a", JobLane::Normal, false)
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::LayoutAnalyze);
        assert_eq!(first.fingerprint, "layoutAnalyze:v1:force:false");
        assert_eq!(center.list(None, None).await.len(), 1);
    }

    #[tokio::test]
    async fn layout_analyze_job_report_updates_progress_and_state() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-report"), "papers/a", JobLane::Normal, false)
            .await;
        match center.try_start(&snapshot.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }

        let reported = center
            .job_report(
                &snapshot.id,
                Some(42.0),
                Some("analyzing".into()),
                None,
                None,
            )
            .await
            .expect("report returned snapshot");
        assert_eq!(reported.progress, Some(42.0));
        assert_eq!(reported.phase.as_deref(), Some("analyzing"));
        assert_eq!(reported.state, JobState::Running);

        let terminal = center
            .job_report(
                &snapshot.id,
                Some(100.0),
                Some("completed".into()),
                None,
                Some(JobState::Succeeded),
            )
            .await
            .expect("terminal report returned snapshot");
        assert_eq!(terminal.state, JobState::Succeeded);
        assert_eq!(terminal.progress, Some(100.0));
    }

    #[tokio::test]
    async fn layout_analyze_job_report_terminal_frees_concurrency_slot() {
        let center = JobCenter::new();
        let a = center
            .enqueue_layout_analyze(vault("report-free-a"), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_layout_analyze(vault("report-free-b"), "papers/b", JobLane::Normal, false)
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected first Started, got {other:?}"),
        }
        match center.try_start(&b.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected second Waiting at cap, got {other:?}"),
        }
        assert_eq!(
            center.running_count_for_test(JobKind::LayoutAnalyze).await,
            1
        );

        // Production path: the renderer reports succeeded, then the runner
        // calls finish(). finish() must not be the only place that frees the slot.
        center
            .job_report(
                &a.id,
                Some(100.0),
                Some("completed".into()),
                None,
                Some(JobState::Succeeded),
            )
            .await
            .expect("terminal report");
        assert_eq!(
            center.running_count_for_test(JobKind::LayoutAnalyze).await,
            0
        );

        center
            .finish(
                &a.id,
                JobState::Succeeded,
                Some(100.0),
                Some("completed"),
                None,
            )
            .await;
        assert_eq!(
            center.running_count_for_test(JobKind::LayoutAnalyze).await,
            0
        );
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started after terminal report freed the slot, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn layout_analyze_job_report_fails_and_sets_error() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-fail"), "papers/a", JobLane::Normal, false)
            .await;
        center.try_start(&snapshot.id).await;

        let reported = center
            .job_report(
                &snapshot.id,
                None,
                None,
                Some("onnx failed".into()),
                Some(JobState::Failed),
            )
            .await
            .expect("failed report returned snapshot");
        assert_eq!(reported.state, JobState::Failed);
        assert_eq!(reported.error.as_deref(), Some("onnx failed"));
    }

    #[tokio::test]
    async fn layout_analyze_job_report_cancelled() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-cancel"), "papers/a", JobLane::Normal, false)
            .await;
        center.try_start(&snapshot.id).await;

        let reported = center
            .job_report(
                &snapshot.id,
                None,
                Some("cancelled".into()),
                None,
                Some(JobState::Cancelled),
            )
            .await
            .expect("cancelled report returned snapshot");
        assert_eq!(reported.state, JobState::Cancelled);
    }

    #[tokio::test]
    async fn layout_analyze_job_report_ignored_when_not_running() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-ignore"), "papers/a", JobLane::Normal, false)
            .await;
        assert!(center
            .job_report(&snapshot.id, Some(50.0), None, None, None)
            .await
            .is_none());

        center.try_start(&snapshot.id).await;
        center
            .finish(&snapshot.id, JobState::Failed, None, Some("failed"), None)
            .await;
        assert!(center
            .job_report(&snapshot.id, Some(75.0), None, None, None)
            .await
            .is_none());
    }

    #[tokio::test]
    async fn layout_analyze_job_waits_for_terminal_state() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-wait"), "papers/a", JobLane::Normal, false)
            .await;
        center.try_start(&snapshot.id).await;

        let reporter = center.handle();
        let id = snapshot.id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            reporter
                .job_report(&id, None, None, None, Some(JobState::Succeeded))
                .await;
        });

        let terminal = center
            .wait_for_terminal(&snapshot.id, std::time::Duration::from_secs(5))
            .await;
        assert_eq!(terminal, Some(JobState::Succeeded));
    }

    #[tokio::test]
    async fn layout_analyze_job_times_out_waiting_for_terminal_state() {
        let center = JobCenter::new();
        let snapshot = center
            .enqueue_layout_analyze(vault("layout-timeout"), "papers/a", JobLane::Normal, false)
            .await;
        center.try_start(&snapshot.id).await;

        let terminal = center
            .wait_for_terminal(&snapshot.id, std::time::Duration::from_millis(100))
            .await;
        assert_eq!(terminal, None);
    }

    #[tokio::test]
    async fn layout_analyze_concurrency_cap_is_one() {
        let center = JobCenter::new();
        let a = center
            .enqueue_layout_analyze(vault("conc-layout-a"), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_layout_analyze(vault("conc-layout-b"), "papers/b", JobLane::Normal, false)
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected first Started, got {other:?}"),
        }
        // LayoutAnalyze cap is 1: the second stays queued while the first runs.
        match center.try_start(&b.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected second Waiting at cap, got {other:?}"),
        }

        center
            .finish(
                &a.id,
                JobState::Succeeded,
                Some(100.0),
                Some("completed"),
                None,
            )
            .await;
        // Slot freed: the queued job can now start.
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started after slot freed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn layout_analyze_paddle_backend_has_no_concurrency_cap() {
        let center = JobCenter::new();
        center.apply_layout_backend("paddle").await;
        let a = center
            .enqueue_layout_analyze(vault("paddle-a"), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_layout_analyze(vault("paddle-b"), "papers/b", JobLane::Normal, false)
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected first Started, got {other:?}"),
        }
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected paddle jobs to start in parallel, got {other:?}"),
        }
        assert_eq!(
            center.running_count_for_test(JobKind::LayoutAnalyze).await,
            2
        );

        center.apply_layout_backend("local").await;
        let c = center
            .enqueue_layout_analyze(vault("paddle-c"), "papers/c", JobLane::Normal, false)
            .await;
        match center.try_start(&c.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected local cap to apply after switch, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn parse_refs_concurrency_cap_is_two() {
        let center = JobCenter::new();
        let a = center
            .enqueue_parse_refs(vault("conc-refs-a"), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_parse_refs(vault("conc-refs-b"), "papers/b", JobLane::Normal, false)
            .await;
        let c = center
            .enqueue_parse_refs(vault("conc-refs-c"), "papers/c", JobLane::Normal, false)
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected a Started, got {other:?}"),
        }
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected b Started, got {other:?}"),
        }
        // ParseRefs cap is 2: the third stays queued.
        match center.try_start(&c.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected c Waiting at cap, got {other:?}"),
        }

        center
            .finish(
                &a.id,
                JobState::Succeeded,
                Some(100.0),
                Some("completed"),
                None,
            )
            .await;
        match center.try_start(&c.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected c Started after slot freed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn concurrency_slots_are_independent_per_kind() {
        let center = JobCenter::new();
        let layout = center
            .enqueue_layout_analyze(vault("conc-mix"), "papers/a", JobLane::Normal, false)
            .await;
        let refs = center
            .enqueue_parse_refs(vault("conc-mix"), "papers/a", JobLane::Normal, false)
            .await;

        // Different kinds do not share slots.
        match center.try_start(&layout.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected layout Started, got {other:?}"),
        }
        match center.try_start(&refs.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected refs Started alongside layout, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn cancel_running_job_frees_slot_and_keeps_terminal_state() {
        let center = JobCenter::new();
        let a = center
            .enqueue_layout_analyze(vault("cancel-run-a"), "papers/a", JobLane::Normal, false)
            .await;
        let b = center
            .enqueue_layout_analyze(vault("cancel-run-b"), "papers/b", JobLane::Normal, false)
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected a Started, got {other:?}"),
        }
        match center.try_start(&b.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected b Waiting at cap, got {other:?}"),
        }

        // Cancel the running job: it becomes Cancelled and frees its slot.
        assert!(center.cancel(&a.id).await);
        assert_eq!(
            center.state_for_test(&a.id).await,
            Some(JobState::Cancelled)
        );
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected b Started after cancel freed the slot, got {other:?}"),
        }

        // A late finish() from the runner must not overwrite the Cancelled state.
        center
            .finish(&a.id, JobState::Failed, None, Some("failed"), None)
            .await;
        assert_eq!(
            center.state_for_test(&a.id).await,
            Some(JobState::Cancelled)
        );
    }

    #[tokio::test]
    async fn enqueue_dedupes_active_download_assets_job() {
        let center = JobCenter::new();
        let first = center
            .enqueue_download_assets(vault("dedupe-dl"), "papers/a", JobLane::Normal, false)
            .await;
        let duplicate = center
            .enqueue_download_assets(vault("dedupe-dl"), "papers/a", JobLane::Normal, false)
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::DownloadAssets);
        assert_eq!(first.fingerprint, "downloadAssets:v1:force:false");
        assert_eq!(center.list(None, None).await.len(), 1);
    }

    /// Import jobs dedupe on their `params` payload: the same source (URL /
    /// identifier) collapses to one active job, a different source does not.
    #[tokio::test]
    async fn enqueue_dedupes_import_job_by_params() {
        let center = JobCenter::new();
        let vault = vault("dedupe-import");
        let params_a =
            serde_json::json!({ "mode": "lookup", "text": "https://arxiv.org/abs/1706.03762" });
        let first = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::Import,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(params_a.clone()),
            )
            .await;
        let duplicate = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::Import,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(params_a),
            )
            .await;
        let other = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::Import,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "mode": "lookup", "text": "10.1234/xyz" })),
            )
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::Import);
        assert_eq!(first.host, ExecHost::Renderer);
        assert!(first
            .fingerprint
            .starts_with("import:v1:force:false:params:"));
        assert_ne!(first.id, other.id);
        assert_eq!(center.list(None, None).await.len(), 2);
    }

    /// The `Import` cap defaults to 3 and is re-applied from the settings value;
    /// a freed slot lets the queued import start.
    #[tokio::test]
    async fn import_concurrency_cap_gates_queue() {
        let center = JobCenter::new();
        center.apply_import_concurrency(1).await;
        let vault = vault("conc-import");
        let a = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::Import,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "mode": "lookup", "text": "a" })),
            )
            .await;
        let b = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::Import,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "mode": "lookup", "text": "b" })),
            )
            .await;

        match center.try_start(&a.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected a Started, got {other:?}"),
        }
        match center.try_start(&b.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected b Waiting at cap, got {other:?}"),
        }

        center
            .job_report(&a.id, Some(100.0), None, None, Some(JobState::Succeeded))
            .await;
        match center.try_start(&b.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected b Started after slot freed, got {other:?}"),
        }
    }

    /// The layout-model download is a global Host job: every trigger shares
    /// the empty vault/paper scope, so concurrent re-triggers collapse into
    /// one active job.
    #[tokio::test]
    async fn enqueue_dedupes_model_download_job_globally() {
        let center = JobCenter::new();
        let first = center.enqueue_model_download(JobLane::Normal, false).await;
        let duplicate = center.enqueue_model_download(JobLane::Normal, false).await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::ModelDownload);
        assert_eq!(first.host, ExecHost::Host);
        assert_eq!(first.fingerprint, "modelDownload:v1:force:false");
        assert_eq!(first.paper_path.as_deref(), Some(""));
        assert_eq!(center.list(None, None).await.len(), 1);

        // Settled jobs release the key: a later trigger starts a fresh job.
        center.mark_succeeded_for_test(&first.id).await;
        let next = center.enqueue_model_download(JobLane::Normal, false).await;
        assert_ne!(next.id, first.id);
    }

    /// Bulk metadata refresh is renderer-executed and dedupes on its paper
    /// list: the same selection collapses, a distinct selection does not.
    #[tokio::test]
    async fn enqueue_dedupes_metadata_refresh_job_by_params() {
        let center = JobCenter::new();
        let vault = vault("metadata-refresh");
        let params_a = serde_json::json!({ "papers": [{ "path": "papers/a", "query": "10.1/x" }] });
        let first = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::MetadataRefresh,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(params_a.clone()),
            )
            .await;
        let duplicate = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::MetadataRefresh,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(params_a),
            )
            .await;
        let other = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::MetadataRefresh,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "papers": [{ "path": "papers/b", "query": "10.1/y" }] })),
            )
            .await;

        assert_eq!(first.id, duplicate.id);
        assert_eq!(first.kind, JobKind::MetadataRefresh);
        assert_eq!(first.host, ExecHost::Renderer);
        assert!(first
            .fingerprint
            .starts_with("metadataRefresh:v1:force:false:params:"));
        assert_ne!(first.id, other.id);

        // Cap 1: the distinct selection waits while the first batch runs.
        match center.try_start(&first.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
        match center.try_start(&other.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected the second batch Waiting at cap 1, got {other:?}"),
        }
    }

    /// Library import and export are distinct jobs (`params.op`), both
    /// renderer-executed; a re-triggered op dedupes.
    #[tokio::test]
    async fn library_io_jobs_dedupe_per_op() {
        let center = JobCenter::new();
        let vault = vault("library-io");
        let export = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::LibraryIo,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "op": "export" })),
            )
            .await;
        let export_again = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::LibraryIo,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "op": "export" })),
            )
            .await;
        let import = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::LibraryIo,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                Some(serde_json::json!({ "op": "import" })),
            )
            .await;

        assert_eq!(export.id, export_again.id);
        assert_ne!(export.id, import.id);
        assert_eq!(export.kind, JobKind::LibraryIo);
        assert_eq!(export.host, ExecHost::Renderer);
        assert!(export
            .fingerprint
            .starts_with("libraryIo:v1:force:false:params:"));

        let citing = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::CitingScan,
                vault.clone(),
                "",
                JobLane::Normal,
                false,
                None,
            )
            .await;
        assert_eq!(citing.kind, JobKind::CitingScan);
        assert_eq!(citing.host, ExecHost::Renderer);
        assert_eq!(citing.fingerprint, "citingScan:v1:force:false");
        let citing_again = center
            .enqueue_window_job(
                renderer("a"),
                JobKind::CitingScan,
                vault,
                "",
                JobLane::Normal,
                false,
                None,
            )
            .await;
        assert_eq!(citing.id, citing_again.id);
    }

    /// A panicked runner task surfaces as a join error, exactly how the
    /// `run_started` supervisor detects it; the crash path must settle the job
    /// `Failed`, free the per-kind slot and the dedupe key, and drop the
    /// cancel-token entry.
    #[tokio::test]
    async fn crashed_runner_settles_failed_and_frees_slot_and_key() {
        let center = JobCenter::new();
        let job = center
            .enqueue_parse_refs(vault("panic-settle"), "papers/a", JobLane::Normal, false)
            .await;
        match center.try_start(&job.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
        assert_eq!(center.running_count_for_test(JobKind::ParseRefs).await, 1);
        assert_eq!(center.cancel_token_count_for_test().await, 1);

        let join = tauri::async_runtime::spawn(async { panic!("runner boom") }).await;
        let err = match join {
            Err(err) => err,
            Ok(()) => panic!("expected the spawned panic to surface as a join error"),
        };
        let snapshot = center
            .settle_crashed_runner(&job.id, &err)
            .await
            .expect("crash settle returned the terminal snapshot");

        assert_eq!(snapshot.state, JobState::Failed);
        assert!(snapshot
            .error
            .as_deref()
            .is_some_and(|error| error.contains("job runner crashed")));
        assert_eq!(center.running_count_for_test(JobKind::ParseRefs).await, 0);
        assert_eq!(center.cancel_token_count_for_test().await, 0);

        // Dedupe key released: re-enqueue creates a fresh job (not the ghost
        // snapshot of the crashed one) and the freed slot lets it start.
        let next = center
            .enqueue_parse_refs(vault("panic-settle"), "papers/a", JobLane::Normal, false)
            .await;
        assert_ne!(next.id, job.id);
        assert_eq!(next.state, JobState::Queued);
        match center.try_start(&next.id).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected the successor to start, got {other:?}"),
        }
    }

    /// Cancel of a running job must signal the runner through the job's own
    /// token — including the task-id polling surface the deep business code
    /// uses — and leave no cancel state behind once the runner exits.
    #[tokio::test]
    async fn cancel_running_job_signals_token_and_cleans_up_on_exit() {
        let center = JobCenter::new();
        let task_id = "cancel-registry-task";
        let job = center
            .enqueue_parse_body(
                vault("cancel-token"),
                "papers/a",
                JobLane::Normal,
                false,
                Some(task_id.to_string()),
            )
            .await;
        let started = match center.try_start(&job.id).await {
            StartOutcome::Started(started) => started,
            other => panic!("expected Started, got {other:?}"),
        };
        let token = started.cancel_token.clone();
        let registration = task_cancel_token(task_id).unwrap();
        assert!(!token.is_cancelled());
        assert!(!is_task_cancelled(task_id));

        let pending = center.request_cancel(&job.id).await.unwrap();
        assert_eq!(pending.phase.as_deref(), Some("cancelling"));
        assert_eq!(pending.state, JobState::Running);
        assert_eq!(center.cancel_token_count_for_test().await, 1);
        assert!(center
            .job_report(&job.id, Some(10.), None, None, None)
            .await
            .is_none());
        assert!(center
            .finish(&job.id, JobState::Cancelled, None, Some("cancelled"), None)
            .await
            .is_some());
        assert!(token.is_cancelled());
        assert!(is_task_cancelled(task_id));
        assert_eq!(center.cancel_token_count_for_test().await, 0);

        // The command can outlive the renderer that started it.
        drop(started);
        assert!(is_task_cancelled(task_id));
        drop(registration);
        assert!(!is_task_cancelled(task_id));
    }

    /// A job reusing the task id (and even the same dedupe key) of a
    /// cancelled/crashed predecessor must start with a fresh, uncancelled
    /// token and a clean polling surface.
    #[tokio::test]
    async fn reused_task_id_is_not_poisoned_by_cancelled_or_crashed_job() {
        let center = JobCenter::new();
        let vault = vault("reuse-id");
        let task_id = "shared-task-id";

        // First run: cancelled mid-flight, then the runner exits.
        let first = center
            .enqueue_parse_body(
                vault.clone(),
                "papers/a",
                JobLane::Normal,
                false,
                Some(task_id.to_string()),
            )
            .await;
        let started_first = match center.try_start(&first.id).await {
            StartOutcome::Started(started) => started,
            other => panic!("expected Started, got {other:?}"),
        };
        assert!(center.cancel(&first.id).await);
        assert!(is_task_cancelled(task_id));

        // Second run reuses the task id and the dedupe key of the cancelled
        // job: it must get a new id and a fresh, uncancelled token.
        let second = center
            .enqueue_parse_body(
                vault.clone(),
                "papers/a",
                JobLane::Normal,
                false,
                Some(task_id.to_string()),
            )
            .await;
        assert_ne!(second.id, first.id);
        let started_second = match center.try_start(&second.id).await {
            StartOutcome::Started(started) => started,
            other => panic!("expected Started, got {other:?}"),
        };
        assert!(!started_second.cancel_token.is_cancelled());
        drop(started_first);
        assert!(task_cancel_token(task_id).is_some());
        assert!(!is_task_cancelled(task_id));

        // A crash of the second runner also leaves no cancel state behind.
        let join = tauri::async_runtime::spawn(async { panic!("runner boom") }).await;
        let err = join.expect_err("spawned panic surfaces as a join error");
        let snapshot = center
            .settle_crashed_runner(&second.id, &err)
            .await
            .expect("crash settle returned the terminal snapshot");
        assert_eq!(snapshot.state, JobState::Failed);
        drop(started_second);
        assert!(!is_task_cancelled(task_id));
        assert_eq!(center.cancel_token_count_for_test().await, 0);
    }

    #[tokio::test]
    async fn has_active_job_of_kind_matches_queued_or_running_only() {
        let center = JobCenter::new();
        let vault = vault("active-job");
        let path = "papers/test-paper";

        assert!(
            !center
                .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
                .await
        );

        let snap = center
            .enqueue_recognize_metadata(vault.clone(), path, JobLane::Normal, false)
            .await;
        assert!(
            center
                .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
                .await
        );
        assert!(
            !center
                .has_active_job_of_kind(&vault, path, JobKind::LayoutAnalyze)
                .await
        );
        assert!(
            !center
                .has_active_job_of_kind(&vault, "papers/other", JobKind::RecognizeMetadata)
                .await
        );

        center.cancel(&snap.id).await;
        assert!(
            !center
                .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
                .await
        );
    }

    #[tokio::test]
    async fn layout_pipeline_queues_translate_behind_analysis() {
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                vault("pipeline"),
                "papers/a",
                JobLane::Normal,
                false,
                true,
            )
            .await;
        let translate = translate.expect("dependent translate job");
        assert_eq!(layout.kind, JobKind::LayoutAnalyze);
        assert_eq!(translate.kind, JobKind::LayoutTranslate);
        assert_eq!(translate.depends_on, vec![layout.id.clone()]);
        assert_eq!(translate.dep_policy, DepPolicy::AllSucceeded);
        // Both execute in the renderer; the dependent job only starts once the
        // layout sidecar exists.
        assert_eq!(layout.host, ExecHost::Renderer);
        assert_eq!(translate.host, ExecHost::Renderer);
        assert_eq!(
            center.state_for_test(&translate.id).await,
            Some(JobState::Queued)
        );
        match center.try_start(&translate.id).await {
            StartOutcome::Waiting => {}
            other => panic!("expected Waiting, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn layout_pipeline_without_auto_translate_enqueues_only_analysis() {
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                vault("pipeline-off"),
                "papers/a",
                JobLane::Normal,
                false,
                false,
            )
            .await;
        assert!(translate.is_none());
        assert_eq!(
            center.list(None, None).await.len(),
            1,
            "only the layout job is registered"
        );
        assert_eq!(layout.kind, JobKind::LayoutAnalyze);
    }

    #[tokio::test]
    async fn finishing_analysis_starts_dependent_translate() {
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                vault("pipeline-wake"),
                "papers/a",
                JobLane::Normal,
                false,
                true,
            )
            .await;
        let translate = translate.expect("dependent translate job");
        center.mark_succeeded_for_test(&layout.id).await;
        let woken = center.wake_dependents(&layout.id).await;
        assert_eq!(woken.len(), 1);
        match &woken[0] {
            StartOutcome::Started(started) => {
                assert_eq!(started.snapshot.id, translate.id);
                assert_eq!(started.snapshot.kind, JobKind::LayoutTranslate);
            }
            other => panic!("expected Started, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn cancelled_analysis_skips_dependent_translate() {
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                vault("pipeline-cancel"),
                "papers/a",
                JobLane::Normal,
                false,
                true,
            )
            .await;
        let translate = translate.expect("dependent translate job");
        assert!(center.cancel(&layout.id).await);
        match center.try_start(&translate.id).await {
            StartOutcome::Skipped(snapshot) => {
                assert_eq!(snapshot.state, JobState::Skipped);
                assert_eq!(snapshot.phase.as_deref(), Some("dependency failed"));
            }
            other => panic!("expected Skipped, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn layout_translate_focus_reuses_job_and_waits_without_preemption() {
        let center = JobCenter::new();
        let v = vault("translate-focus");
        let a = center
            .enqueue_core(
                JobKind::LayoutTranslate,
                v.clone(),
                "papers/a",
                JobLane::Normal,
                false,
                None,
                None,
            )
            .await;
        let started = match center.try_start(&a.id).await {
            StartOutcome::Started(job) => job,
            other => panic!("{other:?}"),
        };
        let b = center
            .enqueue_core(
                JobKind::LayoutTranslate,
                v.clone(),
                "papers/b",
                JobLane::Focus,
                false,
                None,
                None,
            )
            .await;
        let c = center
            .enqueue_core(
                JobKind::LayoutTranslate,
                v.clone(),
                "papers/c",
                JobLane::Normal,
                false,
                None,
                None,
            )
            .await;
        let again = center
            .enqueue_core(
                JobKind::LayoutTranslate,
                v,
                "papers/c",
                JobLane::Focus,
                true,
                None,
                None,
            )
            .await;
        assert_eq!(again.id, c.id);
        center.focus_layout_translate(&c.id).await;
        assert!(!started.cancel_token.is_cancelled());
        assert!(matches!(
            center.try_start(&c.id).await,
            StartOutcome::Waiting
        ));
        assert_eq!(center.state_for_test(&a.id).await, Some(JobState::Running));
        center
            .job_report(&a.id, Some(100.0), None, None, Some(JobState::Succeeded))
            .await
            .unwrap();
        assert!(matches!(
            center.try_start(&b.id).await,
            StartOutcome::Waiting
        ));
        assert!(matches!(
            center.try_start(&c.id).await,
            StartOutcome::Started(..)
        ));
    }

    #[tokio::test]
    async fn layout_translate_focus_promotes_queued_layout_prerequisites() {
        let center = JobCenter::new();
        let (layout, translate) = center
            .enqueue_layout_analysis_with_translate(
                vault("translate-deps-focus"),
                "papers/a",
                JobLane::Normal,
                false,
                true,
            )
            .await;
        let translate = translate.unwrap();
        let promoted = center.focus_layout_translate(&translate.id).await;
        assert_eq!(promoted.len(), 2);
        assert_eq!(
            center.snapshot(&layout.id).await.unwrap().lane,
            JobLane::Focus
        );
        assert_eq!(
            center.snapshot(&translate.id).await.unwrap().lane,
            JobLane::Focus
        );
        assert!(matches!(
            center.try_start(&translate.id).await,
            StartOutcome::Waiting
        ));
    }

    #[tokio::test]
    async fn renderer_claim_executes_in_one_window_and_keeps_terminal_snapshot() {
        let center = JobCenter::new();
        let job = center
            .enqueue_core(
                JobKind::LayoutTranslate,
                vault("translate-owner"),
                "papers/a",
                JobLane::Normal,
                false,
                None,
                None,
            )
            .await;
        assert!(!center.claim_renderer(&job.id, renderer("a")).await);
        assert!(matches!(
            center.try_start(&job.id).await,
            StartOutcome::Started(..)
        ));
        assert!(center.claim_renderer(&job.id, renderer("a")).await);
        assert!(!center.claim_renderer(&job.id, renderer("b")).await);
        assert!(center.claim_renderer(&job.id, renderer("a")).await);
        let report = |instance: &str, state| commands::JobReportArgs {
            instance: instance.into(),
            job_id: job.id.clone(),
            progress: Some(100.),
            phase: None,
            error: None,
            state: Some(state),
            params: Some(
                serde_json::json!({"layoutTranslate": {"items": [{"id": "block", "translated": "result"}]}}),
            ),
        };
        assert!(center
            .report_renderer("a", report("stale", JobState::Succeeded))
            .await
            .is_none());
        assert!(center
            .report_renderer("b", report("webview", JobState::Failed))
            .await
            .is_none());
        assert!(center
            .report_renderer("a", report("webview", JobState::Queued))
            .await
            .is_none());
        assert!(center.snapshot(&job.id).await.unwrap().params.is_none());
        let result = center
            .report_renderer("a", report("webview", JobState::Succeeded))
            .await
            .unwrap();
        assert!(center
            .report_renderer("a", report("webview", JobState::Failed))
            .await
            .is_none());
        assert_eq!(
            result.params.unwrap()["layoutTranslate"]["items"][0]["translated"],
            "result"
        );
        assert!(!center.claim_renderer(&job.id, renderer("a")).await);
    }

    #[tokio::test]
    async fn renderer_claim_rejects_host_executed_jobs() {
        let center = JobCenter::new();
        let job = center
            .enqueue_core(
                JobKind::ParseRefs,
                vault("parse-refs-owner"),
                "papers/a",
                JobLane::Normal,
                false,
                None,
                None,
            )
            .await;
        assert!(matches!(
            center.try_start(&job.id).await,
            StartOutcome::Started(..)
        ));
        // Rust runs this kind itself; a renderer must never claim it.
        assert!(!center.claim_renderer(&job.id, renderer("a")).await);
    }

    #[tokio::test]
    async fn layout_translate_cap_default_is_one_paper() {
        let center = JobCenter::new();
        let first = center
            .enqueue_for_test(
                JobKind::LayoutTranslate,
                vault("translate-cap-default"),
                "papers/a",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        let second = center
            .enqueue_for_test(
                JobKind::LayoutTranslate,
                vault("translate-cap-default"),
                "papers/b",
                Vec::new(),
                DepPolicy::AllSucceeded,
            )
            .await;
        match center.try_start(&first.0).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
        match center.try_start(&second.0).await {
            StartOutcome::Waiting => {}
            other => panic!("expected Waiting under cap 1, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn layout_translate_cap_limits_concurrent_papers() {
        let center = JobCenter::new();
        center.apply_layout_translate_concurrency(2).await;
        let mut ids = Vec::new();
        for name in ["a", "b", "c"] {
            ids.push(
                center
                    .enqueue_for_test(
                        JobKind::LayoutTranslate,
                        vault("translate-cap-two"),
                        &format!("papers/{name}"),
                        Vec::new(),
                        DepPolicy::AllSucceeded,
                    )
                    .await,
            );
        }
        for id in &ids[..2] {
            match center.try_start(&id.0).await {
                StartOutcome::Started(..) => {}
                other => panic!("expected Started, got {other:?}"),
            }
        }
        match center.try_start(&ids[2].0).await {
            StartOutcome::Waiting => {}
            other => panic!("expected Waiting under cap 2, got {other:?}"),
        }
    }
}
