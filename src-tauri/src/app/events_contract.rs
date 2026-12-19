//! Typed event contract (`tauri_specta::Event`): single source of truth for
//! both runtime event emission and TypeScript bindings generation
//! (`src/generated/bindings.ts` `events.*`).
//!
//! Every desktop emit site in `src-tauri/src/` routes through [`emit_global`],
//! [`emit_window`], or [`emit_windows`], so event names and payload shapes are
//! enforced by the Rust compiler.
//!
//! Naming: TS type name = struct name. Where the payload type already owns the
//! natural `XEvent` name (agent ACP payloads), the wrapper is named `XEvt` to
//! keep specta type names unique.
//!
//! Coverage: every event emitted on desktop. iOS-only bridge client events
//! (`bridge:status`, `bridge:progress`, `bridge:pair-pending` and the
//! dynamically re-emitted forwarded agent events in
//! `integration::bridge::client`) are intentionally excluded — they exist only
//! in the iOS branch, mirroring the command exclusion in `bindings_test.rs`.
//!
//! All byte/count progress uses `AssetDownloadProgress`. Host emitters route
//! through `features::jobs::emit_job_progress`; core emitters route through
//! `TauriHostHooks::emit`.

/// Emit a typed event globally to all windows.
pub fn emit_global<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    event: &E,
) -> tauri::Result<()> {
    let res = event.emit(app);
    if let Err(ref err) = res {
        log::debug!(
            target: "agentero::events",
            "emit_global `{}` failed: {err}",
            E::NAME
        );
    }
    res
}

/// Emit a typed event to a single webview window by label.
pub fn emit_window<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    label: &str,
    event: &E,
) -> tauri::Result<()> {
    let res = event.emit_to(app, tauri::EventTarget::webview_window(label));
    if let Err(ref err) = res {
        log::debug!(
            target: "agentero::events",
            "emit_window `{}` -> `{label}` failed: {err}",
            E::NAME
        );
    }
    res
}

/// Emit a typed event to a list of webview windows by label.
/// Returns `Ok(())` when at least one window received the event (or the list is
/// empty); otherwise returns the last delivery error.
pub fn emit_windows<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    labels: impl IntoIterator<Item = String>,
    event: &E,
) -> Result<(), String> {
    let mut had_any = false;
    let mut delivered = false;
    let mut last_error = None;
    for label in labels {
        had_any = true;
        match emit_window(app, &label, event) {
            Ok(()) => delivered = true,
            Err(error) => last_error = Some(error.to_string()),
        }
    }
    if !had_any || delivered {
        Ok(())
    } else {
        Err(last_error.unwrap_or_else(|| format!("failed to emit `{}`", E::NAME)))
    }
}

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

/// Desktop bridge host online flag (`bridge:host-status`, payload `bool`).
#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "bridge:host-status")]
pub struct BridgeHostStatusEvent(pub bool);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "bridge:pair-request")]
pub struct BridgePairRequestEvent(pub crate::integration::bridge::PairingRequest);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "connector:status")]
pub struct ConnectorStatusEvent(pub crate::integration::connector::ConnectorStatus);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "word:changed")]
pub struct WordChangedEvent(pub ());

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "connector:item-saved")]
pub struct ConnectorItemSavedEvent(pub crate::integration::connector::ConnectorItemSaved);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "connector:progress")]
pub struct ConnectorProgressEvent(pub crate::integration::connector::ConnectorProgress);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "connector:error")]
pub struct ConnectorErrorEvent {
    pub vault_path: Option<String>,
    pub message: String,
    pub session_id: Option<String>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "cookie-import:progress")]
pub struct CookieImportProgressEvent {
    pub id: String,
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "cookie-import:finished")]
pub struct CookieImportFinishedEvent {
    pub id: String,
    pub error: Option<String>,
    pub cancelled: bool,
    pub imported: usize,
    pub skipped: usize,
    pub failed: usize,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "mcp:status")]
pub struct McpStatusEvent(pub crate::integration::mcp::McpStatus);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "mcp:tunnel-status")]
pub struct McpTunnelStatusEvent(pub crate::integration::mcp::tunnel::McpTunnelStatus);

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "sync:state")]
pub struct SyncStateEvent {
    pub vault_path: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "sync:progress")]
pub struct SyncProgressEvent {
    pub vault_path: String,
    pub phase: String,
    pub current: usize,
    pub total: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_per_sec: Option<u64>,
}

