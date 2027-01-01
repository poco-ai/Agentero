//! Core [`JobCenter`] scheduler: enqueueing, deduplication, dependency
//! wakeups, concurrency-capped draining, and cancellation orchestration.

use super::queue::{
    cancel_locked, deps_readiness, kind_concurrency, kind_effective_running, mark_running_locked,
    settle_locked, DepsReadiness, JobCenterInner,
};
use super::runner::{emit_job_changed, renderer_offer_runner};
use super::types::{
    is_terminal_state, layout_analyze_concurrency, DepPolicy, ExecHost, Job, JobId, JobKey,
    JobKind, JobLane, JobRunner, JobSnapshot, JobState, RendererId, RunOutcome, StartOutcome,
    StartedJob,
};
use crate::core::fs::canonicalize_best_effort;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

/// Offload `canonicalize_best_effort` (which calls synchronous `fs::canonicalize`)
/// onto Tokio's blocking pool so async worker threads never stall on disk I/O.
pub(crate) async fn canonicalize_async(path: &Path) -> PathBuf {
    let raw = path.to_path_buf();
    let for_blocking = raw.clone();
    tokio::task::spawn_blocking(move || canonicalize_best_effort(&for_blocking))
        .await
        .unwrap_or(raw)
}

/// Sender half of [`JobCenter::progress_reporter`]: safe to invoke from
/// synchronous callbacks (including concurrent worker threads). Enforces
/// monotonic progress (`0..=100`) and coalesces rapid bursts via a `watch` slot.
#[derive(Clone)]
pub struct ProgressSender {
    tx: Arc<tokio::sync::watch::Sender<Option<(f32, String)>>>,
}

impl ProgressSender {
    pub fn report(&self, progress: f32, phase: impl Into<String>) {
        let clamped = progress.clamp(0.0, 100.0);
        let phase = phase.into();
        self.tx.send_if_modified(|slot| match slot {
            Some((prev_p, prev_phase)) => {
                let next_p = prev_p.max(clamped);
                if (next_p - *prev_p).abs() < f32::EPSILON && *prev_phase == phase {
                    false
                } else {
                    *prev_p = next_p;
                    *prev_phase = phase;
                    true
                }
            }
            None => {
                *slot = Some((clamped, phase));
                true
            }
        });
    }
}

