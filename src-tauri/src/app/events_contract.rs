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

pub use crate::features::events_contract::*;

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

/// The browser has new verification available. No cookie or paper IDs cross IPC.
#[derive(Clone, serde::Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "openreview:verification")]
pub struct OpenReviewVerificationEvent(pub ());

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

/// All desktop events exported into `src/generated/bindings.ts`.
macro_rules! desktop_events {
    ($collect:ident) => {
        $collect![
            crate::app::events_contract::JobOfferEvent,
            crate::app::events_contract::JobChangedEvent,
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
            crate::app::events_contract::OpenReviewVerificationEvent,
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

    #[derive(Default)]
    struct CaptureHooks {
        captured: std::sync::Mutex<Vec<agentero_core::app_handle::HostEvent>>,
    }

    impl agentero_core::app_handle::HostHooks for CaptureHooks {
        fn emit(&self, event: agentero_core::app_handle::HostEvent) {
            self.captured.lock().unwrap().push(event);
        }
    }

    #[test]
    fn core_events_preserve_contract_payloads() {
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

        use agentero_core::app_handle::HostEvent;
        use agentero_core::features::paper::import::download::AssetDownloadProgress;
        app.emit(HostEvent::JobProgress(AssetDownloadProgress {
            task_id: "task-1".into(),
            phase: "import".into(),
            downloaded_bytes: 8,
            total_bytes: Some(32),
            progress: Some(25),
            current_count: Some(1),
            total_count: Some(4),
        }));
        app.emit(HostEvent::LayoutProgress(CloudProgressPayload {
            phase: "extracting".into(),
            extracted_pages: Some(3),
            total_pages: Some(10),
            request_id: Some("req-1".into()),
            segment_index: Some(1),
            segment_total: Some(2),
        }));

        let captured = hooks.captured.lock().expect("hooks lock");
        let [HostEvent::PaperImported(imported), HostEvent::PaperAssetsReady(assets), HostEvent::PaperRenamed { event, .. }, HostEvent::JobProgress(job), HostEvent::LayoutProgress(cloud)] =
            captured.as_slice()
        else {
            panic!("unexpected Core event sequence");
        };
        assert_eq!(
            PaperFactPayload::from(imported.clone()).path,
            "papers/paper-1"
        );
        assert_eq!(PaperFactPayload::from(assets.clone()).paper_id, "paper-1");
        assert_eq!(event.new_paper_id, "new");
        let progress = serde_json::to_value(JobProgressEvent(job.clone())).unwrap();
        assert_eq!(progress["taskId"], "task-1");
        assert_eq!(progress["currentCount"], 1);
        let layout = LayoutRemoteProgressEvent::from(cloud.clone());
        assert_eq!(
            serde_json::to_value(layout).unwrap(),
            serde_json::to_value(cloud).unwrap()
        );
    }
}