#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
#[tauri_specta(event_name = "sync:mirror")]
pub struct SyncMirrorEvent {
    pub vault_path: String,
    /// Zero-based position in the vault's mirror list.
    pub index: usize,
    pub identity: String,
    pub backend: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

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

/// All desktop events exported into `src/generated/bindings.ts`.
macro_rules! desktop_events {
    ($collect:ident) => {
        $collect![
            crate::app::events_contract::JobOfferEvent,
            crate::app::events_contract::JobChangedEvent,
            crate::app::events_contract::LabRunUpdatedEvent,
            crate::app::events_contract::LabWakeupEvent,
            crate::app::events_contract::JobCompletedEvent,
            crate::app::events_contract::JobFailedEvent,
            crate::app::events_contract::MenuInvokedEvent,
            crate::app::events_contract::VaultOpenRequestEvent,
            crate::app::events_contract::UiRequestEvent,
            crate::app::events_contract::WorkspaceCliRequestEvent,
            crate::app::events_contract::VaultOpenErrorEvent,
            crate::app::events_contract::WindowClosedEvent,
            crate::app::events_contract::VaultFileChangedEvent,
            crate::app::events_contract::VaultReviewChangedEvent,
            crate::app::events_contract::SettingsChangedEvent,
            crate::app::events_contract::LayoutChromeChangedEvent,
            crate::app::events_contract::SettingsSectionRequestedEvent,
            crate::app::events_contract::SettingsVaultRequestedEvent,
            crate::app::events_contract::JobProgressEvent,
            crate::app::events_contract::LayoutRemoteProgressEvent,
            crate::app::events_contract::AgentLifecycleProgressEvent,
            crate::app::events_contract::AgentRegistryChangedEvent,
            crate::app::events_contract::AskUserRequestEvt,
            crate::app::events_contract::ElicitationRequestEvt,
            crate::app::events_contract::PermissionRequestEvt,
            crate::app::events_contract::AgentModelsEvt,
            crate::app::events_contract::AgentCollaborationEvt,
            crate::app::events_contract::AgentEffortEvt,
            crate::app::events_contract::AgentFastModeEvt,
            crate::app::events_contract::AgentCommandsEvt,
            crate::app::events_contract::AgentToolEvt,
            crate::app::events_contract::AgentPlanEvt,
            crate::app::events_contract::AgentUsageEvt,
            crate::app::events_contract::AgentSessionInfoEvt,
            crate::app::events_contract::AgentFailedEvt,
            crate::app::events_contract::AgentStatusEvt,
            crate::app::events_contract::AgentStreamEvt,
            crate::app::events_contract::AgentCompletedEvent,
            crate::app::events_contract::AgentSwarmUpdatedEvt,
            crate::app::events_contract::AgentSwarmPostEvt,
            crate::app::events_contract::AgentSwarmStreamEvt,
            crate::app::events_contract::BridgeHostStatusEvent,
            crate::app::events_contract::BridgePairRequestEvent,
            crate::app::events_contract::ConnectorStatusEvent,
            crate::app::events_contract::WordChangedEvent,
            crate::app::events_contract::ConnectorItemSavedEvent,
            crate::app::events_contract::ConnectorProgressEvent,
            crate::app::events_contract::ConnectorErrorEvent,
            crate::app::events_contract::CookieImportProgressEvent,
            crate::app::events_contract::CookieImportFinishedEvent,
            crate::app::events_contract::McpStatusEvent,
            crate::app::events_contract::McpTunnelStatusEvent,
            crate::app::events_contract::SyncStateEvent,
            crate::app::events_contract::SyncProgressEvent,
            crate::app::events_contract::SyncMirrorEvent,
            crate::app::events_contract::CatalogChangedEvent,
            crate::app::events_contract::PaperImportedEvent,
            crate::app::events_contract::PaperAssetsReadyEvent,
            crate::app::events_contract::PaperRenamedEventPayload,
            crate::app::events_contract::CompileLogEvent,
            crate::app::events_contract::CompileFinishedEvent,
            crate::app::events_contract::RtexEventEvt,
        ]
    };
}
pub(crate) use desktop_events;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::path::Path;
    use tauri_specta::Event as _;

