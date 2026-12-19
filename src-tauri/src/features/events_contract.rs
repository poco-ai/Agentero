//! Typed desktop events emitted by domain adapters.
pub use crate::core::events_contract::{emit_global, emit_window, emit_windows};

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "job:offer")]
pub struct JobOfferEvent(pub crate::features::jobs::JobOfferPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "job:changed")]
pub struct JobChangedEvent(pub crate::features::jobs::JobChangedPayload);

/// One lab run updated (new metrics or terminal status).
#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "lab:run-updated")]
pub struct LabRunUpdatedEvent(pub crate::features::experiments::service::LabRunUpdatedPayload);

/// Terminal run wakeup briefing for Copilot / AutoResearch loops.
#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "lab:wakeup")]
pub struct LabWakeupEvent(pub crate::features::experiments::service::LabWakeupPayload);

/// Shared payload for `job:completed` and `job:failed`.
#[derive(Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobTerminalPayload {
    pub job_id: String,
    pub kind: crate::features::jobs::JobKind,
    /// Vault root as passed by the enqueuing caller (`JobSnapshot.vault_id`):
    /// frontend-initiated jobs carry the exact `getVaultPath()` string;
    /// host-internal jobs the Host's (usually canonical) form. Consumers
    /// must tolerate both spellings, including Windows paths with a `\\?\` prefix.
    pub vault_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_id: Option<String>,
    /// Vault-relative paper folder (e.g. `papers/nlp/<id>`), preserving nested
    /// paths for title lookup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_path: Option<String>,
    /// Deterministic single workspace window designated to emit audio cues and
    /// OS notifications for this terminal job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_window: Option<String>,
    pub timestamp: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "job:completed")]
pub struct JobCompletedEvent(pub JobTerminalPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "job:failed")]
pub struct JobFailedEvent(pub JobTerminalPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "menu:invoked")]
pub struct MenuInvokedEvent {
    pub action: String,
    pub browser_focused: bool,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "vault:open-request")]
pub struct VaultOpenRequestEvent(pub agentero_core::features::open_request::VaultOpenPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "ui:request")]
pub struct UiRequestEvent(pub agentero_core::features::open_request::UiRequestPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "cli:workspace")]
pub struct WorkspaceCliRequestEvent(
    pub agentero_core::features::open_request::desktop::WorkspaceRequest,
);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "vault:open-error")]
pub struct VaultOpenErrorEvent {
    pub message: String,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "window:closed")]
pub struct WindowClosedEvent {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "vault:file-changed")]
pub struct VaultFileChangedEvent(pub crate::features::vault::watcher::FileChangedPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "vault:review-changed")]
pub struct VaultReviewChangedEvent(pub crate::features::vault::review::VaultReviewChangedPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "settings:changed")]
pub struct SettingsChangedEvent(pub crate::features::system::settings::AppSettings);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "layout:chrome-changed")]
pub struct LayoutChromeChangedEvent(pub crate::features::system::layout::ChromeLayout);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "settings:section-requested")]
pub struct SettingsSectionRequestedEvent(pub String);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "settings:vault-requested")]
pub struct SettingsVaultRequestedEvent(pub String);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "job:progress")]
pub struct JobProgressEvent(
    pub agentero_core::features::paper::import::download::AssetDownloadProgress,
);

/// Bridged from `agentero_core::features::paper::analyze::layout::hosted::CloudProgressPayload`
/// via `TauriHostHooks::emit`.
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "layout-remote:progress")]
pub struct LayoutRemoteProgressEvent {
    pub phase: String,
    pub extracted_pages: Option<u64>,
    pub total_pages: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_total: Option<u32>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "agent-lifecycle:progress")]
