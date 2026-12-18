//! Job scheduler domain types, declarative [`JobSpec`] descriptors, and
//! snapshot/outcome contracts.

use super::cancel::TaskCancelRegistration;
use super::scheduler::JobCenter;
use crate::core::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub const JOB_CHANGED_EVENT: &str = "job:changed";
pub const JOB_OFFER_EVENT: &str = "job:offer";

pub(super) const RENDERER_JOB_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(15 * 60);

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
            pub(super) const HOST: &[Self] = &[$(Self::$host,)*];
            pub(super) const RENDERER: &[Self] = &[$(Self::$web,)*];
        }
    }
}

job_kinds!(
    host: [ParseRefs, ParseBody, DownloadAssets, RecognizeMetadata, ModelDownload, LatexCompile, JevSmartHighlights, CitationCheck, ClaimCheck],
    renderer: [LayoutAnalyze, LayoutTranslate, Import, CitingScan, LibraryIo, MetadataRefresh]
);

/// Recursively canonicalize JSON object keys in sorted order so identical
/// payloads produce identical fingerprints regardless of key insertion order
/// (Tauri enables `serde_json`'s `preserve_order` feature).
fn canonicalize_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut sorted = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                sorted.insert(k.clone(), canonicalize_json(v));
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

/// Declarative descriptor for each [`JobKind`], consolidating execution host,
/// fingerprint label, default concurrency cap, and vault scoping in one table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JobSpec {
    pub kind: JobKind,
    pub label: &'static str,
    pub exec_host: ExecHost,
    pub default_concurrency: usize,
    pub vault_scoped: bool,
    /// Legacy `:online:true` suffix preserved for `ParseRefs` fingerprint compatibility.
    pub legacy_online_fingerprint: bool,
}

