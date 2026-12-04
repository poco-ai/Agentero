//! Pure serde types for the remote-experiment task domain.
//!
//! These structs are the wire contract between the node daemon, the CLI and
//! the desktop, and the on-disk format of the vault store; they must stay
//! serialization-compatible across versions. Field names serialize in
//! camelCase like the rest of the repo.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Maximum number of events retained per task (`events.jsonl`).
pub const EVENT_CAP: usize = 500;

/// Maximum length of a single event's `text` field, in bytes. Longer text is
/// truncated on a UTF-8 character boundary by the store.
pub const EVENT_TEXT_CAP: usize = 20_000;

/// Stable `TaskEvent.type` string constants. Kept as plain strings so the
/// JSON stays forward-compatible with event types a newer node may emit.
pub mod event_type {
    /// The task entered the node queue.
    pub const QUEUED: &str = "queued";
    /// The task is held until resources are released.
    pub const HELD: &str = "held";
    /// Resource availability was re-checked (payload carries the numbers).
    pub const RESOURCE_CHECK: &str = "resource_check";
    /// The experiment process started.
    pub const STARTED: &str = "started";
    /// A chunk of process stdout.
    pub const STDOUT: &str = "stdout";
    /// Node-side log text (not process output).
    pub const LOG: &str = "log";
    /// The task finished successfully.
    pub const COMPLETED: &str = "completed";
    /// The task failed (payload carries the reason).
    pub const FAILED: &str = "failed";
    /// The task was cancelled.
    pub const CANCELLED: &str = "cancelled";
    /// An artifact file was produced (text carries the vault-relative path).
    pub const ARTIFACT: &str = "artifact";
}

/// Identifier of one experiment task: `exp-` + 12 lowercase hex characters.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ExperimentId(pub String);

impl ExperimentId {
    /// Wrap an existing id string.
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    /// Generate a fresh random id: `exp-` + 12 lowercase hex characters.
    pub fn generate() -> Self {
        // A UUIDv4's simple form is 32 lowercase hex characters; the leading
        // 12 are as random as the id contract requires (48 bits).
        let hex = uuid::Uuid::new_v4().simple().to_string();
        Self(format!("exp-{}", &hex[..12]))
    }

    /// The id as a string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for ExperimentId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Lifecycle state of a task on the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    /// Received by the node, not yet admitted to the queue.
    Submitted,
    /// Waiting for resources held by other tasks.
    Held,
    /// Admitted to the run queue.
    Queued,
    /// The experiment process is running.
    Running,
    /// The process exited; artifacts are being copied back.
    Collecting,
    /// Finished successfully.
    Succeeded,
    /// Finished with a failure.
    Failed,
    /// Cancelled by the user or the node.
    Cancelled,
}

impl TaskStatus {
    /// Wire string of this status (also the value stored in SQL columns).
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Held => "held",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Collecting => "collecting",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// True once no further transitions are possible.
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// Resources a task asks the node to reserve. All fields default to 0 when
/// absent in JSON.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceReqs {
    /// Number of GPUs to reserve.
    pub gpus: u32,
    /// Per-GPU memory in GiB.
    pub gpu_mem_gb: u32,
    /// CPU cores to reserve.
    pub cpus: u32,
    /// Main memory in GiB.
    pub mem_gb: u32,
}

/// How the node launches the experiment process.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSpec {
    /// Executable to run (resolved on the node).
    pub program: String,
    /// Command-line arguments.
    #[serde(default)]
    pub args: Vec<String>,
    /// Extra environment variables for the process.
    #[serde(default)]
    pub env: HashMap<String, String>,
}

/// The submitted experiment: what to run, and what it needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpec {
    /// The experiment instruction the agent wants carried out.
    pub prompt: String,
    /// Human-facing title; defaults to the prompt when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Process launch description.
    pub launch: LaunchSpec,
    /// Requested reservations.
    #[serde(default)]
    pub resources: ResourceReqs,
    /// Wall-clock budget in seconds before the node kills the process.
    #[serde(default = "default_max_duration_secs")]
    pub max_duration_secs: u64,
}

fn default_max_duration_secs() -> u64 {
    3600
}

/// One journal entry of a task's lifetime, appended by the node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvent {
    /// Monotonic sequence number within the task, starting at 1.
    pub seq: u64,
    /// RFC 3339 timestamp of when the node emitted the event.
    pub at: String,
    /// One of the [`event_type`] string constants.
    pub r#type: String,
    /// Short human-readable text (capped at [`EVENT_TEXT_CAP`] by the store).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Structured details, shape depends on `type`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
}

/// The node a task was submitted to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRef {
    /// SSH destination of the node, e.g. `gpu-box`.
    pub destination: String,
    /// Vault root path on the node, e.g. `/srv/vault`.
    pub vault_path: String,
}

/// Final outcome of a finished task.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOutcome {
    /// Process exit code, when one was observed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// One-paragraph result summary produced by the node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// Lifecycle timestamps, all RFC 3339.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskTimes {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
}

