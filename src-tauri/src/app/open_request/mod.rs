//! Deep-link / second-instance vault open requests (desktop Host side).
//!
//! The tauri-free parsing / validation / CLI request-file helpers live in
//! `agentero_core::features::open_request` and are re-exported here so the
//! historical `crate::features::open_request::X` paths stay stable. This file
//! keeps the Tauri-coupled handlers: fs-scope extension, pending-path cache,
//! event emit, window focus, and the CLI request-file watcher.

pub use agentero_core::features::open_request::*;

pub mod commands;

use crate::app::events_contract::{
    emit_window, UiRequestEvent, VaultOpenErrorEvent, VaultOpenRequestEvent,
};
use crate::core::error::AppError;
use std::path::Path;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_fs::FsExt;

/// Validate local directory, allow fs scope, store pending, emit + focus window.
pub fn handle_open_path<R: Runtime>(app: &AppHandle<R>, path: &Path) -> Result<String, AppError> {
    let canonical = validate_open_dir(path)?;
    let path_str = canonical.to_string_lossy().to_string();

    if let Err(e) = app.fs_scope().allow_directory(&canonical, true) {
        log::warn!(
            target: "agentero::op",
            "vault open allow_directory failed path={} error={e}",
            trunc(&path_str)
        );
    }

    let target_label = focus_main_window(app);
    app.state::<PendingVaultOpen>()
        .push(&target_label, path_str.clone(), true)?;

    let payload = VaultOpenPayload {
        path: path_str.clone(),
    };
    let _ = emit_window(app, &target_label, &VaultOpenRequestEvent(payload));
    log::info!(
        target: "agentero::op",
        "op end vault_open_request ok=true path={}",
        trunc(&path_str)
    );
    Ok(path_str)
}

/// Validate a workspace UI action, allow fs scope, store pending, emit + focus.
pub fn handle_ui_request<R: Runtime>(
    app: &AppHandle<R>,
    req: UiRequestPayload,
) -> Result<UiRequestPayload, AppError> {
    let payload = validate_ui_request(req)?;

    if payload.action == UI_ACTION_OPEN_WINDOW {
        // `app::window` is compiled out on iOS; named window targets only
        // exist on desktop/Android builds.
        #[cfg(not(target_os = "ios"))]
        {
            let window = payload.window.as_deref().unwrap_or("");
            if !crate::app::window::commands::is_known_window(window) {
                return Err(AppError::message(format!("unknown window: {window}")));
            }
        }
    } else if let Some(vault) = payload.vault_path.as_deref() {
        if let Err(e) = app
            .fs_scope()
            .allow_directory(std::path::Path::new(vault), true)
        {
            log::warn!(
                target: "agentero::op",
                "ui request allow_directory failed vault={} error={e}",
                trunc(vault)
            );
        }
    }

    let target_label = focus_main_window(app);
    app.state::<PendingUiRequest>()
        .push(&target_label, payload.clone(), false)?;

    let _ = emit_window(app, &target_label, &UiRequestEvent(payload.clone()));
    log::info!(
        target: "agentero::op",
        "op end ui_request ok=true action={} vault={} path={} window={}",
        payload.action,
        trunc(payload.vault_path.as_deref().unwrap_or("")),
        trunc(payload.path.as_deref().unwrap_or("")),
        trunc(payload.window.as_deref().unwrap_or(""))
    );
    Ok(payload)
}

fn emit_open_error<R: Runtime>(app: &AppHandle<R>, message: &str) {
    let target_label = target_workspace_label(app);
    let _ = emit_window(
        app,
        &target_label,
        &VaultOpenErrorEvent {
            message: message.to_string(),
        },
    );
}

