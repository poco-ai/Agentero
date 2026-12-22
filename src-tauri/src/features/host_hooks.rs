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

use crate::core::app_handle::{AppHandle, HostHooks};
use crate::features::events_contract::{
    emit_global, JobProgressEvent, LayoutRemoteProgressEvent, PaperAssetsReadyEvent,
    PaperFactPayload, PaperImportedEvent, PaperRenamedEventPayload,
};
use agentero_core::app_handle::HostEvent;
use agentero_core::features::paper::analyze::layout::hosted::CloudProgressPayload;
use agentero_core::features::paper::import::{PreparationPlan, PreparationStep};
use std::path::Path;
use std::sync::Arc;

/// Routes the host callbacks to the desktop runtime: Tauri events for
/// `emit`, JobCenter spawns for the follow-up jobs.
pub struct TauriHostHooks(pub tauri::AppHandle);

impl From<agentero_core::features::lifecycle::PaperEventPayload> for PaperFactPayload {
    fn from(p: agentero_core::features::lifecycle::PaperEventPayload) -> Self {
        Self {
            vault_id: p.vault_id,
            paper_id: p.paper_id,
            path: p.path,
            timestamp: p.timestamp,
        }
    }
}

impl From<CloudProgressPayload> for LayoutRemoteProgressEvent {
    fn from(p: CloudProgressPayload) -> Self {
        Self {
            phase: p.phase,
            extracted_pages: p.extracted_pages,
            total_pages: p.total_pages,
            request_id: p.request_id,
            segment_index: p.segment_index,
            segment_total: p.segment_total,
        }
    }
}

impl HostHooks for TauriHostHooks {
    fn emit(&self, event: HostEvent) {
        match event {
            HostEvent::PaperImported(p) => emit_global(&self.0, &PaperImportedEvent(p.into())),
            HostEvent::PaperAssetsReady(p) => {
                emit_global(&self.0, &PaperAssetsReadyEvent(p.into()))
            }
            HostEvent::PaperRenamed {
                vault_id,
                event,
                timestamp,
            } => emit_global(
                &self.0,
                &PaperRenamedEventPayload {
                    vault_id,
                    timestamp,
                    old_paper_id: event.old_paper_id,
                    new_paper_id: event.new_paper_id,
                    old_path: event.old_path,
                    new_path: event.new_path,
                    outcome: event.outcome,
                    updated_sources: event.updated_sources,
                },
            ),
            HostEvent::LayoutProgress(p) => {
                emit_global(&self.0, &LayoutRemoteProgressEvent::from(p))
            }
            HostEvent::JobProgress(p) => emit_global(&self.0, &JobProgressEvent(p)),
        }
        .unwrap_or_else(|e| log::warn!(target:"agentero::lifecycle","event failed: {e}"));
    }
    fn spawn_parse_body_after_assets(&self, vault: &Path, path_rel: &str, force: bool) {
        crate::features::paper::import::job_runners::spawn_parse_body_after_assets(
            Some(&self.0),
            vault,
            path_rel,
            force,
        );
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
        crate::features::paper::import::job_runners::spawn_recognize_metadata(
            Some(&self.0),
            vault,
            path_rel,
        );
    }

    fn spawn_layout_analysis(&self, vault: &Path, path_rel: &str) {
        crate::features::paper::import::job_runners::spawn_layout_after_import(
            Some(&self.0),
            vault,
            path_rel,
        );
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
                crate::features::paper::import::job_runners::spawn_parse_body_after_assets(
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
                crate::features::paper::import::job_runners::spawn_recognize_metadata(
                    Some(app),
                    vault,
                    &plan.vault_rel,
                );
            }
        }
    }
}