    fn registered_event_names() -> BTreeSet<String> {
        macro_rules! names {
            ($($event:path),+ $(,)?) => {
                [$(<$event as tauri_specta::Event>::NAME),+]
            }
        }
        let names = desktop_events!(names);
        let set: BTreeSet<String> = names.iter().map(|n| (*n).to_string()).collect();
        assert_eq!(set.len(), names.len(), "duplicate NAME in desktop_events!");
        set
    }

    #[test]
    fn registered_event_names_are_unique() {
        assert!(!registered_event_names().is_empty());
    }

    #[test]
    fn core_event_constants_match_contract() {
        assert_eq!(
            VaultOpenRequestEvent::NAME,
            agentero_core::features::open_request::EVENT_VAULT_OPEN_REQUEST
        );
        assert_eq!(
            UiRequestEvent::NAME,
            agentero_core::features::open_request::EVENT_UI_REQUEST
        );
        assert_eq!(
            LayoutRemoteProgressEvent::NAME,
            agentero_core::features::paper::analyze::layout::hosted::CLOUD_PROGRESS_EVENT
        );
        assert_eq!(
            PaperImportedEvent::NAME,
            agentero_core::features::lifecycle::PAPER_IMPORTED_EVENT
        );
        assert_eq!(
            PaperAssetsReadyEvent::NAME,
            agentero_core::features::lifecycle::PAPER_ASSETS_READY_EVENT
        );
        assert_eq!(
            PaperRenamedEventPayload::NAME,
            agentero_core::features::lifecycle::PAPER_RENAMED_EVENT
        );
        assert_eq!(
            McpStatusEvent::NAME,
            crate::integration::mcp::MCP_STATUS_EVENT
        );
    }

