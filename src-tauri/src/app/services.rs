//! Centralized managed-service construction and ordered exit shutdown registry.
//!
//! All Tauri `.manage(...)` state is assembled here so startup registration is
//! visible in one place (including platform-specific state like macOS
//! [`NativeMenuState`](crate::app::menu::NativeMenuState)) and exit teardown
//! runs deterministically once via [`ShutdownRegistry::shutdown_all`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

use crate::core::vault_session::VaultHolders;
use crate::features::agent::{AgentRegistry, AgentRunController};
use crate::features::markdown::wiki::WikiIndexState;
use crate::features::system::settings::AppSettingsStore;
use crate::features::vault::rename::ExternalRenameRepairStore;
#[cfg(not(target_os = "ios"))]
use crate::features::vault::watcher::FsWatchController;
#[cfg(not(target_os = "ios"))]
use crate::integration::connector::ConnectorController;
#[cfg(not(target_os = "ios"))]
use crate::integration::mcp::tunnel::McpTunnelController;
#[cfg(not(target_os = "ios"))]
use crate::integration::mcp::McpController;
#[cfg(not(target_os = "ios"))]
use crate::integration::remote::RemoteRegistry;

type ShutdownHook<T> = (&'static str, Box<dyn FnOnce(&T) + Send>);

/// Ordered, idempotent shutdown hook registry executed once on
/// `RunEvent::Exit | RunEvent::ExitRequested`.
pub struct ShutdownRegistry<T = AppHandle> {
    hooks: Mutex<Vec<ShutdownHook<T>>>,
    ran: AtomicBool,
}

impl<T> Default for ShutdownRegistry<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> ShutdownRegistry<T> {
    pub fn new() -> Self {
        Self {
            hooks: Mutex::new(Vec::new()),
            ran: AtomicBool::new(false),
        }
    }

    pub fn register<F>(&self, name: &'static str, hook: F)
    where
        F: FnOnce(&T) + Send + 'static,
    {
        self.hooks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((name, Box::new(hook)));
    }

    /// Execute all registered shutdown hooks in FIFO order. Subsequent calls
    /// (e.g. `Exit` firing after `ExitRequested`) are a no-op.
    pub fn shutdown_all(&self, app: &T) {
        if self.ran.swap(true, Ordering::SeqCst) {
            return;
        }
        let hooks = std::mem::take(&mut *self.hooks.lock().unwrap_or_else(|e| e.into_inner()));
        for (name, hook) in hooks {
            log::debug!(target: "agentero::lifecycle", "shutdown hook: {name}");
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| hook(app))).is_err() {
                log::error!(target: "agentero::lifecycle", "shutdown hook panicked: {name}");
            }
        }
    }
}

/// Build the default ordered shutdown sequence for the desktop/mobile app.
///
/// Close admission, stop producers, drain workers, flush sync, then release
/// connections and engines that those operations may still need.
fn build_shutdown_registry() -> ShutdownRegistry {
    let registry: ShutdownRegistry = ShutdownRegistry::new();
    registry.register("job_admission", |app| {
        let jobs = app.state::<crate::features::jobs::JobCenter>();
        tauri::async_runtime::block_on(jobs.close_admission());
    });

    #[cfg(not(target_os = "ios"))]
    registry.register("fs_watcher", |app| {
        app.state::<FsWatchController>().stop_all();
    });
    registry.register("sync_schedulers", |app| {
        app.state::<crate::integration::sync::SyncService>()
            .stop_all();
    });
    registry.register("ingest_queue", |app| {
        app.state::<crate::features::paper::ingest::IngestQueue>()
            .cancel_all();
    });

    registry.register("agent_runs", |app| {
        app.state::<AgentRunController>().cancel_all();
    });
    registry.register("agent_warm_pool", |app| {
        app.state::<Arc<crate::features::agent::session::pool::AgentWarmPool>>()
            .shutdown();
    });
    registry.register("agent_query_pool", |app| {
        app.state::<Arc<crate::features::agent::session::query::AgentQueryPool>>()
            .shutdown();
    });
    registry.register("swarm_manager", |app| {
        app.state::<Arc<crate::features::agent::swarm::SwarmManager>>()
            .shutdown();
    });
    registry.register("experiments_pollers", |_app| {
        crate::features::experiments::service::shutdown_all();
    });

    #[cfg(not(target_os = "ios"))]
    registry.register("connector", |app| {
        app.state::<Arc<ConnectorController>>().stop();
    });

    // The MCP HTTP listener and the ChatGPT tunnel child are both desktop-only;
    // stop them here so port 8765/8080 are released when the app quits.
    #[cfg(not(target_os = "ios"))]
    registry.register("mcp_server", |app| {
        app.state::<Arc<McpController>>().stop_server();
    });
    #[cfg(not(target_os = "ios"))]
    registry.register("mcp_tunnel", |app| {
        app.state::<Arc<McpTunnelController>>().stop();
    });

    // Close the mobile relay and client rather than letting sockets die with
    // the process, so paired peers see a clean shutdown.
    registry.register("bridge", |app| {
        let _ = app
            .state::<crate::integration::bridge::BridgeController>()
            .stop();
    });
    registry.register("bridge_client", |app| {
        let _ = app
            .state::<crate::integration::bridge::BridgeClientController>()
            .disconnect();
    });

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    registry.register("workspace_cli", |_app| {
        crate::app::workspace_cli::shutdown_all();
    });
    registry.register("job_center", |app| {
        let job_center = app.state::<crate::features::jobs::JobCenter>().handle();
        tauri::async_runtime::block_on(
            job_center.cancel_all_and_drain(std::time::Duration::from_secs(2)),
        );
    });

    // Best-effort bounded concurrent push across auto-sync vaults after
    // schedulers/watchers and jobs have stopped mutating vault files.
    registry.register("sync_flush_on_exit", |app| {
        app.state::<crate::integration::sync::SyncService>()
            .flush_on_exit(app);
    });

    #[cfg(not(target_os = "ios"))]
    registry.register("remote_registry", |app| {
        let remote = app.state::<Arc<RemoteRegistry>>().inner().clone();
        tauri::async_runtime::block_on(async {
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(3), remote.disconnect_all())
                    .await;
        });
    });

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    registry.register("telemetry", |app| {
        app.state::<Arc<crate::core::telemetry::Telemetry>>()
            .shutdown();
    });
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    registry.register("rtex_sessions", |app| {
        app.state::<crate::features::rtex::RtexSessions>()
            .stop_all();
    });
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    registry.register("terminal_sessions", |_app| {
        crate::features::terminal_session::shutdown_all();
    });

    registry
}

