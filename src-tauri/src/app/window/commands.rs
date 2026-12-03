//! Multi-window helpers.

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::core::log_util::OpTimer;

use super::singleton::create_gate;

// Settings store is only used for macOS traffic-light y scaling.
#[cfg(target_os = "macos")]
use crate::features::system::settings::AppSettingsStore;

/// Default traffic-light y position at 100% UI scale. Matches tauri.conf.json.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_Y_DEFAULT: f64 = 18.0;
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_X: f64 = 14.0;

/// Top-left y for the macOS traffic-light buttons in the 32px Settings header.
/// 9 + 14 (button height) = 23, leaving 9px above and 9px below for vertical centering.
#[cfg(target_os = "macos")]
const SETTINGS_TRAFFIC_LIGHT_Y: f64 = 16.0;

pub const SETTINGS_WINDOW_LABEL: &str = "settings";
pub const SETTINGS_SECTION_REQUESTED_EVENT: &str = "settings:section-requested";
pub const SETTINGS_VAULT_REQUESTED_EVENT: &str = "settings:vault-requested";

/// Apply the platform's window chrome to a freshly built window.
///
/// Windows is frameless: the React `WindowHeader` draws the caption buttons
/// (`WindowControls`) in the same 32px row as the app chrome, so the OS title
/// bar does not add a second bar. macOS keeps the native Overlay title bar and
/// traffic lights; Linux keeps native decorations because an undecorated GTK
/// window loses its resize handles. Every Windows window builder must go
/// through this so secondary windows keep working close/minimize buttons.
fn with_platform_chrome<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(target_os = "windows")]
    {
        builder.decorations(false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        builder
    }
}

/// Broadcast when a singleton child window closes (or fails to build).
/// This window signal uses the `domain:event` convention.
pub const WINDOW_CLOSED_EVENT: &str = "window:closed";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowClosedPayload<'a> {
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    view: Option<&'a str>,
}

/// Emit `window:closed` with `kind: "settings" | "feature"` (+ `view` for feature).
pub fn emit_window_closed(app: &AppHandle, kind: &str, view: Option<&str>) {
    let _ = app.emit(WINDOW_CLOSED_EVENT, WindowClosedPayload { kind, view });
}

/// Bring an existing singleton window back to the front, restoring it if the
/// user minimized it.
///
/// `set_focus` alone is not enough on Windows: tao only calls
/// `SetForegroundWindow` for a window that is visible and not minimized, so a
/// minimized Settings / feature / document window silently ignores the click.
/// `unminimize` and `show` are queued onto the event loop when called from an
/// async command, so a `set_focus` right after them would still read the stale
/// minimized state. Run the sequence on the main thread, where each call is
/// applied to the window state before the next one reads it. macOS and Linux
/// keep plain `set_focus` — their implementations already deminiaturize and
/// raise the window.
pub(crate) fn raise_existing_window(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        });
    }
    #[cfg(not(windows))]
    let _ = window.set_focus();
}

/// Enables macOS native fullscreen space and window tiling (Move & Resize).
///
/// `setCollectionBehavior:` must run on the main thread: AppKit routes it
/// through its window-management coordinator, which traps (`EXC_BREAKPOINT`)
/// when called from an async command thread and takes the whole app down
/// before the new window ever shows. `window_new` / `doc_window_open` are
/// `async` (see [`window_new`]), so hop back to the main thread with
/// `run_on_main_thread`.
#[cfg(target_os = "macos")]
pub fn enable_window_tiling(window: &tauri::WebviewWindow) {
    let window = window.clone();
    let scheduler = window.clone();
    let _ = scheduler.run_on_main_thread(move || {
        use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
        let Ok(ptr) = window.ns_window() else {
            return;
        };
        let ns_win = unsafe { (ptr as *mut NSWindow).as_ref() };
        if let Some(ns_win) = ns_win {
            let mut behavior = ns_win.collectionBehavior();
            behavior |= NSWindowCollectionBehavior::FullScreenPrimary
                | NSWindowCollectionBehavior::FullScreenAllowsTiling;
            ns_win.setCollectionBehavior(behavior);
        }
    });
}

