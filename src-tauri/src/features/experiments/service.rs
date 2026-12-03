//! Experiment service body: submission, mirroring, refresh and events.
//!
//! Data ownership mirrors the node's design: the node journal is
//! authoritative, the local vault's `experiments/<id>/` is the board's
//! copy (records + event tail), refreshed by polling with per-task seq
//! cursors. All state changes emit `experiment:changed` with the full
//! record so any window can re-render a row from one event.
//!
//! Core `features::tasks` types are the wire contract with the node but
//! carry no specta derives, so the IPC surface exposes owned mirrors
//! ([`TaskRecordWire`], [`TaskEventWire`]) like `events_contract` does for
//! job payloads.

use crate::core::error::AppError;
use agentero_core::features::tasks::{
    LaunchSpec, ResourceReqs, TaskEvent, TaskRecord, TaskSpec, TaskVaultStore,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::Emitter;

/// Broadcast event carrying one updated task record.
pub const EXPERIMENT_CHANGED_EVENT: &str = "experiment:changed";

/// Owned IPC mirror of the core `TaskRecord`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecordWire {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    pub created_at: String,
    pub spec: TaskSpecWire,
    pub status: String,
    #[serde(default)]
    pub status_reason: Option<String>,
    pub node: NodeRefWire,
    #[serde(default)]
    pub agent_label: String,
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub result: Option<TaskOutcomeWire>,
    #[serde(default)]
    pub timestamps: TaskTimesWire,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpecWire {
    pub prompt: String,
    #[serde(default)]
    pub title: Option<String>,
    pub launch: LaunchSpecWire,
    #[serde(default)]
    pub resources: ResourceReqsWire,
    #[serde(default = "default_max_duration_secs")]
    pub max_duration_secs: u64,
}

fn default_max_duration_secs() -> u64 {
    3600
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSpecWire {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceReqsWire {
    pub gpus: u32,
    pub gpu_mem_gb: u32,
    pub cpus: u32,
    pub mem_gb: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeRefWire {
    pub destination: String,
    pub vault_path: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskOutcomeWire {
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskTimesWire {
    #[serde(default)]
    pub submitted_at: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
}

/// Owned IPC mirror of the core `TaskEvent`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventWire {
    pub seq: u64,
    pub at: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub text: Option<String>,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
}

impl From<TaskRecord> for TaskRecordWire {
    fn from(record: TaskRecord) -> Self {
        Self {
            id: record.id.0,
            title: record.title,
            created_at: record.created_at,
            spec: TaskSpecWire {
                prompt: record.spec.prompt,
                title: record.spec.title,
                launch: LaunchSpecWire {
                    program: record.spec.launch.program,
                    args: record.spec.launch.args,
                    env: record.spec.launch.env,
                },
                resources: ResourceReqsWire {
                    gpus: record.spec.resources.gpus,
                    gpu_mem_gb: record.spec.resources.gpu_mem_gb,
                    cpus: record.spec.resources.cpus,
                    mem_gb: record.spec.resources.mem_gb,
                },
                max_duration_secs: record.spec.max_duration_secs,
            },
            status: record.status.as_str().to_string(),
            status_reason: record.status_reason,
            node: NodeRefWire {
                destination: record.node.destination,
                vault_path: record.node.vault_path,
            },
            agent_label: record.agent_label,
            artifacts: record.artifacts,
            result: record.result.map(|outcome| TaskOutcomeWire {
                exit_code: outcome.exit_code,
                summary: outcome.summary,
            }),
            timestamps: TaskTimesWire {
                submitted_at: record.timestamps.submitted_at,
                started_at: record.timestamps.started_at,
                ended_at: record.timestamps.ended_at,
            },
        }
    }
}

impl From<TaskEvent> for TaskEventWire {
    fn from(event: TaskEvent) -> Self {
        Self {
            seq: event.seq,
            at: event.at,
            kind: event.r#type,
            text: event.text,
            payload: event.payload,
        }
    }
}

/// One node daemon reachable through an attached remote session.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeTarget {
    pub session_id: String,
    /// SSH destination as shown to the user (`user@host` or alias).
    pub destination: String,
    pub remote_path: String,
    pub local_sim: bool,
}

/// `GET /v1/info` from a node daemon.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub name: String,
    pub version: String,
    pub vault: String,
}

/// One GPU as the node probe sees it (IPC mirror).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeGpuProc {
    pub pid: u32,
    pub user: String,
    pub mem_mb: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeGpu {
    pub index: u32,
    pub name: String,
    pub mem_total_mb: u64,
    pub mem_used_mb: u64,
    pub util_pct: u32,
    pub procs: Vec<NodeGpuProc>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeDisk {
    pub path: String,
    pub free_gb: u64,
    pub total_gb: u64,
}

/// Live resource snapshot of one node (`GET /v1/snapshot`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeSnapshot {
    pub at: String,
    pub gpus: Vec<NodeGpu>,
    pub load1: Option<f32>,
    #[serde(default)]
    pub cpus: u32,
    pub mem_total_mb: Option<u64>,
    pub mem_available_mb: Option<u64>,
    pub interactive_users: Vec<String>,
    pub disks: Vec<NodeDisk>,
}

/// The loopback API of one node daemon, reached over the session's SSH
/// tunnel (or directly for local-sim sessions). Implemented by
/// `integration::remote::node_tunnel`.
#[async_trait]
pub trait NodeClient: Send + Sync {
    async fn info(&self) -> Result<NodeInfo, AppError>;
    async fn snapshot(&self) -> Result<NodeSnapshot, AppError>;
    async fn submit(
        &self,
        spec: &TaskSpec,
        agent_label: &str,
        destination: &str,
        idempotency_key: Option<&str>,
    ) -> Result<TaskRecord, AppError>;
    async fn list(&self) -> Result<Vec<TaskRecord>, AppError>;
    async fn events(&self, id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, AppError>;
    async fn cancel(&self, id: &str) -> Result<TaskRecord, AppError>;
}

/// Produces [`NodeClient`]s for attached remote sessions. Implemented by
/// `integration::remote` over the `RemoteRegistry`; features must not depend
/// on integration directly (same inversion as `RemoteAgentHosts`).
#[async_trait]
pub trait NodeClientFactory: Send + Sync {
    async fn list_nodes(&self) -> Result<Vec<NodeTarget>, AppError>;
    async fn client_for(&self, session_id: &str) -> Result<Arc<dyn NodeClient>, AppError>;
}

/// Arguments of a submission (IPC command and mailbox route share them).
#[derive(Debug, Clone, Default, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentSubmitArgs {
    /// Local vault root for the board mirror.
    #[serde(default)]
    pub vault: Option<String>,
    /// Remote session id, `remote:<id>` handle or SSH destination.
    pub target: String,
    /// Task text; the remote envelope is added here.
    pub prompt: String,
    #[serde(default)]
    pub title: Option<String>,
    /// Agent id; only `opencode` supports headless runs in this stage.
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

/// Headless launch spec for the supported agent. The desktop resolves the
/// program (the registry stays the single source of agent knowledge); the
/// node just spawns what it is given.
fn headless_launch(agent_id: &str, prompt: &str, title: &str) -> Result<LaunchSpec, String> {
    match agent_id {
        "opencode" => Ok(LaunchSpec {
            program: "opencode".to_string(),
            args: vec![
                "run".to_string(),
                "--format".to_string(),
                "json".to_string(),
                "--auto".to_string(),
                "--archived".to_string(),
                "--title".to_string(),
                title.to_string(),
                prompt.to_string(),
            ],
            env: Default::default(),
        }),
        other => Err(format!(
            "agent {other} does not support headless experiment runs yet (this stage supports opencode)"
        )),
    }
}

/// Resolve a target selector (session id, `remote:<id>` handle or
/// destination) to a node target.
async fn resolve_target(
    factory: &Arc<dyn NodeClientFactory>,
    selector: &str,
) -> Result<NodeTarget, AppError> {
    let nodes = factory.list_nodes().await?;
    if nodes.is_empty() {
        return Err(AppError::message(
            "no remote vault is connected; connect one first",
        ));
    }
    let bare = selector
        .trim()
        .strip_prefix("remote:")
        .unwrap_or(selector.trim());
    if bare.is_empty() {
        return Err(AppError::message("target is required"));
    }
    if let Some(node) = nodes.iter().find(|node| node.session_id == bare) {
        return Ok(node.clone());
    }
    let matches: Vec<&NodeTarget> = nodes
        .iter()
        .filter(|node| node.destination == bare)
        .collect();
    match matches.len() {
        1 => Ok(matches[0].clone()),
        0 => Err(AppError::message(format!(
            "remote target is not connected: {bare}"
        ))),
        _ => Err(AppError::message(format!(
            "multiple workspaces on {bare}; select a session id from experiments nodes"
        ))),
    }
}

/// Submit one experiment to a node and mirror it locally.
pub async fn submit_experiment(
    app: &tauri::AppHandle,
    factory: &Arc<dyn NodeClientFactory>,
    args: &ExperimentSubmitArgs,
) -> Result<TaskRecord, AppError> {
    let prompt = args.prompt.trim();
    if prompt.is_empty() {
        return Err(AppError::message("prompt is required"));
    }
    let node = resolve_target(factory, &args.target).await?;
    let agent_id = args.agent.as_deref().unwrap_or("opencode");
    let title = args.title.clone().unwrap_or_else(|| {
        prompt
            .split_whitespace()
            .take(8)
            .collect::<Vec<_>>()
            .join(" ")
    });
    let envelope = crate::features::agent::delegate::policy::remote_task_prompt(
        &node.destination,
        &node.remote_path,
        prompt,
    );
    let launch = headless_launch(agent_id, &envelope, &title).map_err(AppError::message)?;
    let spec = TaskSpec {
        prompt: prompt.to_string(),
        title: Some(title),
        launch,
        resources: ResourceReqs {
            gpus: 0,
            gpu_mem_gb: 0,
            cpus: 0,
            mem_gb: 0,
        },
        max_duration_secs: 3600,
    };
    let client = factory.client_for(&node.session_id).await?;
    let record = client
        .submit(
            &spec,
            agent_id,
            &node.destination,
            args.request_id.as_deref(),
        )
        .await?;
    mirror_record(&args.vault, &record);
    emit_changed(app, &record);
    Ok(record)
}

/// Mirror a record into the local vault board store (best-effort).
fn mirror_record(vault: &Option<String>, record: &TaskRecord) {
    let Some(vault) = vault else { return };
    let store = TaskVaultStore::new(PathBuf::from(vault));
    if let Err(err) = store.save_record(record) {
        log::warn!(target: "agentero::experiment", "board mirror failed: {err}");
    }
}

fn emit_changed(app: &tauri::AppHandle, record: &TaskRecord) {
    let _ = app.emit(EXPERIMENT_CHANGED_EVENT, record);
}

/// One refresh pass over a node: list tasks, pull events after the stored
/// cursors, mirror both, and emit changes. Returns the records seen.
pub async fn refresh_node(
    app: &tauri::AppHandle,
    factory: &Arc<dyn NodeClientFactory>,
    vault: &Option<String>,
    session_id: &str,
    cursors: &mut HashMap<String, u64>,
) -> Result<Vec<TaskRecord>, AppError> {
    let client = factory.client_for(session_id).await?;
    let records = client.list().await?;
    let store = vault
        .as_ref()
        .map(|vault| TaskVaultStore::new(PathBuf::from(vault)));
    for record in &records {
        let mut changed = true;
        if let Some(store) = &store {
            // Terminal records only rewrite when the record itself moved.
            if record.status.is_terminal() {
                if let Ok(existing) = store.load_record(record.id.as_str()) {
                    if existing.status == record.status
                        && existing.timestamps.ended_at == record.timestamps.ended_at
                    {
                        changed = false;
                    }
                }
            }
            if changed {
                let _ = store.save_record(record);
            }
        }
        let after = cursors.get(record.id.as_str()).copied().unwrap_or(0);
        if let Ok(events) = client.events(record.id.as_str(), after).await {
            let mut last = after;
            for event in events {
                last = event.seq;
                if let Some(store) = &store {
                    let _ = store.append_event(record.id.as_str(), &event);
                }
            }
            cursors.insert(record.id.as_str().to_string(), last);
        }
        if changed {
            emit_changed(app, record);
        }
    }
    Ok(records)
}

/// Cancel a task by searching the attached nodes for its id.
pub async fn cancel_experiment(
    app: &tauri::AppHandle,
    factory: &Arc<dyn NodeClientFactory>,
    vault: &Option<String>,
    id: &str,
) -> Result<TaskRecord, AppError> {
    let nodes = factory.list_nodes().await?;
    let mut last_err: Option<AppError> = None;
    for node in &nodes {
        let client = match factory.client_for(&node.session_id).await {
            Ok(client) => client,
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };
        match client.cancel(id).await {
            Ok(record) => {
                mirror_record(vault, &record);
                emit_changed(app, &record);
                return Ok(record);
            }
            Err(err) if err.code() == "task_not_found" => continue,
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        AppError::domain(
            "task_not_found",
            format!("no attached node knows task {id}"),
        )
    }))
}

/// Mailbox surface for local agents (`agentero experiment …` via the
/// workspace IPC mailbox). Routes mirror the CLI command family.
pub async fn host_call(
    app: &tauri::AppHandle,
    factory: &Arc<dyn NodeClientFactory>,
    _window: &str,
    route: &str,
    args: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let vault = args["vault"].as_str().map(str::to_string);
    match route {
        "experiment submit" => {
            let submit_args = ExperimentSubmitArgs {
                vault,
                target: args["target"].as_str().unwrap_or_default().to_string(),
                prompt: args["prompt"].as_str().unwrap_or_default().to_string(),
                title: args["title"].as_str().map(str::to_string),
                agent: args["agent"].as_str().map(str::to_string),
                request_id: args["request_id"].as_str().map(str::to_string),
            };
            let record = submit_experiment(app, factory, &submit_args)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(&record).map_err(|e| e.to_string())
        }
        "experiment cancel" => {
            let id = args["id"].as_str().unwrap_or_default();
            let record = cancel_experiment(app, factory, &vault, id)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(&record).map_err(|e| e.to_string())
        }
        "experiment refresh" => {
            let session = args["target"].as_str().unwrap_or_default().to_string();
            let mut cursors = poller_cursors().lock().await;
            let records = refresh_node(app, factory, &vault, &session, &mut cursors)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(&records).map_err(|e| e.to_string())
        }
        _ => Err(format!("unknown experiment route: {route}")),
    }
}

/// Shared event cursors of the refresh poller (also used by manual refresh).
/// Keys are task ids; values the last mirrored seq. Tokio mutex: the guard
/// lives across event-pull awaits.
pub fn poller_cursors() -> &'static tokio::sync::Mutex<HashMap<String, u64>> {
    static CURSORS: OnceLock<tokio::sync::Mutex<HashMap<String, u64>>> = OnceLock::new();
    CURSORS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

/// Spawn the background refresh poller for one local vault. At most one
/// poller per vault runs; it survives until app exit, backs off when no
/// node is attached, and pushes `experiment:changed` after each pass.
pub fn start_poller(app: tauri::AppHandle, factory: Arc<dyn NodeClientFactory>, vault: String) {
    static POLLERS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    let pollers = POLLERS.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    {
        let mut guard = pollers.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.insert(vault.clone()) {
            return;
        }
    }
    let cursors = poller_cursors();
    tauri::async_runtime::spawn(async move {
        loop {
            let nodes = factory.list_nodes().await.unwrap_or_default();
            if nodes.is_empty() {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                continue;
            }
            for node in &nodes {
                let mut cursors = cursors.lock().await;
                let _ = refresh_node(
                    &app,
                    &factory,
                    &Some(vault.clone()),
                    &node.session_id,
                    &mut cursors,
                )
                .await;
            }
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
    });
}

/// Read the local board store's records for the IPC surface.
pub fn local_board(vault: &str) -> Result<Vec<TaskRecord>, AppError> {
    TaskVaultStore::new(PathBuf::from(vault)).list_records()
}
