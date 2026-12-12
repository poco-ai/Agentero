//! Typed IPC contract (tauri-specta): keeps `src/lib/core/bindings.ts` in
//! sync with the Rust command signatures.
//!
//! Coverage: every command registered for desktop in `app::handlers`
//! is collected here. Desktop events are declared in `app::events_contract`.
//! The iOS-only bridge client commands and client
//! events (`bridge:status` / `bridge:progress` / `bridge:pair-pending`) are
//! intentionally excluded: they are registered/emitted only in the iOS branch
//! of `attach_handlers` / `integration::bridge::client`, and their
//! `bridge_status` collides by command name with the desktop host
//! `bridge_status`.
//!
//! By default this only verifies the committed file matches the Rust
//! signatures without overwriting it, so `cargo test` does not dirty the
//! working tree. To regenerate, run:
//! `AGENTERO_UPDATE_BINDINGS=1 cargo test -p agentero export_typescript_bindings`

use std::path::Path;

#[cfg_attr(test, test)]
pub(crate) fn export_typescript_bindings() {
    let builder = tauri_specta::Builder::<tauri::Wry>::new()
        .error_handling(tauri_specta::ErrorHandlingMode::Result)
        .commands(super::handlers::desktop_bindings())
        // Desktop event surface (see `app::events_contract`): emit sites keep
        // using `app.emit("<literal>", payload)`; the wrappers/mirrors there
        // carry `event_name` matching each literal so `events.*` in
        // bindings.ts listens on the same wire names.
        .events(tauri_specta::collect_events![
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
            crate::features::compile::types::LatexCompileResult,
            crate::app::events_contract::RtexEventEvt,
        ])
        // Tauri IPC serializes `i64`/`u64`/`usize` through serde_json as JSON
        // numbers, which the frontend already parses as JS `number` via the
        // untyped `invokeApi` path. Emitting TS `number` mirrors that existing
        // runtime behavior (values stay well under 2^53 in practice).
        .dangerously_cast_bigints_to_number();

    let out_path = Path::new("../src/lib/core/bindings.ts");
    let update = std::env::var("AGENTERO_UPDATE_BINDINGS").is_ok();

    let settings_path = Path::new("../src/lib/settings/host-defaults.ts");
    let defaults = crate::features::system::settings::frontend_settings();
    let settings = format!(
        "// Generated by export_typescript_bindings. Do not edit.\nexport const HOST_SETTINGS = {} as const;\n",
        serde_json::to_string_pretty(&defaults).unwrap()
    );
    if update {
        std::fs::write(settings_path, settings).expect("export settings defaults");
        builder
            .export(specta_typescript::Typescript::default(), out_path)
            .expect("export typescript bindings");
        let bindings = std::fs::read_to_string(out_path).expect("read generated bindings");
        let trimmed = bindings
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(out_path, format!("{trimmed}\n")).expect("write bindings");
        return;
    }
    assert_eq!(
        settings,
        std::fs::read_to_string(settings_path)
            .expect("read settings defaults")
            .replace("\r\n", "\n"),
        "host-defaults.ts is out of sync with Rust settings"
    );
    let temp_dir = std::env::temp_dir().join(format!("agentero-bindings-{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir).expect("create temp dir");
    let temp_path = temp_dir.join("bindings.ts");
    builder
        .export(specta_typescript::Typescript::default(), &temp_path)
        .expect("export typescript bindings to temp");

    let expected = std::fs::read_to_string(&temp_path).expect("read temp bindings");
    let actual = std::fs::read_to_string(out_path).expect("read committed bindings");
    let _ = std::fs::remove_dir_all(&temp_dir);

    fn normalize(s: &str) -> String {
        s.chars()
            .filter(|c| !c.is_whitespace())
            .map(|c| if c == ';' { ',' } else { c })
            .collect()
    }

    assert_eq!(
        normalize(&expected),
        normalize(&actual),
        "bindings.ts is out of sync with Rust command signatures; rerun with AGENTERO_UPDATE_BINDINGS=1"
    );
}
