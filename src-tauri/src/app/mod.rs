//! Application assembly: plugins, managed state, setup, and event wiring.

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod account;
#[cfg(any(test, feature = "bindings-export"))]
pub(crate) mod bindings_test;
pub(crate) mod command_util;
pub(crate) mod events_contract;
mod handlers;
mod logging;
pub mod menu;
mod sidebar_browser;
pub mod vault_session;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) mod workspace_cli;

#[cfg(not(target_os = "ios"))]
pub mod finder_service;
pub use crate::features::open_request;
#[cfg(not(target_os = "ios"))]
pub mod open_with;
#[cfg(not(target_os = "ios"))]
pub mod terminal;
#[cfg(not(target_os = "ios"))]
pub mod window;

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
// Used on every platform: the exit handler shuts down the agent warm pool.
use std::sync::Arc;
use tauri::Manager;

/// WKWebView shows the macOS press-and-hold accent popover when a key is
/// held, which suppresses key repeat and swallows keys typed while it is
/// open. Terminals need repeat, not diacritics. Release bundles set this in
/// Info.plist; `tauri dev` runs a bare executable without one, so register the
/// default before any webview is created.
#[cfg(target_os = "macos")]
fn disable_press_and_hold() {
    use objc2_foundation::{NSString, NSUserDefaults};
    let defaults = NSUserDefaults::standardUserDefaults();
    defaults.setBool_forKey(false, &NSString::from_str("ApplePressAndHoldEnabled"));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    disable_press_and_hold();
    // Both ring and aws-lc-rs backends exist in the dependency tree; rustls
    // panics at connect time unless a process-wide default is installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let mut builder = tauri::Builder::default();
    if let Some(script) = agentero_core::perf::init_script() {
        builder = builder.append_invoke_initialization_script(script);
    }

    // Single-instance must be the first plugin so second-instance argv (deep
    // links on Windows/Linux) is forwarded before other plugins run.
    // Perf runs skip it so a measurement process does not attach to the
    // already-open app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if !agentero_core::perf::enabled() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            crate::app::open_request::handle_argv_urls(app, &argv);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }));
    }

    #[cfg(windows)]
    {
        builder = builder.plugin(window::pinch_zoom::init());
    }

    builder = builder
        .register_asynchronous_uri_scheme_protocol("agentero-arxiv", |_ctx, request, responder| {
            crate::features::paper::discovery::proxy::arxiv::handle(request, responder);
        })
        .register_asynchronous_uri_scheme_protocol("agentero-model", |_ctx, request, responder| {
            crate::features::paper::analyze::layout::model_assets::handle_model_uri(
                request, responder,
            );
        })
        .register_asynchronous_uri_scheme_protocol(
            "agentero-coolpapers",
            |_ctx, request, responder| {
                crate::features::paper::discovery::coolpapers::proxy::handle(request, responder);
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            "agentero-modelscope",
            |_ctx, request, responder| {
                crate::features::paper::discovery::proxy::modelscope::handle(request, responder);
            },
        )
        .register_asynchronous_uri_scheme_protocol("agentero-pwc", |_ctx, request, responder| {
            crate::features::paper::discovery::proxy::pwc::handle(request, responder);
        })
        .register_asynchronous_uri_scheme_protocol("agentero-web", |_ctx, request, responder| {
            crate::features::web::proxy::handle(request, responder);
        })
        .register_asynchronous_uri_scheme_protocol("agentero-html", |ctx, request, responder| {
            crate::features::web::html_preview::handle(
                ctx.app_handle().clone(),
                request,
                responder,
            );
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(logging::build_log_plugin().build());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder
            .plugin(account::plugin())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_notification::init())
            // Main window and singleton settings/feature windows remember size
            // and position; `doc-*`, `agentero-*`, and auth/verification
            // windows keep their own defaults.
            .plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(
                        tauri_plugin_window_state::StateFlags::SIZE
                            | tauri_plugin_window_state::StateFlags::POSITION
                            | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                    )
                    .with_filter(|label| {
                        matches!(
                            label,
                            "main" | "settings" | "feature-agent" | "feature-annotations"
                        )
                    })
                    .build(),
            );
    }

    let settings_store = AppSettingsStore::load();
    let layout_backend = settings_store.layout_backend();
    let import_concurrency = settings_store.batch_import_concurrency();
    let translate_concurrency = settings_store.auto_translate_import_concurrency();
    builder = builder
        .manage(settings_store)
        .manage(crate::features::system::layout::LayoutStore::load())
        .manage(AgentRegistry::load())
        .manage(AgentRunController::new())
        .manage(std::sync::Arc::new(
            crate::features::agent::session::pool::AgentWarmPool::new(),
        ))
        .manage(std::sync::Arc::new(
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
            crate::features::jobs::JobCenter::with_layout_backend(&layout_backend)
                .with_import_concurrency(import_concurrency)
                .with_layout_translate_concurrency(translate_concurrency),
        )
        .manage(crate::features::paper::catalog::CapsCache::new())
        .manage(crate::app::vault_session::VaultHolders::new())
        .manage(WikiIndexState::new())
        .manage(crate::features::vault::doctor::DoctorDirtyPathsState::default())
        .manage(ExternalRenameRepairStore::new())
        .manage(crate::integration::sync::SyncService::default())
        .manage(crate::app::open_request::PendingVaultOpen::new())
        .manage(crate::app::open_request::PendingUiRequest::new())
        .manage(crate::features::web::html_preview::HtmlPreviewGrants::default());

    #[cfg(not(target_os = "ios"))]
    {
        // Remote vault sessions are consumed by features (agent / import /
        // trash) through inversion traits defined in the features themselves;
        // register the registry both concretely (integration commands) and as
        // each trait object (feature commands).
        let remote_registry = Arc::new(RemoteRegistry::new());
        builder = builder
            .manage(FsWatchController::new())
            .manage(crate::features::paper::ingest::IngestQueue::default())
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

    builder = handlers::attach_handlers(builder);

    #[cfg(not(target_os = "ios"))]
    {
        builder = builder.on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                // The HTML boot shell is ready now; reveal it while React hydrates.
                // On Linux/GTK, calling show() on an already-visible window can
                // corrupt the native titlebar hit-test (buttons become dead until
                // a resize/double-click). Only show if currently hidden.
                // Offscreen CARSI publisher fetches stay invisible.
                let win = webview.window();
                if !win.is_visible().unwrap_or(false) && !win.label().starts_with("carsi-fetch-") {
                    let _ = win.show();
                }
            }
        });
    }

    builder = builder.setup(|app| {
        // Wire desktop-app CLI discovery/cache invalidation into `agentero-agent`
        // before any catalog scan / spawn path runs.
        crate::features::agent::host::init_desktop_app_cli_resolver(Arc::new(
            crate::features::agent::tauri_host::TauriDesktopAppCliResolver,
        ));
        let resource_dir = app.path().resource_dir().ok();
        // Bundled ACP adapter tier (offline fallback): record the packaged
        // adapters root before any catalog scan / spawn path can consult it.
        crate::features::agent::registry::bundled::init(resource_dir.as_deref());
        // Windows ACP launches run through the CLI's process-tree wrapper so a
        // launcher's descendants cannot outlive the connection.
        crate::features::agent::acp::launch::init_process_wrapper(resource_dir.as_deref());
        // JobCenter runner registry: business domains own their executors and
        // register them here at assembly time (P2 runner-registry refactor).
        // JobCenter itself lives in features/jobs, alongside the domains it
        // schedules.
        {
            let center = app.state::<crate::features::jobs::JobCenter>();
            crate::features::paper::analyze::refs::register_job_runners(&center);
            crate::features::paper::import::job_runners::register_job_runners(&center);
            crate::features::paper::analyze::layout::model_assets::register_job_runners(&center);
            crate::features::compile::register_job_runners(&center);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            crate::features::jev::register_job_runners(&center);
            center.validate_runners();
            let handle = app.handle().clone();
            center.set_layout_backend_source(move || {
                handle.state::<AppSettingsStore>().layout_backend()
            });
            // Deep agentero-core pollers (pdf parse, asset downloads, citing
            // scans) check cancellation through the JobCenter task-id registry.
            crate::core::cancel::install_cancel_probe(crate::features::jobs::is_task_cancelled);
            // CARSI publisher PDFs must be fetched inside the Chromium session
            // that holds the SAML cookie; the download layer calls this back.
            {
                let handle = app.handle().clone();
                agentero_core::features::paper::import::institution_proxy::install_browser_pdf_fetcher(
                    std::sync::Arc::new(move |url| {
                        let handle = handle.clone();
                        Box::pin(async move {
                            crate::features::system::settings::webview_fetch_publisher_pdf(
                                handle, url,
                            )
                            .await
                        })
                    }),
                );
            }
            {
                let handle = app.handle().clone();
                agentero_core::features::paper::import::institution_proxy::install_browser_pdf_probe(
                    std::sync::Arc::new(move |url| {
                        let handle = handle.clone();
                        Box::pin(async move {
                            crate::features::system::settings::webview_probe_publisher_pdf(
                                handle, url,
                            )
                            .await
                        })
                    }),
                );
            }
        }
        // Shared System One provider for the smart-highlight stream.
        app.manage(crate::features::decision::build_provider(
            app.handle().clone(),
        ));
        let settings_store = app.state::<AppSettingsStore>();
        let agents = app.state::<AgentRegistry>();
        let mut settings = settings_store
            .get()
            .map(|result| result.settings)
            .unwrap_or_default();
        // Migrate the old Agent-only proxy once into the shared network setting.
        if !settings.network_proxy_enabled {
            if let Ok((enabled, url)) = agents.proxy_settings() {
                if enabled {
                    settings.network_proxy_enabled = true;
                    settings.network_proxy_url = url;
                    let _ = settings_store.set(settings.clone());
                }
            }
        }
        // Settings-change reactions: domains subscribe at assembly time, so
        // the settings feature stays schema-agnostic with no edges into
        // agent/connector/import/jobs (P2-18 settings-layer refactor; mirrors
        // the JobCenter runner-registry pattern). Registered after the
        // one-shot proxy migration above so that migration `set` does not
        // fire reactions this boot sequence applies manually below.
        {
            let handle = app.handle().clone();
            settings_store.subscribe(move |s| {
                let _ = handle
                    .state::<AgentRegistry>()
                    .set_proxy(s.network_proxy_enabled, s.network_proxy_url.clone());
            });
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            {
                let handle = app.handle().clone();
                settings_store.subscribe(move |_s| {
                    crate::features::paper::import::refresh_parser_config(
                        &handle.state::<AppSettingsStore>(),
                    );
                });
            }
            #[cfg(not(target_os = "ios"))]
            {
                let handle = app.handle().clone();
                settings_store.subscribe(move |s| {
                    let ctrl = Arc::clone(handle.state::<Arc<ConnectorController>>().inner());
                    let port = s.connector_port;
                    // `set_port` is async (it may rebind the listener); the
                    // result was always discarded and the controller emits its
                    // own status event, so run it on the runtime.
                    tauri::async_runtime::spawn(async move {
                        let _ = ctrl.set_port(port).await;
                    });
                });
            }
            #[cfg(not(target_os = "ios"))]
            {
                let handle = app.handle().clone();
                settings_store.subscribe(move |s| {
                    let ctrl = Arc::clone(handle.state::<Arc<McpController>>().inner());
                    let port = s.mcp_port;
                    let translator =
                        crate::features::paper::import::DEFAULT_TRANSLATOR_BASE_URL.to_string();
                    let note_mode = s.paper_note_mode.clone();
                    ctrl.set_translator_url(Some(translator));
                    ctrl.set_paper_note_mode(note_mode);
                    // `set_port` stops and restarts the listener even when the
                    // port is unchanged; doing that on every settings change
                    // (e.g. editing the tunnel ID) would briefly hide the MCP
                    // status dot and disable the tunnel Start button.
                    if port != ctrl.port() {
                        tauri::async_runtime::spawn(async move {
                            let _ = ctrl.set_port(port).await;
                        });
                    }
                });
            }
            #[cfg(not(target_os = "ios"))]
            {
                let handle = app.handle().clone();
                settings_store.subscribe(move |s| {
                    let tunnel = Arc::clone(handle.state::<Arc<McpTunnelController>>().inner());
                    let mcp_url = format!("http://127.0.0.1:{}/mcp", s.mcp_port);
                    tauri::async_runtime::spawn(async move {
                        let _ = tunnel.mcp_url_changed(mcp_url).await;
                    });
                });
            }
            {
                let handle = app.handle().clone();
                settings_store.subscribe(move |s| {
                    let center = handle
                        .state::<crate::features::jobs::JobCenter>()
                        .inner()
                        .clone();
                    let backend = s.layout.backend.clone();
                    let import_cap = s.batch_import_concurrency.max(1) as usize;
                    // Out-of-range background-translation caps fall back to 1
                    // instead of parking papers forever.
                    let translate_cap = s.translate.auto_translate_import_concurrency.clamp(
                        1,
                        crate::features::system::settings::MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY,
                    ) as usize;
                    let app = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        center.apply_layout_backend(&backend).await;
                        center.apply_import_concurrency(import_cap).await;
                        center
                            .apply_layout_translate_concurrency(translate_cap)
                            .await;
                        center.drain_and_spawn(&app).await;
                    });
                });
            }
        }
        crate::core::http::configure_proxy(
            settings.network_proxy_enabled,
            &settings.network_proxy_url,
        )?;
        // A page fetch or PDF download that hits an interactive verification
        // wall (OpenReview Turnstile, Cloudflare) asks this hook to open the
        // blocked URL in a window (#1157). Mobile has no such window, and the
        // CLI has no Host at all; both report the wall as a readable error.
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        crate::features::system::settings::commands::install_web_verification_hook(
            app.handle().clone(),
        );
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        crate::features::paper::import::refresh_parser_config(&settings_store);
        let _ = agents.set_proxy(
            settings.network_proxy_enabled,
            settings.network_proxy_url.clone(),
        );
        // Prefetch PP-DocLayoutV3 into XDG as a JobCenter `modelDownload` job;
        // the tasks-panel projection shows progress, concurrent triggers dedupe.
        // Perf runs skip it so a startup measurement is not mixed with a download.
        if !agentero_core::perf::enabled() {
            crate::features::paper::analyze::layout::model_assets::spawn_background_download(
                app.handle().clone(),
            );
        }
        // Windows: the React title bar draws the caption buttons, so the native
        // frame is removed before `on_page_load` reveals the window. macOS keeps
        // its Overlay title bar + traffic lights (tauri.macos.conf); Linux keeps
        // native decorations (undecorated GTK windows lose their resize handles).
        #[cfg(target_os = "windows")]
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.set_decorations(false);
        }
        // Linux: wrap `default_vbox` inside a `gtk::Overlay` before `on_page_load`
        // reveals the main window, so opening the first sidebar browser tab never
        // detaches a realized main `WebKitWebView`.
        #[cfg(target_os = "linux")]
        if let Some(win) = app.get_webview_window("main") {
            sidebar_browser::prepare_window(&win);
        }
        // Native menu is macOS-only; the renderer re-syncs the locale on mount.
        #[cfg(target_os = "macos")]
        {
            menu::setup(app.handle())?;
            if let Some(main_win) = app.get_webview_window("main") {
                window::commands::enable_window_tiling(&main_win);
            }
        }
        // Ensure registry is loaded early.
        let _ = app.state::<AgentRegistry>();
        app.state::<Arc<crate::features::agent::swarm::SwarmManager>>().set_host(
            crate::features::agent::tauri_host::TauriAgentHost::shared(app.handle().clone()),
        );
        let _ = app.state::<WikiIndexState>();
        let _ = app.state::<crate::features::vault::doctor::DoctorDirtyPathsState>();
        let _ = app.state::<ExternalRenameRepairStore>();
        #[cfg(not(target_os = "ios"))]
        {
            let connector = app.state::<Arc<ConnectorController>>();
            connector.set_app_handle(app.handle().clone());
            let remote = app.state::<Arc<RemoteRegistry>>();
            connector.set_remote_registry(Arc::clone(&remote));
        }
        #[cfg(not(target_os = "ios"))]
        {
            let mcp = app.state::<Arc<McpController>>();
            crate::integration::mcp::attach_app(&mcp, app.handle().clone());
            mcp.set_translator_url(Some(
                crate::features::paper::import::DEFAULT_TRANSLATOR_BASE_URL.to_string(),
            ));
            mcp.set_paper_note_mode(settings.paper_note_mode.clone());
        }
        #[cfg(not(target_os = "ios"))]
        {
            let tunnel = app.state::<Arc<McpTunnelController>>();
            tunnel.set_app_handle(app.handle().clone());
            tunnel.schedule_startup_sweep();
        }
        log::info!(
            target: "agentero::op",
            "op start app_ready debug={}",
            cfg!(debug_assertions)
        );

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if !agentero_core::perf::enabled() {
            let telemetry = Arc::clone(
                app.state::<Arc<crate::core::telemetry::Telemetry>>()
                    .inner(),
            );
            // Registry-only read (no PATH probing), safe on the setup path.
            let agent_summary = agents.telemetry_summary();
            // Assemble the start context here so core::telemetry stays free
            // of upward edges into features (settings / agent).
            let start_ctx = crate::core::telemetry::TelemetryStartContext {
                telemetry_enabled: settings.telemetry_enabled,
                locale: settings.locale.clone(),
                installed_agents: agent_summary.templates,
                custom_agent_count: agent_summary.custom_count,
            };
            tauri::async_runtime::spawn_blocking(move || {
                telemetry.start(start_ctx);
            });
        }

        // Desktop deep links: cold start + runtime open URLs.
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use tauri_plugin_deep_link::DeepLinkExt;
            // Linux / Windows dev: associate schemes with the current executable.
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                if let Err(e) = app.deep_link().register_all() {
                    log::warn!(target: "agentero::op", "deep_link register_all failed: {e}");
                }
            }
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let list: Vec<String> = urls.into_iter().map(|u| u.to_string()).collect();
                crate::app::open_request::handle_deep_link_urls(app.handle(), &list);
            }
            // Dev / direct spawn: CLI may pass agentero://… as argv when the
            // OS scheme is not registered (common with `tauri dev`).
            let argv: Vec<String> = std::env::args().collect();
            crate::app::open_request::handle_argv_urls(app.handle(), &argv);
            // Consume a request file left by `agentero open` before we listened.
            if let Some(path) = crate::app::open_request::take_cli_open_request_file() {
                let _ = crate::app::open_request::handle_open_path(app.handle(), &path);
            }
            if let Some(req) = crate::app::open_request::take_cli_ui_request_file() {
                let _ = crate::app::open_request::handle_ui_request(app.handle(), req);
            }
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Err(error) = workspace_cli::start(app.handle().clone()) {
                log::warn!(target:"agentero::cli","desktop command channel unavailable: {error}");
            }
            crate::app::open_request::spawn_cli_open_request_watcher(app.handle().clone());
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let list: Vec<String> = event.urls().into_iter().map(|u| u.to_string()).collect();
                crate::app::open_request::handle_deep_link_urls(&handle, &list);
            });
        }

        // Finder "Open with Agentero" Quick Action: default-installed and kept
        // current on macOS (opt-out remembered via a config marker).
        #[cfg(target_os = "macos")]
        {
            tauri::async_runtime::spawn_blocking(|| {
                crate::app::finder_service::ensure_installed();
            });
        }

        // Auto sync: resume background schedulers for configured vaults.
        app.state::<crate::integration::sync::SyncService>()
            .start_all(app.handle());

        Ok(())
    });

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        builder = builder.on_menu_event(|app, event| {
            let id = event.id().as_ref();
            let focused_window = app
                .webview_windows()
                .into_values()
                .find(|window| window.is_focused().unwrap_or(false));
            if id == "close_tab_or_window" {
                if let Some(window) = &focused_window {
                    let label = window.label();
                    if label == crate::app::window::commands::SETTINGS_WINDOW_LABEL
                        || label.starts_with("doc-")
                        || label.starts_with("feature-")
                    {
                        let _ = window.close();
                        return;
                    }
                }
            }
            if id == "new_window" {
                // `window_new` is async so webview creation never runs inside this
                // main-thread menu callback (see its doc comment).
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = crate::app::window::commands::window_new(app).await {
                        log::error!(target: "agentero::op", "op end window_new ok=false error={e}");
                    }
                });
                return;
            }
            if let Some(window) = focused_window {
                let browser_focused = sidebar_browser::is_focused(window.label());
                let _ = events_contract::emit_window(
                    app,
                    window.label(),
                    &events_contract::MenuInvokedEvent {
                        action: id.to_owned(),
                        browser_focused,
                    },
                );
            }
        });
    }

    #[cfg(not(target_os = "ios"))]
    {
        builder = builder.on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                sidebar_browser::close_window(window.label());
                let app = window.app_handle().clone();
                let label = window.label().to_owned();
                tauri::async_runtime::spawn(async move {
                    app.state::<crate::features::jobs::JobCenter>()
                        .release_renderer(&app, &label, None)
                        .await;
                });
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                crate::features::terminal_session::close_window_sessions(window.label());
                #[cfg(target_os = "macos")]
                menu::release_window(window.app_handle(), window.label());
                window.state::<FsWatchController>().stop(window.label());
                window
                    .state::<crate::features::vault::doctor::DoctorDirtyPathsState>()
                    .clear_window(window.label());
                // The window is gone, so it must not keep pinning any vault's
                // Host resources (see `VaultHolders`). The global release
                // sequence is async; spawn it so this synchronous event
                // callback never blocks the event loop.
                crate::features::agent::hosted_turn::revoke_window(window.label(), None);
                let drained = window
                    .state::<vault_session::VaultHolders>()
                    .drain_window(window.label());
                if !drained.is_empty() {
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        for vault in drained {
                            vault_session::lifecycle::release_vault_resources(
                                &app,
                                std::path::Path::new(&vault),
                            )
                            .await;
                        }
                    });
                }
                if window.label() == crate::app::window::commands::SETTINGS_WINDOW_LABEL {
                    crate::app::window::commands::emit_window_closed(
                        window.app_handle(),
                        "settings",
                        None,
                    );
                }
                if let Some(view) =
                    crate::app::window::commands::feature_view_from_label(window.label())
                {
                    crate::app::window::commands::emit_window_closed(
                        window.app_handle(),
                        "feature",
                        Some(view),
                    );
                }
            }
        });
    }

    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // WebKitGTK can omit dropped File objects. Keep GTK's native file-path
    // events enabled so the frontend's existing OS-drop handlers can import.
    // Unlike WebView2, GTK still forwards in-app HTML5 drags.
    #[cfg(target_os = "linux")]
    for window in &mut context.config_mut().app.windows {
        window.drag_drop_enabled = true;
    }

    builder
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            let _ = &app;
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                let job_center = app.state::<crate::features::jobs::JobCenter>().handle();
                tauri::async_runtime::block_on(job_center.cancel_all());
                app.state::<Arc<crate::features::agent::session::pool::AgentWarmPool>>()
                    .shutdown();
                app.state::<Arc<crate::features::agent::session::query::AgentQueryPool>>()
                    .shutdown();
                app.state::<Arc<crate::features::agent::swarm::SwarmManager>>()
                    .shutdown();
                #[cfg(not(target_os = "ios"))]
                app.state::<Arc<ConnectorController>>().stop();
                // The MCP HTTP listener and the ChatGPT tunnel child are both
                // desktop-only; stop them here so port 8765/8080 are released
                // when the app quits. This matches Connector/Bridge behavior.
                #[cfg(not(target_os = "ios"))]
                {
                    app.state::<Arc<McpController>>().stop_server();
                    app.state::<Arc<McpTunnelController>>().stop();
                }
                // Close the mobile relay rather than letting the socket die with
                // the process, so paired clients see a clean shutdown. `stop`
                // takes the runtime, so the second call in this arm is a no-op.
                let _ = app
                    .state::<crate::integration::bridge::BridgeController>()
                    .stop();
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                app.state::<Arc<crate::core::telemetry::Telemetry>>()
                    .shutdown();
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                app.state::<crate::features::rtex::RtexSessions>()
                    .stop_all();
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                crate::features::terminal_session::shutdown_all();
            }
            // Best-effort final push (bounded); only on Exit so it runs once.
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<crate::integration::sync::SyncService>()
                    .flush_on_exit(app);
            }
        });
}