pub struct AgentLifecycleProgressEvent {
    pub task_id: String,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub progress: Option<u8>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:registry-changed")]
pub struct AgentRegistryChangedEvent {}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:ask-user-request")]
pub struct AskUserRequestEvt(pub crate::features::agent::acp::ask_user::AskUserRequestEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:elicitation-request")]
pub struct ElicitationRequestEvt(
    pub crate::features::agent::acp::interaction::ElicitationRequestEvent,
);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:permission-request")]
pub struct PermissionRequestEvt(
    pub crate::features::agent::acp::interaction::PermissionRequestEvent,
);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:models")]
pub struct AgentModelsEvt(pub crate::features::agent::models::AgentModelsEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:collaboration")]
pub struct AgentCollaborationEvt(pub crate::features::agent::models::AgentCollaborationEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:effort")]
pub struct AgentEffortEvt(pub crate::features::agent::models::AgentEffortEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:fast-mode")]
pub struct AgentFastModeEvt(pub crate::features::agent::models::AgentFastModeEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:commands")]
pub struct AgentCommandsEvt(pub crate::features::agent::models::AgentCommandsEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:tool")]
pub struct AgentToolEvt(pub crate::features::agent::models::AgentToolEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:plan")]
pub struct AgentPlanEvt(pub crate::features::agent::models::AgentPlanEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:usage")]
pub struct AgentUsageEvt(pub crate::features::agent::models::AgentUsageEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:session-info")]
pub struct AgentSessionInfoEvt(pub crate::features::agent::models::AgentSessionInfoEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:failed")]
pub struct AgentFailedEvt(pub crate::features::agent::models::AgentFailedEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:status")]
pub struct AgentStatusEvt(pub crate::features::agent::models::AgentStatusEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:stream")]
pub struct AgentStreamEvt(pub crate::features::agent::models::AgentStreamEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:completed")]
pub struct AgentCompletedEvent(pub crate::features::agent::models::AgentResultPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:swarm-updated")]
pub struct AgentSwarmUpdatedEvt(pub crate::features::agent::swarm::SwarmUpdatedEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:swarm-post")]
pub struct AgentSwarmPostEvt(pub crate::features::agent::swarm::SwarmPostEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "agent:swarm-stream")]
pub struct AgentSwarmStreamEvt(pub crate::features::agent::swarm::SwarmStreamEvent);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "catalog:changed")]
pub struct CatalogChangedEvent(
    pub crate::features::paper::catalog::commands::CatalogChangedPayload,
);

/// Bridged from `agentero_core::features::lifecycle` (`paper:imported` / `paper:assets-ready`).
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperFactPayload {
    pub vault_id: String,
    pub paper_id: String,
    /// Vault-relative paper folder. Empty when the emitter only knows the id.
    pub path: String,
    pub timestamp: i64,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "paper:imported")]
pub struct PaperImportedEvent(pub PaperFactPayload);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "paper:assets-ready")]
pub struct PaperAssetsReadyEvent(pub PaperFactPayload);

/// Bridged from `agentero_core::features::lifecycle` (`paper:renamed`).
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "paper:renamed")]
pub struct PaperRenamedEventPayload {
    pub vault_id: String,
    pub old_paper_id: String,
    pub new_paper_id: String,
    pub old_path: String,
    pub new_path: String,
    /// `renamed` | `merged`
    pub outcome: String,
    pub updated_sources: Vec<String>,
    pub timestamp: i64,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "compile:log")]
pub struct CompileLogEvent {
    pub job_id: String,
    pub root_path: String,
    pub line: String,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "compile:finished")]
pub struct CompileFinishedEvent(pub crate::features::compile::types::LatexCompileResult);

/// Real-time LuaLaTeX event payload (`rtex:event`). Defined here so mobile
/// targets also compile the contract while `features::rtex` stays desktop-only.
#[derive(Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RtexEventPayload {
    pub session_id: String,
    /// Specta's built-in `serde_json::Value` shape is inline-recursive and
    /// cannot be expanded by the TS exporter; use the named `Json` union.
    #[specta(type = crate::core::json::Json)]
    pub event: serde_json::Value,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "rtex:event")]
pub struct RtexEventEvt(pub RtexEventPayload);