/// Construct and register every managed service + [`ShutdownRegistry`] onto the
/// Tauri builder.
pub fn register_services(
    mut builder: tauri::Builder<tauri::Wry>,
    settings_store: AppSettingsStore,
) -> tauri::Builder<tauri::Wry> {
    let layout_backend = settings_store.layout_backend();
    let layout_remote_concurrency = settings_store.layout_remote_concurrency();
    let import_concurrency = settings_store.batch_import_concurrency();
    let translate_concurrency = settings_store.auto_translate_import_concurrency();
    #[cfg(target_os = "macos")]
    let initial_locale = settings_store
        .get()
        .map(|r| r.settings.locale)
        .unwrap_or_default();

    builder = builder
        .manage(settings_store)
        .manage(crate::features::system::layout::LayoutStore::load())
        .manage(AgentRegistry::load())
        .manage(AgentRunController::new())
        .manage(Arc::new(
            crate::features::agent::session::pool::AgentWarmPool::new(),
        ))
        .manage(Arc::new(
            crate::features::agent::session::query::AgentQueryPool::new(),
        ))
        .manage(crate::features::agent::AgentWarmGate::new())
        .manage(crate::features::agent::PermissionGate::new())
        .manage(crate::features::agent::ElicitationGate::new())
        .manage(crate::features::agent::AskUserGate::new())
        .manage(Arc::new(crate::features::agent::swarm::SwarmManager::load()))
        .manage(crate::integration::bridge::BridgeController::new())
        .manage(crate::integration::bridge::BridgeClientController::new())
        .manage(
            crate::features::jobs::JobCenter::with_layout_backend(
                &layout_backend,
                layout_remote_concurrency,
            )
            .with_import_concurrency(import_concurrency)
            .with_layout_translate_concurrency(translate_concurrency),
        )
        .manage(crate::features::paper::catalog::CapsCache::new())
        .manage(crate::features::paper::ingest::IngestQueue::default())
        .manage(VaultHolders::new())
        .manage(WikiIndexState::new())
        .manage(crate::features::vault::doctor::DoctorDirtyPathsState::default())
        .manage(ExternalRenameRepairStore::new())
        .manage(crate::integration::sync::SyncService::default())
        .manage(crate::app::open_request::PendingVaultOpen::new())
        .manage(crate::app::open_request::PendingUiRequest::new())
        .manage(crate::features::web::html_preview::HtmlPreviewGrants::default())
        .manage(build_shutdown_registry());

    #[cfg(target_os = "macos")]
    {
        builder = builder.manage(crate::app::menu::NativeMenuState::new(initial_locale));
    }

    #[cfg(not(target_os = "ios"))]
    {
        // Remote vault sessions are consumed by features (agent / import /
        // trash) through inversion traits defined in the features themselves;
        // register the registry both concretely (integration commands) and as
        // each trait object (feature commands).
        let remote_registry = Arc::new(RemoteRegistry::new());
        builder = builder
            .manage(FsWatchController::new())
            .manage(Arc::new(ConnectorController::new()))
            .manage(crate::integration::word::WordController::default())
            .manage(Arc::new(McpController::new()))
            .manage(Arc::new(McpTunnelController::new()))
            .manage(remote_registry.clone())
            .manage(remote_registry.clone() as Arc<dyn crate::features::agent::RemoteAgentHosts>)
            .manage(
                remote_registry.clone() as Arc<dyn crate::features::paper::import::RemoteImportOps>
            )
            .manage(
                remote_registry
                    as Arc<dyn crate::features::vault::trash::remote_ops::RemoteTrashOps>,
            );
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder
            .manage(Arc::new(crate::core::telemetry::Telemetry::new()))
            .manage(crate::features::rtex::RtexSessions::new());
    }

    builder
}

pub(crate) fn register_runtime_services(app: &tauri::App) {
    app.manage(crate::features::decision::build_provider(
        app.handle().clone(),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_registry_tracks_hooks_and_runs_once_flag() {
        let registry = ShutdownRegistry::<Mutex<Vec<&str>>>::new();
        registry.register("first", |log| log.lock().unwrap().push("first"));
        registry.register("second", |log| log.lock().unwrap().push("second"));
        let log = Mutex::new(Vec::new());
        registry.shutdown_all(&log);
        registry.shutdown_all(&log);
        assert_eq!(*log.lock().unwrap(), ["first", "second"]);
    }
}
