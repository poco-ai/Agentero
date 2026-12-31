//! Wire types for Agentero Agent Swarm mode.
//!
//! All IPC payload shapes are frozen against the frontend (`swarm-types.ts`)
//! and exported via `tauri-specta` into `src/lib/core/bindings.ts`.

use crate::models::{AgentTemplate, PromptImage};
use serde::{Deserialize, Serialize};

/// Overall lifecycle state of a Swarm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmStatus {
    Running,
    Waiting,
    Done,
    BudgetExceeded,
    Failed,
    Stopped,
    Stalled,
}

impl SwarmStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Done => "done",
            Self::BudgetExceeded => "budget-exceeded",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
            Self::Stalled => "stalled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Done | Self::BudgetExceeded | Self::Failed | Self::Stopped
        )
    }
}

/// Lifecycle state of an individual Swarm member (coordinator or worker).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmMemberStatus {
    Starting,
    Idle,
    Running,
    AwaitingPermission,
    Failing,
    Stopped,
}

impl SwarmMemberStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Idle => "idle",
            Self::Running => "running",
            Self::AwaitingPermission => "awaiting-permission",
            Self::Failing => "failing",
            Self::Stopped => "stopped",
        }
    }

    pub fn is_active_turn(self) -> bool {
        matches!(
            self,
            Self::Starting | Self::Running | Self::AwaitingPermission
        )
    }
}

/// Workspace access mode governing write-lock serialization for a member.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmAccessMode {
    ReadOnly,
    ReadWrite,
}

impl SwarmAccessMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::ReadWrite => "read-write",
        }
    }
}

/// Message kind on the shared Swarm board.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmPostKind {
    User,
    Brief,
    Message,
    System,
    Summary,
}

impl SwarmPostKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Brief => "brief",
            Self::Message => "message",
            Self::System => "system",
            Self::Summary => "summary",
        }
    }
}

/// Optional role preset advertised to the coordinator when recruiting workers.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmRoleHint {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub preferred_templates: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(default)]
    pub read_only: bool,
}

/// Private input for a caller-directed turn. Only the goal and member briefs
/// belong on the board. Results go to the calling window's normal ACP events.
#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmTurnInput {
    pub prompt: String,
    #[serde(default)]
    pub images: Vec<PromptImage>,
    #[serde(default)]
    pub skill_ids: Vec<String>,
}

/// Request to launch a new Swarm with a coordinator and optional role/harness hints.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmStartRequest {
    /// When present the caller schedules each member explicitly, without model directives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<SwarmTurnInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub goal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub allowed_agent_ids: Vec<String>,
    #[serde(default)]
    pub default_models: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub role_presets: Vec<SwarmRoleHint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_workers: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_timeout_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub unattended: bool,
}

/// Request to send a user message into an active or waiting Swarm.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSendRequest {
    pub swarm_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub content: String,
}

/// Request to manually add a worker member to a Swarm.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmAddMemberRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<SwarmTurnInput>,
    pub swarm_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_mode: Option<SwarmAccessMode>,
    pub brief: String,
}

/// Public snapshot of one Swarm member.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMemberSnapshot {
    pub name: String,
    pub is_coordinator: bool,
    pub agent_id: String,
    pub agent_name: String,
    pub agent_template: AgentTemplate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    pub access_mode: SwarmAccessMode,
    pub status: SwarmMemberStatus,
    pub brief: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    pub turns: u32,
    pub consecutive_failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
    pub updated_at: String,
}

/// One post on the shared Swarm message board.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPost {
    pub id: u64,
    pub from: String,
    pub to: Vec<String>,
    pub kind: SwarmPostKind,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_path: Option<String>,
    pub created_at: String,
}

/// Full public snapshot of a Swarm, emitted on every state transition.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSnapshot {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_path: Option<String>,
    pub status: SwarmStatus,
    pub permission_mode: String,
    pub total_turns: u32,
    pub max_turns: u32,
    pub max_workers: u32,
    pub total_cost_usd: f64,
    pub members: Vec<SwarmMemberSnapshot>,
    pub posts: Vec<SwarmPost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Payload for `agent:swarm-updated`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmUpdatedEvent {
    pub swarm: SwarmSnapshot,
}

/// Payload for `agent:swarm-post`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPostEvent {
    pub swarm_id: String,
    pub post: SwarmPost,
}

/// Payload for `agent:swarm-stream`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmStreamEvent {
    pub swarm_id: String,
    pub member_name: String,
    pub session_id: String,
    pub kind: String,
    pub delta: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<String>,
}