impl JobKind {
    /// Declarative specification table for every [`JobKind`].
    pub const fn spec(self) -> JobSpec {
        match self {
            JobKind::ParseRefs => JobSpec {
                kind: self,
                label: "parseRefs",
                exec_host: ExecHost::Host,
                default_concurrency: 2,
                vault_scoped: true,
                legacy_online_fingerprint: true,
            },
            JobKind::ParseBody => JobSpec {
                kind: self,
                label: "parseBody",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::LayoutAnalyze => JobSpec {
                kind: self,
                label: "layoutAnalyze",
                exec_host: ExecHost::Renderer,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::LayoutTranslate => JobSpec {
                kind: self,
                label: "layoutTranslate",
                exec_host: ExecHost::Renderer,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::DownloadAssets => JobSpec {
                kind: self,
                label: "downloadAssets",
                exec_host: ExecHost::Host,
                default_concurrency: 3,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::RecognizeMetadata => JobSpec {
                kind: self,
                label: "recognizeMetadata",
                exec_host: ExecHost::Host,
                default_concurrency: 2,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::Import => JobSpec {
                kind: self,
                label: "import",
                exec_host: ExecHost::Renderer,
                default_concurrency: 3,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::ModelDownload => JobSpec {
                kind: self,
                label: "modelDownload",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: false,
                legacy_online_fingerprint: false,
            },
            JobKind::CitingScan => JobSpec {
                kind: self,
                label: "citingScan",
                exec_host: ExecHost::Renderer,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::LibraryIo => JobSpec {
                kind: self,
                label: "libraryIo",
                exec_host: ExecHost::Renderer,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::MetadataRefresh => JobSpec {
                kind: self,
                label: "metadataRefresh",
                exec_host: ExecHost::Renderer,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::LatexCompile => JobSpec {
                kind: self,
                label: "latexCompile",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::JevSmartHighlights => JobSpec {
                kind: self,
                label: "jevSmartHighlights",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::CitationCheck => JobSpec {
                kind: self,
                label: "citationCheck",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
            JobKind::ClaimCheck => JobSpec {
                kind: self,
                label: "claimCheck",
                exec_host: ExecHost::Host,
                default_concurrency: 1,
                vault_scoped: true,
                legacy_online_fingerprint: false,
            },
        }
    }

    /// Dedupe fingerprint for enqueued jobs. The strings are part of the
    /// active-key contract and must stay stable (tests assert them). When
    /// `params` are present they are folded in so otherwise-identical jobs
    /// carrying different payloads (e.g. two import URLs) do not dedupe, while
    /// the same payload does.
    pub(super) fn fingerprint(self, force: bool, params: Option<&serde_json::Value>) -> String {
        let spec = self.spec();
        let online = if spec.legacy_online_fingerprint {
            ":online:true"
        } else {
            ""
        };
        let base = format!("{}:v1{online}:force:{force}", spec.label);
        match params {
            Some(value) => {
                use std::hash::{Hash, Hasher};
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                canonicalize_json(value).to_string().hash(&mut hasher);
                format!("{base}:params:{:016x}", hasher.finish())
            }
            None => base,
        }
    }

    pub fn exec_host(self) -> ExecHost {
        self.spec().exec_host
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
    /// Monotonically increasing revision stamped under the scheduler lock on
    /// every state/phase/progress/params/lane mutation. Frontends drop stale
    /// snapshots where `seq <= previous.seq`.
    pub seq: u64,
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
            seq: 0,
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
    pub paper_path: Option<String>,
    pub force: bool,
    pub task_id: Option<String>,
    /// Per-job cancellation signal, fired by [`JobCenter::cancel`]. Fresh for
    /// every started job and dropped when the job settles, so cancel state can
    /// neither leak from a crashed job nor poison a later job reusing the same
    /// task id. Deep cooperative pollers see it through the task-id registry
    /// ([`is_task_cancelled`]) populated before the first claim.
    pub cancel_token: CancellationToken,
    pub(super) registration: Arc<TaskCancelRegistration>,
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
    /// `Succeeded`, progress 100, with a custom user-facing phase string.
    SucceededWithPhase(String),
    /// `Failed`, phase "failed", with the reported error (if any).
    Failed(Option<String>),
    /// A failure with a phase that identifies an actionable result.
    FailedWithPhase { phase: &'static str, error: String },
    /// `Cancelled`, phase "cancelled".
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
pub(super) type LayoutBackendSource = Arc<dyn Fn() -> String + Send + Sync>;

/// Per-kind check whether a paper needs a backfill job. Registered by the
/// owning domain (e.g. refs for the cite sidecar) so reconcile commands do
/// not reach into business features.
pub(super) type BackfillProbe = Arc<dyn Fn(&Path, &str) -> bool + Send + Sync>;

#[derive(Debug, Clone)]
pub(super) struct Job {
    pub(super) id: JobId,
    pub(super) seq: u64,
    pub(super) kind: JobKind,
    pub(super) lane: JobLane,
    /// Canonical vault root: filesystem operations + dedupe key.
    pub(super) vault_path: PathBuf,
    /// Vault root as passed by the enqueuing caller (see `JobSnapshot.vault_id`).
    pub(super) vault_id: String,
    pub(super) paper_path: Option<String>,
    pub(super) fingerprint: String,
    pub(super) depends_on: Vec<JobId>,
    pub(super) dep_policy: DepPolicy,
    pub(super) attempts: u8,
    pub(super) renderer_claimed: bool,
    pub(super) state: JobState,
    pub(super) progress: Option<f32>,
    pub(super) phase: Option<String>,
    pub(super) error: Option<String>,
    pub(super) force: bool,
    pub(super) host: ExecHost,
    pub(super) params: Option<serde_json::Value>,
    pub(super) task_id: Option<String>,
}

impl Job {
    pub(super) fn snapshot(&self) -> JobSnapshot {
        JobSnapshot {
            id: self.id.0.clone(),
            seq: self.seq,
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
pub(super) struct JobKey {
    pub(super) kind: JobKind,
    pub(super) vault_path: PathBuf,
    pub(super) paper_path: Option<String>,
    pub(super) fingerprint: String,
}

/// Tauri supplies the label, the WebView supplies a fresh instance per load.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RendererId {
    pub label: String,
    pub instance: String,
}

/// Default local-ONNX cap. `Default` on `usize` would be 0 and stall the queue.
#[derive(Debug, Clone, Copy)]
pub(super) struct LayoutAnalyzeCap(pub(super) usize);

impl Default for LayoutAnalyzeCap {
    fn default() -> Self {
        Self(1)
    }
}

/// Default `Import` cap when unseeded (headless / tests); the app seeds it from
/// the `batch_import_concurrency` setting. `Default` on `usize` would stall the
/// queue at 0.
#[derive(Debug, Clone, Copy)]
pub(super) struct ImportCap(pub(super) usize);

impl Default for ImportCap {
    fn default() -> Self {
        Self(3)
    }
}

/// Default background import-translation cap when unseeded (headless / tests);
/// the app seeds it from the `translate.autoTranslateImportConcurrency`
/// setting. `Default` on `usize` would stall the queue at 0.
#[derive(Debug, Clone, Copy)]
pub(super) struct LayoutTranslateCap(pub(super) usize);

impl Default for LayoutTranslateCap {
    fn default() -> Self {
        Self(1)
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

pub(super) fn is_terminal_state(state: JobState) -> bool {
    matches!(
        state,
        JobState::Succeeded | JobState::Failed | JobState::Cancelled | JobState::Skipped
    )
}

pub fn parse_lane(lane: Option<JobLane>) -> JobLane {
    lane.unwrap_or_default()
}

pub fn validate_job_paper(vault_path: &str, path_raw: &str) -> Result<(PathBuf, String), AppError> {
    let vault = crate::core::fs::resolve_vault(vault_path)?;
    let (_, path) = crate::core::fs::resolve_paper_dir(&vault, path_raw)?;
    Ok((vault, path))
}