/// Open a fresh Agentero window without restoring the last vault (`?fresh=1`).
///
/// `async` is load-bearing: sync command handlers run on the main thread inside
/// the calling webview's IPC callback, and building a webview from there hangs
/// on Windows — wry waits in a nested message loop for the WebView2 controller
/// callback, which WebView2 only runs once the current handler returns, so
/// `build()` never comes back and the new window stays blank. Async handlers run
/// off the main thread, so window creation is queued onto the event loop
/// instead of nested inside another handler.
#[tauri::command]
#[specta::specta]
pub async fn window_new(app: AppHandle) -> Result<(), String> {
    let op = OpTimer::start("window_new");
    let label = format!("agentero-{}", uuid::Uuid::new_v4().simple());

    // Windows/macOS main windows use `dragDropEnabled: false` for HTML5
    // DnD (vault moves, tab reorder, Library/composer file drops). Linux
    // enables native GTK file paths as a fallback for empty WebKit FileLists.
    // On Windows, Tauri native drag-drop swallows HTML5 dragover/drop.
    // Frontend preventDefaults leftover file drops so the webview never
    // navigates to a dropped PDF.
    // Secondary windows inherit platform defaults — frontend still preventDefaults.
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder = with_platform_chrome(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html?fresh=1".into()))
            .title("Agentero")
            .inner_size(1280.0, 800.0)
            .min_inner_size(700.0, 520.0)
            .resizable(true),
    );

    #[cfg(target_os = "macos")]
    {
        let scale = app
            .state::<AppSettingsStore>()
            .get()
            .map(|r| r.settings.ui_scale)
            .unwrap_or(1.0);
        let y = if scale.is_finite() && (0.8..=1.5).contains(&scale) {
            TRAFFIC_LIGHT_Y_DEFAULT * scale
        } else {
            TRAFFIC_LIGHT_Y_DEFAULT
        };
        builder = builder
            .visible(false)
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHT_X, y));
    }

    #[cfg(target_os = "linux")]
    let builder = builder.visible(false);

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            op.finish_err_msg("window", &e);
            return Err(e.to_string());
        }
    };
    #[cfg(target_os = "macos")]
    enable_window_tiling(&window);
    #[cfg(target_os = "linux")]
    crate::app::sidebar_browser::prepare_window(&window);
    let _ = window.set_focus();

    // Native menu is macOS-only; other platforms drive actions from the React
    // title bar + keyboard shortcuts, so no window menu is attached.
    #[cfg(target_os = "macos")]
    if let Some(menu) = app.menu() {
        let _ = window.set_menu(menu);
    }

    op.finish_ok_extra(format!("label={label}"));
    Ok(())
}

/// Open a singleton native Settings window, or focus it if already open.
///
/// See [`window_new`] for why this must stay `async`.
#[tauri::command]
#[specta::specta]
pub async fn settings_window_open(
    app: AppHandle,
    section: Option<String>,
    vault_path: Option<String>,
) -> Result<(), String> {
    let op = OpTimer::start("settings_window_open");
    // Hold across the existence check and `build`: the label is only
    // registered once the window exists, so two overlapping calls would both
    // pass the check and each build a titled window.
    let _gate = create_gate();

    if let Some(win) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        if let Some(section) = section {
            win.emit_to(
                EventTarget::webview_window(SETTINGS_WINDOW_LABEL),
                SETTINGS_SECTION_REQUESTED_EVENT,
                section,
            )
            .map_err(|error| error.to_string())?;
        }
        // The window is a singleton; reuse must retarget it at the Vault that
        // asked for it, otherwise the sync pane keeps editing the first vault.
        if let Some(path) = vault_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            win.emit_to(
                EventTarget::webview_window(SETTINGS_WINDOW_LABEL),
                SETTINGS_VAULT_REQUESTED_EVENT,
                path,
            )
            .map_err(|error| error.to_string())?;
        }
        raise_existing_window(&win);
        op.finish_ok_extra("existing");
        return Ok(());
    }

    let mut url = format!(
        "index.html?window=settings&section={}",
        urlencoding::encode(section.as_deref().unwrap_or("general"))
    );
    if let Some(path) = vault_path {
        url.push_str(&format!("&vault_path={}", urlencoding::encode(&path)));
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder = with_platform_chrome(
        WebviewWindowBuilder::new(&app, SETTINGS_WINDOW_LABEL, WebviewUrl::App(url.into()))
            .title("Settings")
            .inner_size(880.0, 640.0)
            .min_inner_size(760.0, 520.0)
            .resizable(true),
    );

    #[cfg(target_os = "macos")]
    {
        // The 32px header (Tailwind h-8) does not scale with `ui_scale`, so the
        // y position stays at the constant that vertically centers the buttons.
        builder = builder
            .visible(false)
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .traffic_light_position(tauri::LogicalPosition::new(
                TRAFFIC_LIGHT_X,
                SETTINGS_TRAFFIC_LIGHT_Y,
            ));
    }

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            op.finish_err_msg("settings", &e);
            // Keep the main window's `⌘,` toggle out of a stuck "open" state.
            emit_window_closed(&app, "settings", None);
            return Err(e.to_string());
        }
    };
    let _ = window.set_focus();

    op.finish_ok_extra("new");
    Ok(())
}

