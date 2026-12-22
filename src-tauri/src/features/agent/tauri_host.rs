//! Tauri shell adapter for `agentero-agent`.
//!
//! Maps `agentero_agent::host::{AgentHost, AgentWindowEvent, AgentGlobalEvent,
//! DesktopAppCliResolver}` onto Tauri's `AppHandle`, `events_contract` typed
//! emitters, desktop telemetry, `AgentRegistry`, `desktop_apps`, and built-in
//! providers (Zhihu).

use std::path::PathBuf;
use std::sync::Arc;

use agentero_agent::host::{
    AgentGlobalEvent, AgentHost, AgentWindowEvent, DesktopAppCliResolver, ExternalAgentProvider,
};
use agentero_agent::models::{AgentRegistryState, AgentTemplate};
use agentero_agent::AgentRegistry;
use tauri::{AppHandle, Manager};

use crate::features::events_contract;

/// Tauri-backed [`AgentHost`] implementation.
#[derive(Clone)]
pub struct TauriAgentHost {
    app: AppHandle,
}

impl TauriAgentHost {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    pub fn shared(app: AppHandle) -> Arc<dyn AgentHost> {
        Arc::new(Self::new(app))
    }
}

impl AgentHost for TauriAgentHost {
    fn emit_window_event(&self, window_label: &str, event: AgentWindowEvent) {
        match event {
            AgentWindowEvent::Models(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentModelsEvt(ev),
                );
            }
            AgentWindowEvent::Collaboration(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentCollaborationEvt(ev),
                );
            }
            AgentWindowEvent::Effort(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentEffortEvt(ev),
                );
            }
            AgentWindowEvent::FastMode(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentFastModeEvt(ev),
                );
            }
            AgentWindowEvent::Commands(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentCommandsEvt(ev),
                );
            }
            AgentWindowEvent::Tool(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentToolEvt(ev),
                );
            }
            AgentWindowEvent::Plan(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentPlanEvt(ev),
                );
            }
            AgentWindowEvent::Usage(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentUsageEvt(ev),
                );
            }
            AgentWindowEvent::SessionInfo(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentSessionInfoEvt(ev),
                );
            }
            AgentWindowEvent::Failed(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentFailedEvt(ev),
                );
            }
            AgentWindowEvent::Status(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentStatusEvt(ev),
                );
            }
            AgentWindowEvent::Stream(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentStreamEvt(ev),
                );
            }
            AgentWindowEvent::Completed(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AgentCompletedEvent(ev),
                );
            }
            AgentWindowEvent::AskUserRequest(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::AskUserRequestEvt(ev),
                );
            }
            AgentWindowEvent::ElicitationRequest(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::ElicitationRequestEvt(ev),
                );
            }
            AgentWindowEvent::PermissionRequest(ev) => {
                let _ = events_contract::emit_window(
                    &self.app,
                    window_label,
                    &events_contract::PermissionRequestEvt(ev),
                );
            }
        }
    }

    fn emit_global_event(&self, event: AgentGlobalEvent) {
        match event {
            AgentGlobalEvent::RegistryChanged => {
                let _ = events_contract::emit_global(
                    &self.app,
                    &events_contract::AgentRegistryChangedEvent {},
                );
            }
            AgentGlobalEvent::LifecycleProgress(p) => {
                let _ = events_contract::emit_global(
                    &self.app,
                    &events_contract::AgentLifecycleProgressEvent {
                        task_id: p.task_id,
                        phase: p.phase,
                        downloaded_bytes: p.downloaded_bytes,
                        total_bytes: p.total_bytes,
                        progress: p.progress,
                    },
                );
            }
            AgentGlobalEvent::SwarmUpdated(ev) => {
                let _ = events_contract::emit_global(
                    &self.app,
                    &events_contract::AgentSwarmUpdatedEvt(ev),
                );
            }
            AgentGlobalEvent::SwarmPost(ev) => {
                let _ = events_contract::emit_global(
                    &self.app,
                    &events_contract::AgentSwarmPostEvt(ev),
                );
            }
            AgentGlobalEvent::SwarmStream(ev) => {
                let _ = events_contract::emit_global(
                    &self.app,
                    &events_contract::AgentSwarmStreamEvt(ev),
                );
            }
            AgentGlobalEvent::VaultReviewChanged {
                vault_path,
                pending_count,
                touched,
            } => {
                crate::features::vault::review::commands::emit_review_changed(
                    &self.app,
                    &vault_path,
                    pending_count,
                    touched,
                );
            }
        }
    }

    fn resource_dir(&self) -> Option<PathBuf> {
        self.app.path().resource_dir().ok()
    }

    fn capture_usage_telemetry(&self, event: &agentero_core::usage::UsageRecord) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use agentero_core::usage::telemetry_projection;

            let Some(telemetry) = self
                .app
                .try_state::<std::sync::Arc<crate::core::telemetry::Telemetry>>()
            else {
                return;
            };
            if let Some(projection) = telemetry_projection(event) {
                telemetry.capture_activity(std::slice::from_ref(&projection));
            }
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let _ = event;
    }

    fn sync_steering_capability(&self, agent_id: &str, supported: bool) {
        if let Some(reg) = self.app.try_state::<AgentRegistry>() {
            if reg
                .set_supports_steering(agent_id, supported)
                .unwrap_or(false)
            {
                self.emit_global_event(AgentGlobalEvent::RegistryChanged);
            }
        }
    }

    fn snapshot_registry(&self) -> Option<AgentRegistryState> {
        self.app
            .try_state::<AgentRegistry>()
            .and_then(|reg| reg.snapshot().ok())
    }

    fn builtin_provider(&self, template: &AgentTemplate) -> Option<Arc<dyn ExternalAgentProvider>> {
        match template {
            AgentTemplate::Zhihu => Some(Arc::new(
                crate::features::zhihu::ZhihuAgentProvider::new(self.app.clone()),
            )),
            _ => None,
        }
    }
}

/// Bridges `crate::features::system::desktop_apps` into `agentero-agent`
/// discovery and lifecycle cache invalidation.
pub struct TauriDesktopAppCliResolver;

impl DesktopAppCliResolver for TauriDesktopAppCliResolver {
    fn windows_cli_dirs(&self) -> Vec<PathBuf> {
        #[cfg(windows)]
        {
            crate::features::system::desktop_apps::windows_cli_dirs()
        }
        #[cfg(not(windows))]
        {
            Vec::new()
        }
    }

    fn linux_cli_dirs(&self) -> Vec<PathBuf> {
        #[cfg(target_os = "linux")]
        {
            crate::features::system::desktop_apps::linux_cli_dirs()
        }
        #[cfg(not(target_os = "linux"))]
        {
            Vec::new()
        }
    }

    fn bundled_cli(&self, command: &str) -> Option<PathBuf> {
        crate::features::system::desktop_apps::bundled_cli(command)
    }

    fn dsh_cli_dir(&self) -> Option<PathBuf> {
        #[cfg(windows)]
        {
            crate::features::system::desktop_apps::dsh_cli_dir()
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    fn invalidate_detect_cache(&self) {
        crate::features::system::desktop_apps::invalidate_detect_cache();
    }
}