/// The full persisted record of one task, one per `experiments/<id>/task.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: ExperimentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// RFC 3339 creation time.
    pub created_at: String,
    pub spec: TaskSpec,
    pub status: TaskStatus,
    /// Why the status last changed (failure text, cancel reason, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    pub node: NodeRef,
    /// Label of the submitting agent, for display.
    #[serde(default)]
    pub agent_label: String,
    /// Vault-relative paths of produced artifacts.
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<TaskOutcome>,
    #[serde(default)]
    pub timestamps: TaskTimes,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_ids_match_the_contract() {
        for _ in 0..64 {
            let id = ExperimentId::generate();
            assert!(id.as_str().starts_with("exp-"), "{id}");
            assert_eq!(id.as_str().len(), 16, "{id}");
            let hex = &id.as_str()[4..];
            assert!(hex
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        }
    }

    #[test]
    fn id_roundtrips_as_a_bare_string() {
        let id = ExperimentId::new("exp-0123456789ab");
        let value = serde_json::to_value(&id).unwrap();
        assert_eq!(value, serde_json::json!("exp-0123456789ab"));
        let back: ExperimentId = serde_json::from_value(value).unwrap();
        assert_eq!(back, id);
    }

    #[test]
    fn status_wire_names_and_terminal_set() {
        assert_eq!(TaskStatus::Running.as_str(), "running");
        assert_eq!(TaskStatus::Collecting.as_str(), "collecting");
        for status in [
            TaskStatus::Submitted,
            TaskStatus::Held,
            TaskStatus::Queued,
            TaskStatus::Running,
            TaskStatus::Collecting,
        ] {
            assert!(!status.is_terminal(), "{status:?}");
        }
        for status in [
            TaskStatus::Succeeded,
            TaskStatus::Failed,
            TaskStatus::Cancelled,
        ] {
            assert!(status.is_terminal(), "{status:?}");
        }
        let value = serde_json::to_value(TaskStatus::Collecting).unwrap();
        assert_eq!(value, serde_json::json!("collecting"));
    }

    #[test]
    fn absent_optional_fields_default() {
        let spec: TaskSpec = serde_json::from_value(serde_json::json!({
            "prompt": "train",
            "launch": { "program": "python" }
        }))
        .unwrap();
        assert_eq!(spec.max_duration_secs, 3600);
        assert_eq!(spec.resources, ResourceReqs::default());
        assert!(spec.launch.args.is_empty());
        assert!(spec.launch.env.is_empty());
        assert_eq!(spec.title, None);

        let resources: ResourceReqs = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(
            resources,
            ResourceReqs {
                gpus: 0,
                gpu_mem_gb: 0,
                cpus: 0,
                mem_gb: 0
            }
        );

        let record: TaskRecord = serde_json::from_value(serde_json::json!({
            "id": "exp-0123456789ab",
            "createdAt": "2026-12-03T00:00:00.000Z",
            "spec": {
                "prompt": "train",
                "launch": { "program": "python", "args": ["main.py"] }
            },
            "status": "queued",
            "node": { "destination": "gpu-box", "vaultPath": "/srv/vault" }
        }))
        .unwrap();
        assert_eq!(record.agent_label, "");
        assert_eq!(record.artifacts, Vec::<String>::new());
        assert_eq!(record.timestamps, TaskTimes::default());
        assert_eq!(record.result, None);
        assert_eq!(record.status, TaskStatus::Queued);
    }

    #[test]
    fn record_serializes_camel_case() {
        let record = TaskRecord {
            id: ExperimentId::new("exp-0123456789ab"),
            title: None,
            created_at: "2026-12-03T00:00:00.000Z".to_string(),
            spec: TaskSpec {
                prompt: "train".to_string(),
                title: None,
                launch: LaunchSpec::default(),
                resources: ResourceReqs {
                    gpus: 2,
                    ..Default::default()
                },
                max_duration_secs: 60,
            },
            status: TaskStatus::Failed,
            status_reason: Some("crashed".to_string()),
            node: NodeRef {
                destination: "gpu-box".to_string(),
                vault_path: "/srv/vault".to_string(),
            },
            agent_label: "lab-agent".to_string(),
            artifacts: vec!["out/model.pt".to_string()],
            result: Some(TaskOutcome {
                exit_code: Some(1),
                summary: Some("oom".to_string()),
            }),
            timestamps: TaskTimes {
                submitted_at: Some("2026-12-03T00:00:00.000Z".to_string()),
                started_at: None,
                ended_at: Some("2026-12-03T00:01:00.000Z".to_string()),
            },
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["createdAt"], "2026-12-03T00:00:00.000Z");
        assert_eq!(value["statusReason"], "crashed");
        assert_eq!(value["agentLabel"], "lab-agent");
        assert_eq!(value["spec"]["maxDurationSecs"], 60);
        assert_eq!(value["spec"]["resources"]["gpus"], 2);
        assert_eq!(value["node"]["vaultPath"], "/srv/vault");
        assert_eq!(value["result"]["exitCode"], 1);
        assert_eq!(value["timestamps"]["endedAt"], "2026-12-03T00:01:00.000Z");
        assert!(value["timestamps"].get("startedAt").is_none());

        let event = TaskEvent {
            seq: 3,
            at: "2026-12-03T00:00:01.000Z".to_string(),
            r#type: event_type::STDOUT.to_string(),
            text: Some("hello".to_string()),
            payload: None,
        };
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(value["type"], "stdout");
        assert_eq!(value["seq"], 3);
        assert!(value.get("text") == Some(&serde_json::json!("hello")));
    }
}