/// Handle one or more deep-link URLs; non-open URLs are ignored with a warning.
pub fn handle_deep_link_urls<R: Runtime>(app: &AppHandle<R>, urls: &[String]) {
    for raw in urls {
        // Auth callbacks belong to the identity plugin. Never log their one-use
        // authorization code through the generic open/UI diagnostics.
        if let Ok(url) = url::Url::parse(raw) {
            if url.scheme() == "agentero"
                && ((url.host_str() == Some("auth") && url.path() == "/callback")
                    || (url.host_str().is_none() && url.path() == "/auth/callback"))
            {
                continue;
            }
        }
        if raw.contains("://pair") || raw.contains(":pair") {
            // Mobile pairing — leave to the mobile UI / other handlers.
            continue;
        }
        // `agentero://ui?action=…` — workspace UI action (open paper/path/window).
        if let Ok(req) = parse_ui_url(raw) {
            if let Err(e) = handle_ui_request(app, req) {
                log::warn!(
                    target: "agentero::op",
                    "op end ui_request ok=false url={} error={e}",
                    trunc(raw)
                );
                emit_open_error(app, &e.to_string());
            }
            continue;
        }
        match parse_open_url(raw) {
            Ok(path) => {
                if let Err(e) = handle_open_path(app, &path) {
                    log::warn!(
                        target: "agentero::op",
                        "op end vault_open_request ok=false url={} error={e}",
                        trunc(raw)
                    );
                    emit_open_error(app, &e.to_string());
                }
            }
            Err(e) => {
                log::debug!(
                    target: "agentero::op",
                    "skip deep link url={} error={e}",
                    trunc(raw)
                );
            }
        }
    }
}

/// Handle CLI argv: `agentero://` URLs (second instance / Windows / Linux) and
/// bare directory paths (shell integrations such as the Finder Quick Action or
/// Explorer context menu pass the folder directly).
pub fn handle_argv_urls<R: Runtime>(app: &AppHandle<R>, argv: &[String]) {
    let (urls, dir) = collect_open_args(argv);
    if !urls.is_empty() {
        handle_deep_link_urls(app, &urls);
    }
    if let Some(path) = dir {
        if let Err(e) = handle_open_path(app, &path) {
            log::warn!(
                target: "agentero::op",
                "op end vault_open_request ok=false argv_dir={} error={e}",
                trunc(&path.to_string_lossy())
            );
            emit_open_error(app, &e.to_string());
        }
    }
}

fn target_workspace_window<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::WebviewWindow<R>> {
    app.get_webview_window("main").or_else(|| {
        let mut candidates: Vec<(String, tauri::WebviewWindow<R>)> = app
            .webview_windows()
            .into_iter()
            .filter(|(label, _)| label.starts_with("agentero-"))
            .collect();
        candidates.sort_by(|(a, _), (b, _)| a.cmp(b));
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Some(pos) = candidates
            .iter()
            .position(|(_, win)| win.is_focused().unwrap_or(false))
        {
            return Some(candidates.remove(pos).1);
        }
        candidates.into_iter().next().map(|(_, win)| win)
    })
}

fn target_workspace_label<R: Runtime>(app: &AppHandle<R>) -> String {
    target_workspace_window(app)
        .map(|win| win.label().to_string())
        .unwrap_or_else(|| "main".to_string())
}

fn focus_main_window<R: Runtime>(app: &AppHandle<R>) -> String {
    let target = target_workspace_window(app);
    let target_label = target
        .as_ref()
        .map(|win| win.label().to_string())
        .unwrap_or_else(|| "main".to_string());
    if let Some(win) = target {
        let _ = win.show();
        // unminimize is desktop-only in Tauri (no window manager chrome on mobile).
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
    // macOS often ignores set_focus from non-frontmost processes (CLI wake-up).
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("osascript")
            .args([
                "-e",
                r#"tell application "System Events" to set frontmost of first process whose name is "agentero" to true"#,
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    target_label
}

fn trunc(s: &str) -> String {
    const MAX: usize = 200;
    if s.len() <= MAX {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(MAX).collect::<String>())
    }
}

/// Poll the CLI open-request files and forward into the normal open pipeline.
pub fn spawn_cli_open_request_watcher<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            if let Some(path) = take_cli_open_request_file() {
                if let Err(e) = handle_open_path(&app, &path) {
                    log::warn!(target: "agentero::op", "cli open request failed: {e}");
                    emit_open_error(&app, &e.to_string());
                }
            }
            if let Some(req) = take_cli_ui_request_file() {
                if let Err(e) = handle_ui_request(&app, req) {
                    log::warn!(target: "agentero::op", "cli UI request failed: {e}");
                    emit_open_error(&app, &e.to_string());
                }
            }
        }
    });
}