/// Handle for the single ordered progress forwarder task. Call [`finish`] after
/// the work callback has been dropped to flush the final tick before returning
/// a terminal [`RunOutcome`]; dropping without `finish` aborts the task so late
/// ticks can never race termination.
pub struct ProgressHandle {
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl ProgressHandle {
    pub async fn finish(mut self) {
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for ProgressHandle {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[derive(Clone, Debug)]
pub struct JobCenter {
    pub(super) inner: Arc<Mutex<JobCenterInner>>,
}

use crate::core::error::{AppError, CommandError};

/// Only the target and scheduling lane are mandatory. Inputs stay private.
struct JobRequest {
    kind: JobKind,
    vault: PathBuf,
    path: Option<String>,
    lane: JobLane,
    force: bool,
    task_id: Option<String>,
    params: Option<serde_json::Value>,
    depends_on: Vec<JobId>,
    owner: Option<RendererId>,
}

impl JobRequest {
    fn new(kind: JobKind, vault: impl Into<PathBuf>, lane: JobLane) -> Self {
        Self {
            kind,
            vault: vault.into(),
            path: None,
            lane,
            force: false,
            task_id: None,
            params: None,
            depends_on: Vec::new(),
            owner: None,
        }
    }

    async fn prepare(self) -> Job {
        let Self {
            kind,
            vault,
            path,
            lane,
            force,
            task_id,
            params,
            depends_on,
            ..
        } = self;
        let vault_id = vault.to_string_lossy().into_owned();
        let vault_path = if vault_id.is_empty() {
            vault
        } else {
            canonicalize_async(&vault).await
        };
        let paper_path = path.filter(|s| !s.is_empty());
        let fingerprint = kind.fingerprint(force, params.as_ref());
        let summary = super::types::input_summary(kind, params.as_ref());
        Job {
            id: JobId(uuid::Uuid::new_v4().to_string()),
            seq: 0,
            kind,
            lane,
            vault_path,
            vault_id,
            paper_path,
            fingerprint,
            depends_on,
            dep_policy: DepPolicy::AllSucceeded,
            attempts: 0,
            renderer_claimed: false,
            state: JobState::Queued,
            progress: Some(0.0),
            phase: Some("queued".into()),
            error: None,
            force,
            host: kind.exec_host(),
            input: params,
            params: summary,
            result: None,
            task_id,
        }
    }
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
    pub fn with_layout_backend(backend: &str, remote_concurrency: usize) -> Self {
        let center = Self::new();
        if let Ok(mut inner) = center.inner.try_lock() {
            inner.concurrency_overrides.insert(
                JobKind::LayoutAnalyze,
                layout_analyze_concurrency(backend, remote_concurrency),
            );
        }
        center
    }

    /// Seed the `Import` concurrency cap (chainable after
    /// [`JobCenter::with_layout_backend`]).
    pub fn with_import_concurrency(self, cap: usize) -> Self {
        if let Ok(mut inner) = self.inner.try_lock() {
            inner
                .concurrency_overrides
                .insert(JobKind::Import, cap.max(1));
        }
        self
    }

    /// Seed the `LayoutTranslate` background-translation cap (chainable).
    pub fn with_layout_translate_concurrency(self, cap: usize) -> Self {
        if let Ok(mut inner) = self.inner.try_lock() {
            inner
                .concurrency_overrides
                .insert(JobKind::LayoutTranslate, cap.max(1));
        }
        self
    }

    pub async fn set_layout_analyze_cap(&self, cap: usize) {
        self.inner
            .lock()
            .await
            .concurrency_overrides
            .insert(JobKind::LayoutAnalyze, cap.max(1));
    }

    pub async fn apply_import_concurrency(&self, cap: usize) {
        self.inner
            .lock()
            .await
            .concurrency_overrides
            .insert(JobKind::Import, cap.max(1));
    }

    /// Update the `LayoutTranslate` cap after the setting changes. Callers
    /// follow with `drain_and_spawn` so a raised cap starts queued papers.
    pub async fn apply_layout_translate_concurrency(&self, cap: usize) {
        self.inner
            .lock()
            .await
            .concurrency_overrides
            .insert(JobKind::LayoutTranslate, cap.max(1));
    }

    pub async fn apply_layout_backend(&self, backend: &str, remote_concurrency: usize) {
        self.set_layout_analyze_cap(layout_analyze_concurrency(backend, remote_concurrency))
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
    pub fn set_layout_backend_source(
        &self,
        source: impl Fn() -> (String, usize) + Send + Sync + 'static,
    ) {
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
        let Some(probe) = self.inner.lock().await.backfill_probes.get(&kind).cloned() else {
            return false;
        };
        let vault = vault.to_path_buf();
        let path = path.to_string();
        tokio::task::spawn_blocking(move || probe(&vault, &path))
            .await
            .unwrap_or(false)
    }

    /// Re-read the registered layout-backend source (settings) and re-apply
    /// the `LayoutAnalyze` concurrency cap. No-op when no source is
    /// registered (headless / tests).
    pub async fn refresh_layout_backend(&self) {
        let source = self.inner.lock().await.layout_backend_source.clone();
        if let Some(source) = source {
            let (backend, remote_concurrency) = source();
            self.apply_layout_backend(&backend, remote_concurrency)
                .await;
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

    /// Enqueue a writing bibliography citation audit (`citation-audit.json`).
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
        self.enqueue_request(JobRequest {
            path: Some(path.into()),
            force,
            params,
            depends_on: vec![dependency],
            ..JobRequest::new(JobKind::LayoutTranslate, vault, lane)
        })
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

    /// Enqueue a vault-scoped renderer job with no fixed owner window so any
    /// ready workspace holding `vault` can claim and execute it.
    pub async fn enqueue_vault_job(
        &self,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        lane: JobLane,
        force: bool,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_request(JobRequest {
            force,
            params,
            ..JobRequest::new(kind, vault, lane)
        })
        .await
    }

    /// Interactive jobs retain the originating window's dialogs and local callbacks.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn enqueue_window_job(
        &self,
        owner: RendererId,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        path: Option<String>,
        lane: JobLane,
        force: bool,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        self.enqueue_request(JobRequest {
            path,
            force,
            params,
            owner: Some(owner),
            ..JobRequest::new(kind, vault, lane)
        })
        .await
    }

    /// Enqueue the global layout-model download. The model lives in the XDG
    /// cache (no vault / paper target), so every trigger shares the empty
    /// scope and concurrent re-triggers dedupe into one active job.
    pub async fn enqueue_model_download(&self, lane: JobLane, force: bool) -> JobSnapshot {
        self.enqueue_request(JobRequest {
            force,
            ..JobRequest::new(JobKind::ModelDownload, "", lane)
        })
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

    /// Enqueue a `PaperRead` job for one paper (capped at 2 concurrent reads).
    pub async fn enqueue_paper_read(
        &self,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        layout: Option<JobId>,
    ) -> JobSnapshot {
        self.enqueue_request(JobRequest {
            path: Some(path.into()),
            force,
            depends_on: layout.into_iter().collect(),
            ..JobRequest::new(JobKind::PaperRead, vault, lane)
        })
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
    pub(crate) async fn enqueue_core(
        &self,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        path: impl Into<String>,
        lane: JobLane,
        force: bool,
        task_id: Option<String>,
        params: Option<serde_json::Value>,
    ) -> JobSnapshot {
        let path = path.into();
        self.enqueue_request(JobRequest {
            path: Some(path),
            force,
            task_id,
            params,
            ..JobRequest::new(kind, vault, lane)
        })
        .await
    }

    async fn enqueue_request(&self, mut request: JobRequest) -> JobSnapshot {
        assert!(!JobKind::COMMAND.contains(&request.kind));
        let owner = request.owner.take();
        let job = request.prepare().await;
        let mut inner = self.inner.lock().await;
        if inner.closing {
            return JobSnapshot::skipped(
                job.kind,
                job.vault_id,
                job.paper_path,
                job.lane,
                "shutting down",
            );
        }
        if job.kind == JobKind::LayoutTranslate {
            if let Some(existing) = inner.jobs.values().find(|other| {
                other.kind == job.kind
                    && other.vault_path == job.vault_path
                    && other.paper_path == job.paper_path
                    && !is_terminal_state(other.state)
            }) {
                return existing.snapshot();
            }
        }
        let key = job.key();
        if let Some(existing) = inner
            .active_keys
            .get(&key)
            .and_then(|id| inner.jobs.get(id))
        {
            return existing.snapshot();
        }
        if let Some(owner) = owner {
            inner.renderer_owners.insert(job.id.clone(), owner);
        }
        Self::insert_locked(&mut inner, key, job)
    }

    fn insert_locked(inner: &mut JobCenterInner, key: JobKey, mut job: Job) -> JobSnapshot {
        job.seq = inner.bump_seq();
        let snapshot = job.snapshot();
        inner.active_keys.insert(key, job.id.clone());
        inner.lanes.push(job.lane, job.id.clone());
        inner.jobs.insert(job.id.clone(), job);
        snapshot
    }

    /// Reserve and start in a single critical section. A second IPC caller
    /// cannot join a typed result channel, so it receives an explicit busy error.
    pub(crate) async fn run_command<T, F, Fut>(
        app: tauri::AppHandle,
        kind: JobKind,
        vault: impl Into<PathBuf>,
        work: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(JobCenter, tauri::AppHandle, StartedJob) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = Result<(T, RunOutcome), CommandError>> + Send + 'static,
    {
        assert!(JobKind::COMMAND.contains(&kind));
        let center = app.state::<JobCenter>().handle();
        let holders = app.state::<crate::core::vault_session::VaultHolders>();
        let epoch = holders.epoch();
        let job = JobRequest::new(kind, vault, JobLane::Normal)
            .prepare()
            .await;
        let started = {
            let key = job.vault_path.to_string_lossy();
            let _transition = if key.is_empty() {
                None
            } else {
                let guard = holders.lock_transition().await;
                if holders
                    .generation(&key)
                    .is_none_or(|generation| generation > epoch)
                {
                    return Err(AppError::message("vault closed").into());
                }
                Some(guard)
            };
            let mut inner = center.inner.lock().await;
            if inner.closing {
                return Err(AppError::message("shutting down").into());
            }
            if kind_effective_running(&inner, kind) >= kind_concurrency(&inner, kind) {
                return Err(
                    AppError::message(format!("{} already running", kind.spec().label)).into(),
                );
            }
            let id = job.id.clone();
            Self::insert_locked(&mut inner, job.key(), job);
            mark_running_locked(&mut inner, &id).expect("reserved command")
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        tauri::async_runtime::spawn(async move {
            center
                .supervise(&app, started, move |center, app, started| {
                    center.run_job(app, started, move |center, app, started| async move {
                        let (result, outcome) = match work(center, app, started).await {
                            Ok((value, outcome)) => (Ok(value), outcome),
                            Err(error) => {
                                let outcome = RunOutcome::Failed(Some(error.message.clone()));
                                (Err(error), outcome)
                            }
                        };
                        let _ = tx.send(result);
                        outcome
                    })
                })
                .await;
        })
        .await
        .map_err(|e| AppError::message(e.to_string()))?;
        rx.await.map_err(|_| {
            CommandError::from(AppError::message("command cancelled or interrupted"))
        })?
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
            if !inner
                .jobs
                .get(&id)
                .is_some_and(|job| job.state == JobState::Queued)
            {
                continue;
            }
            let seq = inner.bump_seq();
            let job = inner.jobs.get_mut(&id).expect("queued job exists");
            pending.extend(job.depends_on.clone());
            job.lane = JobLane::Focus;
            job.seq = seq;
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
    pub(super) async fn claim_renderer(
        &self,
        job_id: &str,
        window: RendererId,
        holders: &crate::core::vault_session::VaultHolders,
    ) -> Option<super::commands::JobRendererClaim> {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        let job = inner.jobs.get(&id)?;
        if inner.closing
            || job.host != ExecHost::Renderer
            || job.state != JobState::Running
            || window.instance.trim().is_empty()
        {
            return None;
        }
        let key = job.vault_path.to_string_lossy();
        if !key.is_empty() && !holders.holds(&key, &window.label) {
            return None;
        }
        if let Some(owner) = inner.renderer_owners.get(&id) {
            if owner != &window {
                return None;
            }
        } else {
            if !crate::core::vault_session::is_workspace_label(&window.label) {
                return None;
            }
            inner.renderer_owners.insert(id.clone(), window);
        }
        if let Some(waiter) = inner.terminal_waiters.get(&id) {
            waiter.notify_one();
        }
        let job = inner.jobs.get_mut(&id)?;
        job.renderer_claimed = true;
        Some(super::commands::JobRendererClaim {
            params: job.input.clone(),
        })
    }

    /// Leaving a vault invalidates offers and executions owned by this
    /// renderer. Shared Host jobs and other windows keep running.
    pub(crate) async fn cancel_owned_for_window(
        &self,
        label: &str,
        vault: &Path,
    ) -> Vec<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let ids: Vec<_> = inner
            .renderer_owners
            .iter()
            .filter(|(id, owner)| {
                owner.label == label
                    && inner
                        .jobs
                        .get(*id)
                        .is_some_and(|job| job.vault_path == vault)
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.iter()
            .filter_map(|id| cancel_locked(&mut inner, id))
            .collect()
    }

    /// Cancel any jobs still owned by an earlier WebView instance of the same
    /// window label (e.g. after an abrupt reload where `pagehide` did not
    /// deliver `job_renderer_release`), preventing 15-minute zombie locks.
    pub async fn reap_stale_renderer_instances(
        &self,
        app: &tauri::AppHandle,
        label: &str,
        active_instance: &str,
    ) {
        let snapshots: Vec<_> = {
            let mut inner = self.inner.lock().await;
            let ids: Vec<_> = inner
                .renderer_owners
                .iter()
                .filter(|(_, owner)| owner.label == label && owner.instance != active_instance)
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
        let vault = canonicalize_async(vault).await;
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
            let seq = inner.bump_seq();
            if let Some(job) = inner.jobs.get_mut(&id) {
                job.lane = JobLane::Focus;
                job.seq = seq;
                snapshots.push(job.snapshot());
            }
            inner.lanes.promote_to_focus(&id);
        }
        snapshots
    }

    /// A user request keeps the slot and dedupe key while the executor stops.
    /// Queued jobs and unclaimed offers have no worker to acknowledge a stop.
    pub(crate) async fn request_cancel(&self, job_id: &str) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_owned());
        let job = inner.jobs.get(&id)?;
        if job.state != JobState::Running
            || (job.host == ExecHost::Renderer && !job.renderer_claimed)
        {
            return cancel_locked(&mut inner, &id);
        }
        inner.cancel_tokens.get(&id)?.cancel();
        let seq = inner.bump_seq();
        let job = inner.jobs.get_mut(&id)?;
        job.phase = Some("cancelling".into());
        job.seq = seq;
        Some(job.snapshot())
    }

    /// Invalidate work immediately when its target or owning window goes away.
    /// Returns the terminal cancelled snapshot directly under the same lock so
    /// callers do not need a racy follow-up `snapshot()` read.
    pub async fn cancel(&self, job_id: &str) -> Option<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        cancel_locked(&mut inner, &JobId(job_id.to_owned()))
    }

    /// Cancel every active (queued or running) job across all vaults, e.g. on
    /// app shutdown. Signals every running job's cancellation token so child
    /// processes and long-running requests terminate promptly.
    pub async fn cancel_all(&self) -> Vec<JobSnapshot> {
        let mut inner = self.inner.lock().await;
        let ids: Vec<JobId> = inner
            .jobs
            .iter()
            .filter(|(_, job)| !is_terminal_state(job.state))
            .map(|(id, _)| id.clone())
            .collect();
        ids.iter()
            .filter_map(|id| cancel_locked(&mut inner, id))
            .collect()
    }

    pub async fn close_admission(&self) {
        self.inner.lock().await.closing = true;
    }

    /// Shutdown only. Ordinary cancellations leave admission open.
    pub async fn cancel_all_and_drain(&self, timeout: std::time::Duration) -> Vec<JobSnapshot> {
        self.close_admission().await;
        let cancelled = self.cancel_all().await;
        let notify = self.inner.lock().await.live_runners_notify.clone();
        let drain = async {
            loop {
                let changed = notify.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if !self.inner.lock().await.has_host_work() {
                    return;
                }
                changed.await;
            }
        };
        if tokio::time::timeout(timeout, drain).await.is_err() {
            log::warn!(target: "agentero::jobs", "shutdown drain timed out: {:?}", self.inner.lock().await.live_host_slots);
        }
        cancelled
    }

    pub(super) async fn cancel_matching(
        &self,
        vault: &Path,
        matches: impl Fn(&Job) -> bool,
    ) -> Vec<JobSnapshot> {
        let vault = canonicalize_async(vault).await;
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
        let rel = rel.replace('\\', "/");
        let rel = rel.trim_end_matches('/');
        let prefix = format!("{rel}/");
        self.cancel_matching(vault, |job| {
            job.paper_path.as_deref().is_some_and(|p| {
                let path = p.replace('\\', "/");
                !rel.is_empty() && (path == rel || path.starts_with(&prefix))
            })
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
        let vault = canonicalize_async(vault).await;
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

    pub(crate) async fn review_result(&self, id: &str) -> Option<serde_json::Value> {
        let inner = self.inner.lock().await;
        let job = inner.jobs.get(&JobId(id.to_owned()))?;
        job.result.clone()
    }

    pub async fn list(&self, vault: Option<&Path>, path: Option<&str>) -> Vec<JobSnapshot> {
        self.list_filtered(vault, path, false).await
    }

    pub(crate) async fn list_filtered(
        &self,
        vault: Option<&Path>,
        path: Option<&str>,
        active_only: bool,
    ) -> Vec<JobSnapshot> {
        let vault = match vault {
            Some(v) => Some(canonicalize_async(v).await),
            None => None,
        };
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
        Self::start_locked(&mut inner, Some(&JobId(job_id.to_owned())))
    }

    /// Direct starts respect the same per-kind lane order as a full drain.
    fn start_locked(inner: &mut JobCenterInner, requested: Option<&JobId>) -> StartOutcome {
        if inner.closing {
            return StartOutcome::Waiting;
        }
        let target = if let Some(id) = requested {
            let Some(job) = inner
                .jobs
                .get(id)
                .filter(|job| job.state == JobState::Queued)
            else {
                return StartOutcome::Waiting;
            };
            Some((job.kind, deps_readiness(inner, job)))
        } else {
            None
        };
        let picked = [&inner.lanes.focus, &inner.lanes.normal, &inner.lanes.idle]
            .into_iter()
            .flatten()
            .find_map(|id| {
                let job = inner.jobs.get(id)?;
                if job.state != JobState::Queued {
                    return None;
                }
                let readiness = deps_readiness(inner, job);
                match readiness {
                    DepsReadiness::Pending => None,
                    DepsReadiness::Unreachable if requested.is_some_and(|target| target != id) => {
                        None
                    }
                    DepsReadiness::Ready
                        if target.is_some_and(|t| t != (job.kind, DepsReadiness::Ready)) =>
                    {
                        None
                    }
                    DepsReadiness::Ready
                        if kind_effective_running(inner, job.kind)
                            >= kind_concurrency(inner, job.kind) =>
                    {
                        None
                    }
                    _ => Some((id.clone(), readiness)),
                }
            });
        let Some((id, readiness)) = picked else {
            return StartOutcome::Waiting;
        };
        if requested.is_some_and(|target| target != &id) {
            return StartOutcome::Waiting;
        }
        if readiness == DepsReadiness::Unreachable {
            inner.jobs.get_mut(&id).expect("queued job").phase = Some("dependency failed".into());
            return StartOutcome::Skipped(
                settle_locked(inner, &id, JobState::Skipped).expect("queued job"),
            );
        }
        StartOutcome::Started(mark_running_locked(inner, &id).expect("queued job"))
    }

    /// Re-evaluate every `Queued` job whose `depends_on` includes `finished_id`,
    /// now that it has settled. Callers spawn the returned `Started` jobs and
    /// emit `job:changed` for `Skipped` ones; `Waiting` entries are left queued.
    pub(super) async fn wake_dependents(&self, finished_id: &str) -> Vec<StartOutcome> {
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
                RunOutcome::SucceededWithPhase(phase) => {
                    self.finish(
                        &job_id,
                        JobState::Succeeded,
                        Some(100.0),
                        Some(&phase),
                        None,
                    )
                    .await
                }
                RunOutcome::SucceededWithResult(result) => {
                    self.finish_with_result(
                        &job_id,
                        JobState::Succeeded,
                        Some(100.0),
                        Some("completed"),
                        None,
                        Some(result),
                    )
                    .await
                }
                RunOutcome::Failed(error) => {
                    self.finish(&job_id, JobState::Failed, None, Some("failed"), error)
                        .await
                }
                RunOutcome::FailedWithResult { error, result } => {
                    self.finish_with_result(
                        &job_id,
                        JobState::Failed,
                        None,
                        Some("failed"),
                        Some(error),
                        Some(result),
                    )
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
            drop(started.permit);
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
        self.supervise(app, started, move |center, app, job| {
            runner(center, app, job)
        })
        .await;
    }

    async fn supervise<F, Fut>(&self, app: &tauri::AppHandle, started: StartedJob, runner: F)
    where
        F: FnOnce(JobCenter, tauri::AppHandle, StartedJob) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let job_id = started.snapshot.id.clone();
        let mut started = started;
        let permit = started.permit.take();
        let tracks_host_slot = permit.is_some();
        let registration = started.registration.clone();
        let center = self.handle();
        let runner_app = app.clone();
        let join = tauri::async_runtime::spawn(async move {
            runner(center, runner_app, started).await;
        })
        .await;
        // A successor may already own this task id. Drop only our registration.
        drop(registration);
        drop(permit);
        if let Err(err) = join {
            if let Some(snapshot) = self.settle_crashed_runner(&job_id, &err).await {
                emit_job_changed(app, snapshot);
            }
            // The crashed runner never reached its own wake/drain tail.
            self.wake_and_spawn_dependents(app, &job_id).await;
        } else if tracks_host_slot {
            // If `cancel_locked` settled this job early while the host runner
            // was still exiting, freeing the physical slot now lets queued
            // same-kind work start immediately.
            self.drain_and_spawn(app).await;
        }
    }

    /// Crash half of the `run_started` supervisor: mark the job `Failed`
    /// (which releases its concurrency slot and dedupe key) so the queue for
    /// that kind keeps moving. Returns the terminal snapshot to emit, or
    /// `None` when the job already settled (e.g. cancelled mid-run), in which
    /// case `finish` keeps the earlier terminal state.
    pub(super) async fn settle_crashed_runner(
        &self,
        job_id: &str,
        err: &tauri::Error,
    ) -> Option<JobSnapshot> {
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
    pub(super) async fn wake_and_spawn_dependents(
        &self,
        app: &tauri::AppHandle,
        finished_id: &str,
    ) {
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
            let outcome = {
                let mut inner = self.inner.lock().await;
                Self::start_locked(&mut inner, None)
            };
            match outcome {
                StartOutcome::Started(started) => self.spawn_runner(app, started),
                StartOutcome::Skipped(snapshot) => emit_job_changed(app, snapshot),
                StartOutcome::Waiting => return,
            }
        }
    }

    /// Announce an enqueued job (`job:changed`), then start it if it is ready
    /// and holds head-of-line for its kind (or drain any higher-priority ready
    /// work waiting ahead of it). Always emits `Skipped` on unsatisfiable deps.
    pub async fn announce_and_start(
        &self,
        app: &tauri::AppHandle,
        snapshot: JobSnapshot,
    ) -> JobSnapshot {
        emit_job_changed(app, snapshot.clone());
        match self.try_start(&snapshot.id).await {
            StartOutcome::Started(started) => self.spawn_runner(app, started),
            StartOutcome::Skipped(skipped) => emit_job_changed(app, skipped),
            StartOutcome::Waiting => {
                self.drain_and_spawn(app).await;
            }
        }
        snapshot
    }

    /// Unified enqueue + announce + start path for IPC commands and global jobs.
    pub async fn submit_and_spawn<F, Fut>(&self, app: &tauri::AppHandle, enqueue: F) -> JobSnapshot
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = JobSnapshot>,
    {
        let snapshot = enqueue().await;
        self.announce_and_start(app, snapshot).await
    }

    /// Unified enqueue + announce + start path for vault-scoped background
    /// follow-ups: validates the captured generation under the session
    /// transition gate so late follow-ups can never slip in after vault release.
    pub async fn submit_if_held_and_spawn<F, Fut>(
        &self,
        app: &tauri::AppHandle,
        vault: &Path,
        epoch: u64,
        enqueue: F,
    ) -> Option<JobSnapshot>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = JobSnapshot>,
    {
        let holders = app.state::<crate::core::vault_session::VaultHolders>();
        let session = holders.session_at(vault, epoch).await?;
        let snapshot = {
            let _transition = session.enter().await?;
            enqueue().await
        };
        Some(self.announce_and_start(app, snapshot).await)
    }

    /// Spawn a single ordered, monotonic progress forwarder for synchronous
    /// runner callbacks (replaces unconstrained per-tick `spawn`s).
    pub fn progress_reporter(
        &self,
        app: tauri::AppHandle,
        job_id: String,
    ) -> (ProgressSender, ProgressHandle) {
        let (tx, mut rx) = tokio::sync::watch::channel::<Option<(f32, String)>>(None);
        let center = self.handle();
        let task = tauri::async_runtime::spawn(async move {
            let mut last_reported: Option<(f32, String)> = None;
            loop {
                let next = rx.borrow_and_update().clone();
                if let Some((progress, phase)) = next {
                    let unchanged = last_reported.as_ref().is_some_and(|(p, ph)| {
                        (*p - progress).abs() < f32::EPSILON && *ph == phase
                    });
                    if !unchanged {
                        center
                            .report_progress(&app, &job_id, progress, phase.clone())
                            .await;
                        last_reported = Some((progress, phase));
                    }
                }
                if rx.changed().await.is_err() {
                    let final_val = rx.borrow_and_update().clone();
                    if let Some((progress, phase)) = final_val {
                        let unchanged = last_reported.as_ref().is_some_and(|(p, ph)| {
                            (*p - progress).abs() < f32::EPSILON && *ph == phase
                        });
                        if !unchanged {
                            center.report_progress(&app, &job_id, progress, phase).await;
                        }
                    }
                    break;
                }
            }
        });
        (
            ProgressSender { tx: Arc::new(tx) },
            ProgressHandle { task: Some(task) },
        )
    }

    /// Merge keys into a running job's `params` (e.g. soft warnings before
    /// `Succeeded`). No-op when the job is missing or already terminal.
    pub async fn merge_running_job_params(&self, job_id: &str, patch: serde_json::Value) {
        let mut inner = self.inner.lock().await;
        let id = JobId(job_id.to_string());
        if !inner
            .jobs
            .get(&id)
            .is_some_and(|job| job.state == JobState::Running)
        {
            return;
        }
        let seq = inner.bump_seq();
        let Some(job) = inner.jobs.get_mut(&id) else {
            return;
        };
        job.seq = seq;
        Self::merge_params(job, patch);
    }

    pub(super) fn merge_params(job: &mut Job, patch: serde_json::Value) {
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

    pub(super) async fn finish(
        &self,
        job_id: &str,
        state: JobState,
        progress: Option<f32>,
        phase: Option<&str>,
        error: Option<String>,
    ) -> Option<JobSnapshot> {
        self.finish_with_result(job_id, state, progress, phase, error, None)
            .await
    }

    pub(super) async fn finish_with_result(
        &self,
        job_id: &str,
        state: JobState,
        progress: Option<f32>,
        phase: Option<&str>,
        error: Option<String>,
        result: Option<serde_json::Value>,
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
        if let Some(result) = result {
            job.result = Some(result);
        }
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
            None,
        )
    }

    pub(super) async fn report_renderer(
        &self,
        label: &str,
        args: super::commands::JobReportArgs,
    ) -> Option<JobSnapshot> {
        const MAX_RESULT_BYTES: usize = 64 * 1024;
        let mut inner = self.inner.lock().await;
        let id = JobId(args.job_id);
        let owner = inner.renderer_owners.get(&id)?;
        let job = inner.jobs.get(&id)?;
        if !job.renderer_claimed || owner.label != label || owner.instance != args.instance {
            return None;
        }
        // Only terminal reports may attach a compact structured workflow summary.
        // If a terminal summary exceeds the snapshot byte budget, drop it rather
        // than rejecting settlement and wedging the job in Running.
        let mut result = args.result;
        if let Some(value) = &result {
            if !args.state.is_some_and(is_terminal_state) || !value.is_object() {
                return None;
            }
            // A review is bounded by the Swarm post limit and kept out of broadcast snapshots.
            if job.kind != JobKind::PaperReview
                && serde_json::to_vec(value).map_or(true, |bytes| bytes.len() > MAX_RESULT_BYTES)
            {
                log::warn!(
                    target: "agentero::jobs",
                    "dropping oversized terminal result for job {} ({:?})",
                    id.0,
                    job.kind
                );
                result = None;
            }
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
        let mut patch = args.params;
        if let Some(meta) = patch
            .as_mut()
            .and_then(|p| p.get_mut("layoutTranslate"))
            .and_then(|v| v.as_object_mut())
        {
            meta.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "cacheKey"
                        | "revision"
                        | "completedCount"
                        | "totalCount"
                        | "targetLang"
                        | "fromCache"
                        | "cacheOnly"
                        | "layoutWarnings"
                        | "layoutPageCount"
                )
            });
        }
        Self::apply_report(
            &mut inner,
            &id,
            args.progress,
            args.phase,
            args.error,
            args.state,
            patch,
            result,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_report(
        inner: &mut JobCenterInner,
        id: &JobId,
        progress: Option<f32>,
        phase: Option<String>,
        error: Option<String>,
        state: Option<JobState>,
        patch: Option<serde_json::Value>,
        result: Option<serde_json::Value>,
    ) -> Option<JobSnapshot> {
        {
            let job = inner.jobs.get(id)?;
            if job.state != JobState::Running || state == Some(JobState::Queued) {
                return None;
            }
        }
        let cancelled = inner
            .cancel_tokens
            .get(id)
            .is_some_and(CancellationToken::is_cancelled);
        if cancelled && !state.is_some_and(is_terminal_state) {
            return None;
        }
        let terminal = state.filter(|s| is_terminal_state(*s));
        let non_terminal_seq = if terminal.is_none() {
            Some(inner.bump_seq())
        } else {
            None
        };
        let job = inner.jobs.get_mut(id)?;
        if cancelled {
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
        if let Some(next) = terminal {
            if let Some(result) = result {
                job.result = Some(result);
            }
            return settle_locked(inner, id, next);
        }
        if let Some(seq) = non_terminal_seq {
            job.seq = seq;
            if let Some(waiter) = inner.terminal_waiters.get(id) {
                waiter.notify_one();
            }
        }
        Some(job.snapshot())
    }

    pub(super) async fn wait_for_terminal(
        &self,
        job_id: &str,
        timeout: std::time::Duration,
    ) -> Option<JobState> {
        let id = JobId(job_id.to_owned());
        use tokio::time::{Duration, Instant};
        const CLAIM: Duration = Duration::from_secs(30);
        const MAX_RUNTIME: Duration = Duration::from_secs(6 * 60 * 60);
        let max_deadline = Instant::now() + MAX_RUNTIME;
        let mut activity = None;
        let mut deadline = Instant::now() + CLAIM.min(timeout);
        loop {
            let waiter = {
                let mut inner = self.inner.lock().await;
                let job = inner.jobs.get(&id)?;
                let state = job.state;
                if is_terminal_state(state) {
                    inner.terminal_waiters.remove(&id);
                    return Some(state);
                }
                let now = Instant::now();
                // Only a first claim or a real report renews the inactivity
                // deadline. Duplicate claim retries never extend the lease.
                if job.renderer_claimed && activity != Some(job.seq) {
                    activity = Some(job.seq);
                    deadline = (now + timeout).min(max_deadline);
                }
                if now >= deadline {
                    let expired = if !job.renderer_claimed {
                        "renderer claim timeout"
                    } else if now >= max_deadline {
                        "renderer runtime limit"
                    } else {
                        "renderer progress timeout"
                    };
                    inner.terminal_waiters.remove(&id);
                    let token = inner.cancel_tokens.get(&id)?;
                    let requested = token.is_cancelled();
                    token.cancel();
                    let job = inner.jobs.get_mut(&id)?;
                    if !requested {
                        log::warn!(target: "agentero::jobs",
                            "{expired}: id={job_id} kind={:?} last_phase={:?} last_progress={:?}",
                            job.kind, job.phase, job.progress
                        );
                    }
                    job.progress = None;
                    job.phase = Some(if requested { "cancelled" } else { "failed" }.into());
                    job.error = (!requested).then(|| expired.to_string());
                    let state = if requested {
                        JobState::Cancelled
                    } else {
                        JobState::Failed
                    };
                    settle_locked(&mut inner, &id, state);
                    return None;
                }
                inner
                    .terminal_waiters
                    .entry(id.clone())
                    .or_default()
                    .clone()
            };
            let _ = tokio::time::timeout_at(deadline, waiter.notified()).await;
        }
    }

    #[cfg(test)]
    pub(super) async fn mark_succeeded_for_test(&self, job_id: &str) {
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
    pub(super) async fn next_queued_for_test(&self) -> Option<String> {
        self.inner.lock().await.lanes.next_eligible().map(|id| id.0)
    }

    #[cfg(test)]
    pub(super) async fn enqueue_for_test(
        &self,
        kind: JobKind,
        vault: PathBuf,
        path: &str,
        depends_on: Vec<JobId>,
        dep_policy: DepPolicy,
    ) -> JobId {
        let mut inner = self.inner.lock().await;
        let seq = inner.bump_seq();
        let id = JobId(uuid::Uuid::new_v4().to_string());
        let job = Job {
            id: id.clone(),
            seq,
            kind,
            lane: JobLane::Normal,
            vault_path: canonicalize_best_effort(&vault),
            vault_id: vault.to_string_lossy().to_string(),
            paper_path: (!path.is_empty()).then(|| path.to_string()),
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
            input: None,
            params: None,
            result: None,
            task_id: None,
        };
        inner.lanes.push(JobLane::Normal, id.clone());
        inner.jobs.insert(id.clone(), job);
        id
    }

    #[cfg(test)]
    pub(super) async fn state_for_test(&self, job_id: &str) -> Option<JobState> {
        let inner = self.inner.lock().await;
        inner.jobs.get(&JobId(job_id.to_string())).map(|j| j.state)
    }

    #[cfg(test)]
    pub(super) async fn running_count_for_test(&self, kind: JobKind) -> usize {
        self.inner
            .lock()
            .await
            .running_by_kind
            .get(&kind)
            .copied()
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(super) async fn cancel_token_count_for_test(&self) -> usize {
        self.inner.lock().await.cancel_tokens.len()
    }
}

impl Default for JobCenter {
    fn default() -> Self {
        Self::new()
    }
}