/// Valid right-rail feature views that may open as a singleton native window.
pub(crate) const FEATURE_VIEWS: &[&str] =
    &["agent", "backlinks", "annotations", "references", "figures"];

/// Feature views the desktop frontend can actually pop out today (see
/// `FeatureViewType` in `lib/shell/ui-store`).
pub(crate) const UI_OPENABLE_FEATURE_VIEWS: &[&str] = &["agent", "annotations"];

/// True for a window id the `ui:request` `open-window` action may target: the
/// singleton Settings window or an openable right-rail feature window.
pub(crate) fn is_known_window(view: &str) -> bool {
    view == "settings" || UI_OPENABLE_FEATURE_VIEWS.contains(&view)
}

pub fn feature_window_label(view: &str) -> String {
    format!("feature-{view}")
}

/// Parse `feature-{view}` labels; used when emitting close events.
pub fn feature_view_from_label(label: &str) -> Option<&str> {
    label
        .strip_prefix("feature-")
        .filter(|v| FEATURE_VIEWS.contains(v))
}

fn validate_feature_view(view: &str) -> Result<(), String> {
    if FEATURE_VIEWS.contains(&view) {
        Ok(())
    } else {
        Err(format!("unknown feature view: {view}"))
    }
}

/// Stable Webview label for a document path (`doc-` + short sha256 hex).
pub fn doc_window_label(path: &str) -> String {
    let hash = Sha256::digest(path.as_bytes());
    let hex = hex::encode(hash);
    // 16 hex chars is enough to avoid collisions for open doc windows.
    format!("doc-{}", &hex[..16])
}

/// Toggle always-on-top pinning for the current window (used by floating Agent popout).
#[tauri::command]
#[specta::specta]
pub async fn window_set_always_on_top(
    window: tauri::WebviewWindow,
    always_on_top: bool,
) -> Result<bool, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        window
            .set_always_on_top(always_on_top)
            .map_err(|e| e.to_string())?;
        Ok(always_on_top)
    }
    // tauri only exposes set_always_on_top on desktop; keep the command
    // registered so the shared bindings stay identical across platforms.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (window, always_on_top);
        Err("Always-on-top is available on desktop".into())
    }
}

/// Open (or focus) a singleton feature window for a right-rail view.
///
/// See [`window_new`] for why this must stay `async`.
#[tauri::command]
#[specta::specta]
pub async fn feature_window_open(
    app: AppHandle,
    view: String,
    vault_path: Option<String>,
    active_path: Option<String>,
    paper_title: Option<String>,
    // Localized caption from the frontend (`t()`); English fallbacks below.
    title: Option<String>,
) -> Result<(), String> {
    let op = OpTimer::start("feature_window_open");
    validate_feature_view(&view)?;
    let label = feature_window_label(&view);
    // Same create-or-focus race as `settings_window_open`: the label only
    // exists once the window is built.
    let _gate = create_gate();

    if let Some(win) = app.get_webview_window(&label) {
        raise_existing_window(&win);
        op.finish_ok_extra(format!("existing view={view}"));
        return Ok(());
    }

    let mut url = format!(
        "index.html?window=feature&view={}",
        urlencoding::encode(&view)
    );
    if let Some(path) = vault_path {
        url.push_str(&format!("&vault_path={}", urlencoding::encode(&path)));
    }
    if let Some(path) = active_path.filter(|s| !s.is_empty()) {
        url.push_str(&format!("&active_path={}", urlencoding::encode(&path)));
    }
    if let Some(pt) = paper_title.filter(|s| !s.is_empty()) {
        url.push_str(&format!("&paper_title={}", urlencoding::encode(&pt)));
    }

    let window_title =
        title
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| match view.as_str() {
                "agent" => "Agent".into(),
                "backlinks" => "Backlinks".into(),
                "annotations" => "Annotations".into(),
                "references" => "References".into(),
                "figures" => "Figures".into(),
                other => other.to_string(),
            });

    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder = with_platform_chrome(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title(window_title)
            .inner_size(420.0, 720.0)
            .min_inner_size(320.0, 400.0)
            .resizable(true),
    );

    #[cfg(target_os = "macos")]
    {
        let scale = app
            .state::<AppSettingsStore>()
            .get()
            .map(|r| r.settings.ui_scale)
            .unwrap_or(1.0);
        let y = if scale.is_finite() && (0.8..=1.5).contains(&scale) {
            TRAFFIC_LIGHT_Y_DEFAULT * scale
        } else {
            TRAFFIC_LIGHT_Y_DEFAULT
        };
        builder = builder
            .visible(false)
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHT_X, y));
    }

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            op.finish_err_msg("feature", &e);
            emit_window_closed(&app, "feature", Some(&view));
            return Err(e.to_string());
        }
    };
    let _ = window.set_focus();

    op.finish_ok_extra(format!("new view={view}"));
    Ok(())
}

