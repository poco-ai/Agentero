//! Desktop [`HostHooks`] implementation: routes the tauri-free host
//! callbacks from `agentero_core::app_handle` to the desktop runtime —
//! Tauri events for `emit`, JobCenter spawns for callers that still
//! schedule directly (auto-ingest, Connector standalone recognition).
//!
//! Paper commit and asset download do not call those spawn hooks. They
//! return a [`PreparationPlan`]; [`enqueue_preparation_plan`] puts the same
//! jobs on the JobCenter.
//!
//! Lives in `features/` (not `core/`) because it depends on
//! `features::jobs` / `features::paper::analyze::refs`; `crate::core::app_handle` only
//! re-exports the tauri-free bridge types.

use crate::app::events_contract::{
    emit_global, JobProgressEvent, LayoutRemoteProgressEvent, PaperAssetsReadyEvent,
    PaperFactPayload, PaperImportedEvent, PaperRenamedEventPayload,
};
use crate::core::app_handle::{AppHandle, HostHooks};
use agentero_core::features::paper::import::{PreparationPlan, PreparationStep};
use std::path::Path;
use std::sync::Arc;
use tauri_specta::Event as _;

/// Routes the host callbacks to the desktop runtime: Tauri events for
/// `emit`, JobCenter spawns for the follow-up jobs.
pub struct TauriHostHooks(pub tauri::AppHandle);

impl HostHooks for TauriHostHooks {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        let result = match event {
            PaperImportedEvent::NAME => serde_json::from_value::<PaperFactPayload>(payload)
                .map_err(|e| e.to_string())
                .and_then(|p| {
                    emit_global(&self.0, &PaperImportedEvent(p)).map_err(|e| e.to_string())
                }),
            PaperAssetsReadyEvent::NAME => serde_json::from_value::<PaperFactPayload>(payload)
                .map_err(|e| e.to_string())
                .and_then(|p| {
                    emit_global(&self.0, &PaperAssetsReadyEvent(p)).map_err(|e| e.to_string())
                }),
            PaperRenamedEventPayload::NAME => {
                serde_json::from_value::<PaperRenamedEventPayload>(payload)
                    .map_err(|e| e.to_string())
                    .and_then(|p| emit_global(&self.0, &p).map_err(|e| e.to_string()))
            }
            LayoutRemoteProgressEvent::NAME => {
                serde_json::from_value::<LayoutRemoteProgressEvent>(payload)
                    .map_err(|e| e.to_string())
                    .and_then(|p| emit_global(&self.0, &p).map_err(|e| e.to_string()))
            }
            JobProgressEvent::NAME => serde_json::from_value::<
                agentero_core::features::paper::import::download::AssetDownloadProgress,
            >(payload)
            .map_err(|e| e.to_string())
            .and_then(|p| emit_global(&self.0, &JobProgressEvent(p)).map_err(|e| e.to_string())),
            other => {
                log::warn!(
                    target: "agentero::lifecycle",
                    "unregistered core event `{other}` dropped by TauriHostHooks"
                );
                return;
            }
        };
        if let Err(e) = result {
            log::warn!(target: "agentero::lifecycle", "emit {event} failed: {e}");
        }
    }
    fn spawn_parse_body_after_assets(&self, vault: &Path, path_rel: &str, force: bool) {
        crate::features::jobs::spawn_parse_body_after_assets(Some(&self.0), vault, path_rel, force);
    }
    fn spawn_parse_after_import(&self, vault: &Path, path_rel: &str) -> bool {
        crate::features::paper::analyze::refs::spawn_parse_after_import(
            Some(&self.0),
            vault,
            path_rel,
        );
        true
    }
    fn spawn_recognize_metadata(&self, vault: &Path, path_rel: &str) {
        crate::features::jobs::spawn_recognize_metadata(Some(&self.0), vault, path_rel);
    }

    fn spawn_layout_analysis(&self, vault: &Path, path_rel: &str) {
        crate::features::jobs::spawn_layout_after_import(Some(&self.0), vault, path_rel);
    }
}

/// Wrap a desktop handle for the migrated (tauri-free) service APIs.
pub fn wrap(app: &tauri::AppHandle) -> AppHandle {
    AppHandle::with_hooks(Arc::new(TauriHostHooks(app.clone())))
}

/// Enqueue the jobs a commit or download used to start through [`HostHooks`].
///
/// Same JobCenter helpers and the same `force` flag carried on each
/// `ParseBody` step. An empty plan does nothing.
pub fn enqueue_preparation_plan(app: &tauri::AppHandle, vault: &Path, plan: &PreparationPlan) {
    for step in &plan.steps {
        match step {
            PreparationStep::ParseBody { force } => {
                crate::features::jobs::spawn_parse_body_after_assets(
                    Some(app),
                    vault,
                    &plan.vault_rel,
                    *force,
                );
            }
            PreparationStep::ParseRefs => {
                crate::features::paper::analyze::refs::spawn_parse_after_import(
                    Some(app),
                    vault,
                    &plan.vault_rel,
                );
            }
            PreparationStep::RecognizeMetadata => {
                crate::features::jobs::spawn_recognize_metadata(Some(app), vault, &plan.vault_rel);
            }
        }
    }
}