    /// Guard: no file under `src-tauri/src/` (outside `events_contract.rs`,
    /// `bindings_test.rs`, and iOS-only `integration/bridge/client.rs`) may
    /// bypass the compile-time typed event helpers with raw Tauri `.emit(...)`
    /// / `.emit_to(...)` / `.emit_str(...)` calls or `tauri::Emitter`.
    #[test]
    fn no_raw_tauri_emit_calls_in_host() {
        let host_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let excluded = [
            "app/events_contract.rs",
            "app/bindings_test.rs",
            "integration/bridge/client.rs",
        ];
        let forbidden_methods = [
            ".emit(\"",
            ".emit_to(",
            ".emit_all(",
            ".emit_filter(",
            ".emit_str(",
            ".emit_str_to(",
            ".emit_str_filter(",
        ];
        let mut violations = Vec::new();
        let mut scanned = 0usize;

        for entry in walkdir::WalkDir::new(&host_root)
            .into_iter()
            .filter_map(Result::ok)
        {
            let path = entry.path();
            if !path.is_file() || path.extension().is_none_or(|e| e != "rs") {
                continue;
            }
            let rel = path
                .strip_prefix(&host_root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if excluded.contains(&rel.as_str()) {
                continue;
            }
            scanned += 1;
            let src = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {rel}: {e}"));
            let stripped = strip_comments(&src);
            if has_tauri_emitter_import(&stripped) {
                violations.push(format!("{rel}: imports tauri::Emitter"));
            }
            for (line_idx, line) in stripped.lines().enumerate() {
                let line_no = line_idx + 1;
                for method in forbidden_methods {
                    if line.contains(method) {
                        violations.push(format!("{rel}:{line_no}: raw `{method}`"));
                    }
                }
            }
        }

        assert!(scanned > 50, "source walk found too few files ({scanned})");
        assert!(
            violations.is_empty(),
            "raw Tauri emit calls found outside events_contract.rs — use events_contract::emit_global/emit_window instead:\n  {}",
            violations.join("\n  ")
        );
    }

    fn has_tauri_emitter_import(stripped: &str) -> bool {
        if stripped.contains("tauri::Emitter") {
            return true;
        }
        // Catch both single-line and multiline `use tauri::{ ... Emitter ... };`.
        let mut cursor = stripped;
        while let Some(pos) = cursor.find("use tauri::{") {
            let rest = &cursor[pos..];
            let end = rest.find(';').unwrap_or(rest.len());
            if rest[..end].contains("Emitter") {
                return true;
            }
            cursor = &rest[end..];
        }
        false
    }

    /// Guard Rust internal layering rules codified in AGENTS.md:
    /// - `src-tauri/src/core/**` must never import `crate::features`, `crate::app`, or `crate::integration`.
    /// - `src-tauri/src/features/**` must never import `crate::integration`.
    #[test]
    fn rust_layering_boundaries_enforced() {
        let host_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut violations = Vec::new();

        for entry in walkdir::WalkDir::new(&host_root)
            .into_iter()
            .filter_map(Result::ok)
        {
            let path = entry.path();
            if !path.is_file() || path.extension().is_none_or(|e| e != "rs") {
                continue;
            }
            let rel = path
                .strip_prefix(&host_root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            let forbidden: &[&str] = if rel.starts_with("core/") {
                &["crate::features", "crate::app", "crate::integration"]
            } else if rel.starts_with("features/") {
                &["crate::integration"]
            } else {
                continue;
            };
            let src = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {rel}: {e}"));
            let stripped = strip_comments(&src);
            for (line_idx, line) in stripped.lines().enumerate() {
                for pat in forbidden {
                    if line.contains(pat) {
                        violations.push(format!("{rel}:{}: forbidden `{pat}`", line_idx + 1));
                    }
                }
            }
        }

        assert!(
            violations.is_empty(),
            "Rust internal layering violations found:\n  {}",
            violations.join("\n  ")
        );
    }

    fn strip_comments(src: &str) -> String {
        let mut out = String::with_capacity(src.len());
        let mut in_block = 0usize;
        for line in src.lines() {
            let bytes = line.as_bytes();
            let mut i = 0;
            let mut in_str = false;
            while i < bytes.len() {
                if in_block > 0 {
                    if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        in_block += 1;
                        i += 2;
                    } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        in_block -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                if in_str {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        out.push(bytes[i] as char);
                        out.push(bytes[i + 1] as char);
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        in_str = false;
                    }
                    out.push(bytes[i] as char);
                    i += 1;
                    continue;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                    break;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    in_block += 1;
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    in_str = true;
                }
                out.push(bytes[i] as char);
                i += 1;
            }
            out.push('\n');
        }
        out
    }

    #[derive(Default)]
    struct CaptureHooks {
        captured: std::sync::Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl agentero_core::app_handle::HostHooks for CaptureHooks {
        fn emit(&self, event: &str, payload: serde_json::Value) {
            self.captured
                .lock()
                .expect("hooks lock")
                .push((event.to_string(), payload));
        }
    }

    #[test]
    fn core_emitted_payloads_deserialize_into_contract_types() {
        use agentero_core::features::lifecycle::{
            emit_paper_assets_ready, emit_paper_imported, emit_paper_renamed, PaperRenamedEvent,
        };
        use agentero_core::features::paper::analyze::layout::hosted::CloudProgressPayload;

        let hooks = std::sync::Arc::new(CaptureHooks::default());
        let app = agentero_core::app_handle::AppHandle::with_hooks(hooks.clone());
        emit_paper_imported(
            Some(&app),
            Path::new("/tmp/vault"),
            "paper-1",
            "papers/paper-1",
        );
        emit_paper_assets_ready(
            Some(&app),
            Path::new("/tmp/vault"),
            "paper-1",
            "papers/paper-1",
        );
        emit_paper_renamed(
            Some(&app),
            Path::new("/tmp/vault"),
            PaperRenamedEvent {
                old_paper_id: "old".into(),
                new_paper_id: "new".into(),
                old_path: "papers/old".into(),
                new_path: "papers/new".into(),
                outcome: "renamed".into(),
                updated_sources: vec!["papers/new/NOTES.md".into()],
            },
        );

        let captured = hooks.captured.lock().expect("hooks lock");
        assert_eq!(captured.len(), 3);
        assert_eq!(captured[0].0, PaperImportedEvent::NAME);
        let _: PaperFactPayload = serde_json::from_value(captured[0].1.clone()).unwrap();
        assert_eq!(captured[1].0, PaperAssetsReadyEvent::NAME);
        let _: PaperFactPayload = serde_json::from_value(captured[1].1.clone()).unwrap();
        assert_eq!(captured[2].0, PaperRenamedEventPayload::NAME);
        let _: PaperRenamedEventPayload = serde_json::from_value(captured[2].1.clone()).unwrap();

        let cloud = serde_json::to_value(CloudProgressPayload {
            phase: "extracting".into(),
            extracted_pages: Some(3),
            total_pages: Some(10),
            request_id: Some("req-1".into()),
            segment_index: Some(1),
            segment_total: Some(2),
        })
        .unwrap();
        let _: LayoutRemoteProgressEvent = serde_json::from_value(cloud).unwrap();
    }
}