/// Open (or focus) a per-path document window.
///
/// See [`window_new`] for why this must stay `async`.
#[tauri::command]
#[specta::specta]
pub async fn doc_window_open(
    app: AppHandle,
    path: String,
    mode: Option<String>,
    vault_path: Option<String>,
    // Localized caption from the frontend when available.
    title: Option<String>,
) -> Result<(), String> {
    let op = OpTimer::start("doc_window_open");
    if path.trim().is_empty() {
        return Err("path is required".into());
    }
    let label = doc_window_label(&path);
    // Same create-or-focus race as `settings_window_open`.
    let _gate = create_gate();

    if let Some(win) = app.get_webview_window(&label) {
        raise_existing_window(&win);
        op.finish_ok_extra(format!("existing label={label}"));
        return Ok(());
    }

    let mut url = format!("index.html?window=doc&path={}", urlencoding::encode(&path));
    if let Some(m) = mode.as_ref().filter(|s| !s.is_empty()) {
        url.push_str(&format!("&mode={}", urlencoding::encode(m)));
    }
    if let Some(vp) = vault_path {
        url.push_str(&format!("&vault_path={}", urlencoding::encode(&vp)));
    }

    let window_title = title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        std::path::Path::new(&path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Document")
            .to_string()
    });

    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder = with_platform_chrome(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title(window_title)
            .inner_size(960.0, 720.0)
            .min_inner_size(480.0, 360.0)
            .resizable(true),
    );

    #[cfg(target_os = "macos")]
    {
        let scale = app
            .state::<AppSettingsStore>()
            .get()
            .map(|r| r.settings.ui_scale)
            .unwrap_or(1.0);
        let y = if scale.is_finite() && (0.8..=1.5).contains(&scale) {
            TRAFFIC_LIGHT_Y_DEFAULT * scale
        } else {
            TRAFFIC_LIGHT_Y_DEFAULT
        };
        builder = builder
            .visible(false)
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHT_X, y));
    }

    #[cfg(target_os = "linux")]
    let builder = builder.visible(false);

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            op.finish_err_msg("doc", &e);
            return Err(e.to_string());
        }
    };
    #[cfg(target_os = "macos")]
    enable_window_tiling(&window);
    #[cfg(target_os = "linux")]
    crate::app::sidebar_browser::prepare_window(&window);
    let _ = window.set_focus();

    op.finish_ok_extra(format!("new label={label}"));
    Ok(())
}

/// Anti-drift: bind the owned `WindowClosedEvent` mirror (in
/// `app::events_contract`, feeding the `window:closed` payload type in
/// bindings.ts) to the private borrowed `WindowClosedPayload` actually emitted
/// here. Borrowed fields (`&str`) cannot share compile-time type identity with
/// the owned mirror, so the binding is the serde shape (both `view` variants,
/// covering `rename_all` + `skip_serializing_if`).
#[cfg(test)]
mod events_contract_shape_tests {
    use super::WindowClosedPayload;
    use crate::app::events_contract::WindowClosedEvent as MirrorWindowClosed;

    #[test]
    fn window_closed_mirror_matches_emit_payload_shape() {
        let real = WindowClosedPayload {
            kind: "feature",
            view: Some("chat"),
        };
        let mirror = MirrorWindowClosed {
            kind: "feature".to_string(),
            view: Some("chat".to_string()),
        };
        assert_eq!(
            serde_json::to_value(&real).unwrap(),
            serde_json::to_value(&mirror).unwrap(),
            "WindowClosedEvent mirror drifted from WindowClosedPayload"
        );
        let real_none = WindowClosedPayload {
            kind: "settings",
            view: None,
        };
        let mirror_none = MirrorWindowClosed {
            kind: "settings".to_string(),
            view: None,
        };
        assert_eq!(
            serde_json::to_value(&real_none).unwrap(),
            serde_json::to_value(&mirror_none).unwrap(),
            "WindowClosedEvent mirror drifted from WindowClosedPayload (None variant)"
        );
    }
}
