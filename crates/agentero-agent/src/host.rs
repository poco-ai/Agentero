//! Host and external-provider inversion traits for `agentero-agent`.
//!
//! `agentero-agent` is 100% free of `tauri`/`wry`/`tao`. Every shell capability
//! (window/global event emission, packaged resource dir, desktop usage
//! telemetry, registry steering updates, desktop-app CLI discovery, and
//! built-in providers such as Zhihu) crosses this boundary.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use crate::acp::ask_user::AskUserRequestEvent;
use crate::acp::interaction::{ElicitationRequestEvent, PermissionRequestEvent};
use crate::models::{
    AgentCollaborationEvent, AgentCommandsEvent, AgentEffortEvent, AgentFailedEvent,
    AgentFastModeEvent, AgentModelsEvent, AgentPlanEvent, AgentRegistryState, AgentResultPayload,
    AgentSessionInfoEvent, AgentStatusEvent, AgentStreamEvent, AgentTemplate, AgentToolEvent,
    AgentUsageEvent, WarmResult,
};
use crate::runtime::AgentEventEmitter;
use crate::swarm::{SwarmPostEvent, SwarmStreamEvent, SwarmUpdatedEvent};

/// Typed window-scoped events emitted during an agent turn or warm-up.
///
/// Mapped 1:1 to `events_contract` typed events by the shell's [`AgentHost`].
#[derive(Debug, Clone)]
pub enum AgentWindowEvent {
    Models(AgentModelsEvent),
    Collaboration(AgentCollaborationEvent),
    Effort(AgentEffortEvent),
    FastMode(AgentFastModeEvent),
    Commands(AgentCommandsEvent),
    Tool(AgentToolEvent),
    Plan(AgentPlanEvent),
    Usage(AgentUsageEvent),
    SessionInfo(AgentSessionInfoEvent),
    Failed(AgentFailedEvent),
    Status(AgentStatusEvent),
    Stream(AgentStreamEvent),
    Completed(AgentResultPayload),
    AskUserRequest(AskUserRequestEvent),
    ElicitationRequest(ElicitationRequestEvent),
    PermissionRequest(PermissionRequestEvent),
}

impl AgentWindowEvent {
    /// Terminal events retire the session's window-handoff binding before
    /// routing to the final destination label.
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Completed(_) | Self::Failed(_))
    }
}

/// Progress update for a tool lifecycle operation (install / upgrade /
/// uninstall / Node.js install).
#[derive(Debug, Clone)]
pub struct LifecycleProgressPayload {
    pub task_id: String,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub progress: Option<u8>,
}

/// Typed global events broadcast to all open windows.
#[derive(Debug, Clone)]
pub enum AgentGlobalEvent {
    RegistryChanged,
    LifecycleProgress(LifecycleProgressPayload),
    SwarmUpdated(SwarmUpdatedEvent),
    SwarmPost(SwarmPostEvent),
    SwarmStream(SwarmStreamEvent),
    VaultReviewChanged {
        vault_path: String,
        pending_count: u32,
        touched: Vec<String>,
    },
}

/// Parameters for running a turn on a Host-internal / built-in agent provider
/// (e.g. Zhihu), decoupled from `agentero-agent` via dependency inversion.
pub struct ExternalAgentRunRequest {
    pub events: AgentEventEmitter,
    pub session_id: String,
    pub message_id: String,
    pub agent_id: String,
    pub prompt: String,
    pub sources: Vec<String>,
    pub prompt_only: bool,
    pub resume_session_id: Option<String>,
    pub model_id: Option<String>,
    pub cancellation: tokio::sync::watch::Receiver<bool>,
}

/// Host-internal agent provider (e.g. Zhihu) that handles turns and warm-up
/// without spawning an external ACP process.
#[async_trait::async_trait]
pub trait ExternalAgentProvider: Send + Sync + 'static {
    /// Publish initial model catalog / commands and return the `WarmResult`.
    fn warm(
        &self,
        events: &AgentEventEmitter,
        agent_id: &str,
        model_id: Option<&str>,
    ) -> WarmResult;

    /// Execute one streaming turn, emitting [`AgentWindowEvent`]s through
    /// `request.events`.
    async fn run_once(&self, request: ExternalAgentRunRequest);
}

/// Host-side effects required by the agent runtime, swarm manager, lifecycle
/// installer, and doctor.
pub trait AgentHost: Send + Sync + 'static {
    /// Emit a typed agent event to a specific window label.
    fn emit_window_event(&self, window_label: &str, event: AgentWindowEvent);

    /// Emit a typed global event to all windows.
    fn emit_global_event(&self, event: AgentGlobalEvent);

    /// Resolve the packaged app resource directory (for bundled adapters and
    /// non-macOS CLI sidecars).
    fn resource_dir(&self) -> Option<PathBuf> {
        None
    }

    /// Forward a local `agent.usage` record to desktop telemetry (no-op on
    /// mobile or headless hosts).
    fn capture_usage_telemetry(&self, _event: &agentero_core::usage::UsageRecord) {}

    /// Update `supports_steering` in the managed `AgentRegistry` and broadcast
    /// `RegistryChanged` if it changed.
    fn sync_steering_capability(&self, _agent_id: &str, _supported: bool) {}

    /// Snapshot the current `AgentRegistry` state (used by `SwarmManager` to
    /// refresh allowed agent descriptors between turns).
    fn snapshot_registry(&self) -> Option<AgentRegistryState> {
        None
    }

    /// Resolve a Host-internal / built-in agent provider (e.g. Zhihu) for a
    /// built-in template.
    fn builtin_provider(
        &self,
        _template: &AgentTemplate,
    ) -> Option<Arc<dyn ExternalAgentProvider>> {
        None
    }
}

/// No-op [`AgentHost`] for unit tests and headless contexts.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopAgentHost;

impl AgentHost for NoopAgentHost {
    fn emit_window_event(&self, _window_label: &str, _event: AgentWindowEvent) {}
    fn emit_global_event(&self, _event: AgentGlobalEvent) {}
}

/// Host hook for querying locally installed desktop apps (ChatGPT / Dsh / etc.)
/// that bundle CLI binaries or keep a detection cache invalidated on lifecycle
/// install/uninstall.
pub trait DesktopAppCliResolver: Send + Sync + 'static {
    fn windows_cli_dirs(&self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn linux_cli_dirs(&self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn bundled_cli(&self, _command: &str) -> Option<PathBuf> {
        None
    }
    fn dsh_cli_dir(&self) -> Option<PathBuf> {
        None
    }
    fn invalidate_detect_cache(&self) {}
}

static DESKTOP_APP_CLI_RESOLVER: OnceLock<Arc<dyn DesktopAppCliResolver>> = OnceLock::new();

/// Register the host's [`DesktopAppCliResolver`] once at application startup.
pub fn init_desktop_app_cli_resolver(resolver: Arc<dyn DesktopAppCliResolver>) {
    let _ = DESKTOP_APP_CLI_RESOLVER.set(resolver);
}

#[cfg(windows)]
pub(crate) fn desktop_windows_cli_dirs() -> Vec<PathBuf> {
    DESKTOP_APP_CLI_RESOLVER
        .get()
        .map(|r| r.windows_cli_dirs())
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
pub(crate) fn desktop_linux_cli_dirs() -> Vec<PathBuf> {
    DESKTOP_APP_CLI_RESOLVER
        .get()
        .map(|r| r.linux_cli_dirs())
        .unwrap_or_default()
}

pub(crate) fn desktop_bundled_cli(command: &str) -> Option<PathBuf> {
    DESKTOP_APP_CLI_RESOLVER
        .get()
        .and_then(|r| r.bundled_cli(command))
}

#[cfg(windows)]
pub(crate) fn desktop_dsh_cli_dir() -> Option<PathBuf> {
    DESKTOP_APP_CLI_RESOLVER.get().and_then(|r| r.dsh_cli_dir())
}

pub(crate) fn invalidate_desktop_app_detect_cache() {
    if let Some(r) = DESKTOP_APP_CLI_RESOLVER.get() {
        r.invalidate_detect_cache();
    }
}
