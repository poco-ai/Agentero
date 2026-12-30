use serde::{Deserialize, Serialize};
#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
use tauri::Url;
use tauri::WebviewWindow;

pub(crate) mod annotation_commands;
pub(crate) mod cookie_commands;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod cookie_file;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod cookie_native;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod cookie_store;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
pub(super) use cookie_store::openreview_verification;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod overlay;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod screenshot_native;

#[derive(Debug, Clone, Copy, Deserialize, specta::Type)]
pub struct SidebarBrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Copy, Deserialize, specta::Type)]
pub struct SidebarBrowserOverlay {
    bounds: SidebarBrowserBounds,
    radius: f64,
}

#[derive(Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SidebarBrowserCommand {
    Show {
        url: String,
        bounds: SidebarBrowserBounds,
    },
    SetOverlays {
        overlays: Vec<SidebarBrowserOverlay>,
    },
    Hide,
    Close,
    Navigate {
        url: String,
    },
    Back,
    Forward,
    Reload,
    Read,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SidebarBrowserState {
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    focused: bool,
    clipped: bool,
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
const MAX_BOUND_COORD: f64 = 32768.0;
#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
const MAX_TITLE_CHARS: usize = 256;
// One hidden session anchor preserves private site data while tab views are recycled.
#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
const MAX_LIVE_VIEWS_PER_WINDOW: usize = 2;
/// A hidden tab idle this long drops its WebView at the next registry command;
/// its URL and title stay for the reload.
#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
const HIDDEN_VIEW_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
#[derive(Debug, Clone, Copy, PartialEq)]
struct ValidatedBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
fn web_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

// Wry also asks about documents created by iframes. Turnstile needs both
// blank and inline frames. Keep addresses, popups and saved URLs on web_url.
#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
fn allows_page_navigation(raw: &str) -> bool {
    matches!(raw, "about:blank" | "about:srcdoc") || web_url(raw).is_some()
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
fn validate_bounds(rect: SidebarBrowserBounds) -> Result<ValidatedBounds, String> {
    let values = [rect.x, rect.y, rect.width, rect.height];
    if !values
        .iter()
        .all(|value| value.is_finite() && (0.0..=MAX_BOUND_COORD).contains(value))
        || rect.width < 1.0
        || rect.height < 1.0
    {
        return Err("Invalid browser bounds".into());
    }
    Ok(ValidatedBounds {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
    })
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
fn normalize_title(raw: &str) -> String {
    raw.chars().take(MAX_TITLE_CHARS).collect()
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
fn normalize_snapshot(
    raw_url: Option<String>,
    raw_title: &str,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
) -> SidebarBrowserState {
    SidebarBrowserState {
        url: raw_url
            .filter(|url| web_url(url).is_some())
            .unwrap_or_default(),
        title: normalize_title(raw_title),
        loading,
        can_go_back,
        can_go_forward,
        focused: false,
        clipped: false,
    }
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
#[derive(Debug, Default)]
struct PageStatus {
    title: String,
    loading: bool,
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
trait BrowserSurface {
    fn load_url(&self, url: &str) -> Result<(), String>;
    fn reload(&self) -> Result<(), String>;
    fn go_back(&self) -> Result<(), String>;
    fn go_forward(&self) -> Result<(), String>;
    fn set_bounds(&self, rect: ValidatedBounds) -> Result<(), String>;
    fn set_overlays(&self, overlays: &[SidebarBrowserOverlay]) -> Result<(), String>;
    fn set_visible(&self, visible: bool) -> Result<(), String>;
    fn snapshot(&self) -> SidebarBrowserState;
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
struct ViewEntry<V> {
    /// `None` keeps the tab's URL and title without a live WebView, so a
    /// window with many tabs only pays for the most recent few.
    view: Option<V>,
    url: String,
    title: String,
    visible: bool,
    last_active: std::time::Instant,
    hidden_since: Option<std::time::Instant>,
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
impl<V: BrowserSurface> ViewEntry<V> {
    fn dormant(url: &str, now: std::time::Instant) -> Self {
        Self {
            view: None,
            url: url.to_owned(),
            title: String::new(),
            visible: false,
            last_active: now,
            hidden_since: None,
        }
    }

    fn snapshot(&self) -> SidebarBrowserState {
        match &self.view {
            Some(view) => view.snapshot(),
            None => SidebarBrowserState {
                url: self.url.clone(),
                title: self.title.clone(),
                loading: false,
                can_go_back: false,
                can_go_forward: false,
                focused: false,
                clipped: false,
            },
        }
    }

    fn record(&mut self, state: &SidebarBrowserState) {
        if !state.url.is_empty() {
            self.url.clone_from(&state.url);
        }
        // Keep the last real title: a freshly created view reports an empty
        // one until its document title arrives.
        if !state.title.is_empty() {
            self.title.clone_from(&state.title);
        }
    }

    fn hide(&mut self, now: std::time::Instant) -> Result<(), String> {
        if let Some(view) = &self.view {
            view.set_visible(false)?;
        }
        self.visible = false;
        self.hidden_since = Some(now);
        Ok(())
    }

    /// Drop the WebView while keeping the tab's address and title for the
    /// next `Show` to reload.
    fn dormantize(&mut self) {
        if let Some(view) = &self.view {
            let state = view.snapshot();
            self.record(&state);
        }
        self.view = None;
        self.visible = false;
        self.hidden_since = None;
    }
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
struct BrowserRegistry<V> {
    windows: std::collections::HashMap<String, std::collections::HashMap<String, ViewEntry<V>>>,
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
impl<V> Default for BrowserRegistry<V> {
    fn default() -> Self {
        Self {
            windows: std::collections::HashMap::new(),
        }
    }
}

#[cfg(any(test, target_os = "macos", target_os = "windows", target_os = "linux"))]
impl<V: BrowserSurface> BrowserRegistry<V> {
    fn apply<F>(
        &mut self,
        window_label: &str,
        id: String,
        command: SidebarBrowserCommand,
        create: F,
    ) -> Result<Option<SidebarBrowserState>, String>
    where
        F: FnOnce(&str, &Url, ValidatedBounds) -> Result<V, String>,
    {
        let now = std::time::Instant::now();
        let state = match command {
            SidebarBrowserCommand::Show { url, bounds } => {
                let url = web_url(&url).ok_or("Invalid web address")?;
                let rect = validate_bounds(bounds)?;
                let entries = self.windows.entry(window_label.to_owned()).or_default();
                for (other, entry) in entries.iter_mut() {
                    if other != &id && entry.visible {
                        entry.hide(now)?;
                    }
                }
                let state = match entries.get_mut(&id) {
                    Some(entry) => {
                        if entry.view.is_none() {
                            entry.view = Some(create(&id, &url, rect)?);
                            entry.url = url.to_string();
                        }
                        let view = entry.view.as_ref().expect("view exists");
                        view.set_bounds(rect)?;
                        view.set_visible(true)?;
                        entry.visible = true;
                        entry.hidden_since = None;
                        entry.last_active = now;
                        let state = view.snapshot();
                        entry.record(&state);
                        state
                    }
                    None => {
                        let view = create(&id, &url, rect)?;
                        view.set_bounds(rect)?;
                        view.set_visible(true)?;
                        let state = view.snapshot();
                        let mut entry = ViewEntry::dormant(url.as_str(), now);
                        entry.view = Some(view);
                        entry.visible = true;
                        entry.record(&state);
                        entries.insert(id.clone(), entry);
                        state
                    }
                };
                Some(state)
            }
            SidebarBrowserCommand::Close => {
                if let Some(entries) = self.windows.get_mut(window_label) {
                    entries.remove(&id);
                    if entries.is_empty() {
                        self.windows.remove(window_label);
                    }
                }
                None
            }
            other => {
                let Some(entries) = self.windows.get_mut(window_label) else {
                    return Ok(None);
                };
                let Some(entry) = entries.get_mut(&id) else {
                    return Ok(None);
                };
                match other {
                    SidebarBrowserCommand::SetOverlays { overlays } => {
                        if overlays.len() > 16 {
                            return Err("Too many browser overlays".into());
                        }
                        if let Some(view) = entry.view.as_ref().filter(|_| entry.visible) {
                            for overlay in &overlays {
                                let rect = validate_bounds(overlay.bounds)?;
                                if !(0.0..=rect.width.min(rect.height) / 2.0)
                                    .contains(&overlay.radius)
                                {
                                    return Err("Invalid browser overlay radius".into());
                                }
                            }
                            view.set_overlays(&overlays)?;
                        }
                        None
                    }
                    SidebarBrowserCommand::Hide => {
                        if entry.visible {
                            entry.hide(now)?;
                        }
                        None
                    }
                    SidebarBrowserCommand::Navigate { url } => {
                        let url = web_url(&url).ok_or("Invalid web address")?;
                        match entry.view.as_ref() {
                            Some(view) => {
                                view.load_url(url.as_str())?;
                                let state = view.snapshot();
                                entry.record(&state);
                                Some(state)
                            }
                            None => {
                                entry.url = url.to_string();
                                Some(entry.snapshot())
                            }
                        }
                    }
                    SidebarBrowserCommand::Back
                    | SidebarBrowserCommand::Forward
                    | SidebarBrowserCommand::Reload => match entry.view.as_ref() {
                        Some(view) => {
                            match other {
                                SidebarBrowserCommand::Back => view.go_back()?,
                                SidebarBrowserCommand::Forward => view.go_forward()?,
                                SidebarBrowserCommand::Reload => view.reload()?,
                                _ => unreachable!(),
                            }
                            let state = view.snapshot();
                            entry.record(&state);
                            Some(state)
                        }
                        None => Some(entry.snapshot()),
                    },
                    SidebarBrowserCommand::Read => Some(entry.snapshot()),
                    SidebarBrowserCommand::Show { .. } | SidebarBrowserCommand::Close => {
                        unreachable!()
                    }
                }
            }
        };
        self.sweep(window_label, now);
        Ok(state)
    }

    /// Drop hidden views past the idle TTL, then trim the least recently shown
    /// hidden views until the window is back under its live-WebView budget.
    fn sweep(&mut self, window_label: &str, now: std::time::Instant) {
        let Some(entries) = self.windows.get_mut(window_label) else {
            return;
        };
        for entry in entries.values_mut() {
            if entry.visible || entry.view.is_none() {
                continue;
            }
            let Some(hidden_since) = entry.hidden_since else {
                continue;
            };
            if now
                .checked_duration_since(hidden_since)
                .is_some_and(|idle| idle >= HIDDEN_VIEW_TTL)
            {
                entry.dormantize();
            }
        }
        let mut live = entries
            .values()
            .filter(|entry| entry.view.is_some())
            .count();
        while live > MAX_LIVE_VIEWS_PER_WINDOW {
            let victim = entries
                .iter()
                .filter(|(_, entry)| entry.view.is_some() && !entry.visible)
                .min_by_key(|(_, entry)| entry.last_active)
                .map(|(id, _)| id.clone());
            let Some(victim) = victim else {
                break;
            };
            if let Some(entry) = entries.get_mut(&victim) {
                entry.dormantize();
            }
            live -= 1;
        }
    }

    fn get(&self, window_label: &str, id: &str) -> Option<&V> {
        self.windows
            .get(window_label)
            .and_then(|entries| entries.get(id))
            .and_then(|entry| entry.view.as_ref())
    }

    fn views_for(&self, window_label: &str) -> Option<impl Iterator<Item = &V>> {
        self.windows
            .get(window_label)
            .map(|entries| entries.values().filter_map(|entry| entry.view.as_ref()))
    }

    fn remove_window(&mut self, window_label: &str) {
        self.windows.remove(window_label);
    }
}

#[tauri::command]
pub async fn sidebar_browser_command(
    window: WebviewWindow,
    view_id: String,
    command: SidebarBrowserCommand,
) -> Result<Option<SidebarBrowserState>, crate::core::error::CommandError> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        // Clipping touches no credential state and must keep following the
        // portal even while another window imports cookies.
        if matches!(command, SidebarBrowserCommand::SetOverlays { .. }) {
            return apply_browser_native(&window, view_id, command)
                .await
                .map_err(Into::into);
        }
        let leaving = matches!(
            command,
            SidebarBrowserCommand::Hide | SidebarBrowserCommand::Close
        );
        let mut state = match cookie_store::STATE.try_lock() {
            Ok(state) => state,
            Err(_) => {
                if leaving {
                    // Take the native child off screen immediately. Replay the
                    // requested operation under the lock because a concurrent
                    // reset can recreate the view while we wait.
                    apply_browser_native(&window, view_id.clone(), SidebarBrowserCommand::Hide)
                        .await?;
                }
                cookie_store::STATE.lock().await
            }
        };
        if matches!(command, SidebarBrowserCommand::Show { .. }) {
            cookie_commands::desktop::ready(&window, &mut state).await?;
        }
        let sync = leaving || matches!(command, SidebarBrowserCommand::Read);
        // The shared session anchor outlives a tab. Persist after hiding or
        // closing it so a failed save cannot leave it on top of a dialog.
        let result = apply_browser_native(&window, view_id, command).await?;
        if sync {
            if let Some(store) = state.as_mut() {
                cookie_commands::desktop::sync_if_ready(&window, store).await?;
            }
        }
        Ok(result)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (window, view_id, command);
        Err("Embedded browsing is available on desktop".into())
    }
}

#[tauri::command]
pub async fn sidebar_browser_snapshot(
    window: WebviewWindow,
    view_id: String,
) -> Result<Option<crate::features::agent::models::PromptImage>, crate::core::error::CommandError> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        use base64::Engine;
        use cookie_commands::desktop::on_main;

        let label = window.label().to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let capturing = on_main(&window, move || {
            native::capture_snapshot(&label, &view_id, tx)
        })
        .await?;
        if !capturing {
            return Ok(None);
        }
        let image = tokio::time::timeout(std::time::Duration::from_secs(20), rx)
            .await
            .map_err(|_| "Browser screenshot timed out")?
            .map_err(|_| "Browser screenshot was interrupted")??;
        if image.len() > 16 * 1024 * 1024 {
            return Err("Browser screenshot is too large".into());
        }
        Ok(Some(crate::features::agent::models::PromptImage {
            data: base64::engine::general_purpose::STANDARD.encode(image),
            mime_type: "image/png".into(),
        }))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (window, view_id);
        Err("Embedded browsing is available on desktop".into())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
async fn apply_browser_native(
    window: &WebviewWindow,
    view_id: String,
    command: SidebarBrowserCommand,
) -> Result<Option<SidebarBrowserState>, String> {
    #[cfg(target_os = "windows")]
    if matches!(command, SidebarBrowserCommand::Show { .. }) {
        return with_host_environment(window, move |parent, environment| {
            native::apply_with_env(parent, view_id, command, environment)
        })
        .await;
    }
    let parent = window.clone();
    cookie_commands::desktop::on_main(window, move || native::apply(&parent, view_id, command))
        .await
}

#[cfg(target_os = "windows")]
async fn with_host_environment<T: Send + 'static>(
    window: &WebviewWindow,
    f: impl FnOnce(&WebviewWindow, native::HostContext) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    // `with_webview` runs on the host UI thread: obtain and use its WebView2
    // environment there, preserving the host data directory and COM apartment.
    window
        .with_webview(move |host| {
            let _ = tx.send(f(&parent, Some(host.environment())));
        })
        .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
async fn ensure_session(window: &WebviewWindow) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        with_host_environment(window, |parent, environment| {
            native::session(parent, environment)?;
            native::session_id(parent.label())
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let parent = window.clone();
        cookie_commands::desktop::on_main(window, move || {
            native::session(&parent, ())?;
            native::session_id(parent.label())
        })
        .await
    }
}

pub fn is_focused(window: &str) -> bool {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        native::is_focused(window)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = window;
        false
    }
}

pub fn close_window(window: &str) {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    native::close_window(window);
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    let _ = window;
}

/// Prepare a freshly created desktop window to host sidebar WebViews before it
/// is shown. On Linux/GTK, wrapping `default_vbox` inside a `gtk::Overlay`
/// while the window is still unrealized avoids detaching a live main
/// `WebKitWebView` later when the first sidebar browser tab opens.
#[cfg(target_os = "linux")]
pub fn prepare_window(window: &WebviewWindow) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = native::prepare_window(&win);
    });
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod native {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
        sync::{Arc, Mutex},
    };
    use wry::{
        dpi::{LogicalPosition, LogicalSize},
        NewWindowResponse, PageLoadEvent, PermissionResponse, Rect, WebView, WebViewBuilder,
    };

    type SelectionReply =
        tokio::sync::oneshot::Sender<Result<Option<annotation_commands::PageSelection>, String>>;

    struct SelectionRequest {
        id: String,
        reply: SelectionReply,
    }

    #[derive(Clone)]
    pub(super) struct AnnotationStamp {
        instance_id: String,
        navigation: u64,
        url: String,
    }

    struct BrowserView {
        webview: Rc<WebView>,
        #[cfg(target_os = "macos")]
        overlay_host: overlay::Host,
        clipped: Cell<bool>,
        status: Arc<Mutex<PageStatus>>,
        visible: Cell<bool>,
        bounds: Cell<ValidatedBounds>,
        instance_id: String,
        navigation: Arc<std::sync::atomic::AtomicU64>,
        selection: Arc<Mutex<Option<SelectionRequest>>>,
    }

    fn cancel_selection(selection: &Mutex<Option<SelectionRequest>>, error: Option<&str>) {
        if let Some(request) = selection.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = request.reply.send(match error {
                Some(error) => Err(error.into()),
                None => Ok(None),
            });
        }
    }

    impl Drop for BrowserView {
        fn drop(&mut self) {
            cancel_selection(&self.selection, None);
        }
    }

    #[derive(Clone)]
    struct BrowserSession {
        id: String,
        anchor: Rc<WebView>,
        #[cfg(target_os = "windows")]
        profile_name: String,
    }

    thread_local! {
        static REGISTRY: RefCell<BrowserRegistry<BrowserView>> = RefCell::default();
        static SESSIONS: RefCell<std::collections::HashMap<String, BrowserSession>> = RefCell::default();
    }

    fn to_wry_rect(rect: ValidatedBounds) -> Rect {
        Rect {
            position: LogicalPosition::new(rect.x, rect.y).into(),
            size: LogicalSize::new(rect.width, rect.height).into(),
        }
    }

    fn explain(error: wry::Error) -> String {
        platform::format_error(error)
    }

    impl BrowserSurface for BrowserView {
        fn load_url(&self, url: &str) -> Result<(), String> {
            self.webview.load_url(url).map_err(explain)
        }

        fn reload(&self) -> Result<(), String> {
            self.webview.reload().map_err(explain)
        }

        fn go_back(&self) -> Result<(), String> {
            self.webview.go_back().map_err(explain)
        }

        fn go_forward(&self) -> Result<(), String> {
            self.webview.go_forward().map_err(explain)
        }

        fn set_bounds(&self, rect: ValidatedBounds) -> Result<(), String> {
            platform::set_bounds(&self.webview, rect)?;
            self.bounds.set(rect);
            Ok(())
        }

        fn set_overlays(&self, overlays: &[SidebarBrowserOverlay]) -> Result<(), String> {
            #[cfg(target_os = "macos")]
            self.overlay_host.set(&self.webview, overlays)?;
            #[cfg(not(target_os = "macos"))]
            overlay::set(&self.webview, self.bounds.get(), overlays)?;
            self.clipped.set(!overlays.is_empty());
            Ok(())
        }

        fn set_visible(&self, visible: bool) -> Result<(), String> {
            if self.visible.get() == visible {
                return Ok(());
            }
            if self.clipped.get() {
                // A failed region update must not keep the page above a modal
                // or the next tab. Leave the flag set and retry before showing.
                if let Err(error) = self.set_overlays(&[]) {
                    if visible {
                        return Err(error);
                    }
                    log::warn!("Could not clear hidden browser overlays: {error}");
                }
            }
            if !visible {
                cancel_selection(&self.selection, None);
                let _ = self
                    .webview
                    .evaluate_script("window.__agenteroBrowserPicker?.cancel()");
            }
            platform::set_visible(&self.webview, visible)?;
            self.visible.set(visible);
            Ok(())
        }

        fn snapshot(&self) -> SidebarBrowserState {
            let (title, loading) = match self.status.lock() {
                Ok(status) => (status.title.clone(), status.loading),
                Err(poisoned) => {
                    let status = poisoned.into_inner();
                    (status.title.clone(), status.loading)
                }
            };
            let mut state = normalize_snapshot(
                self.webview.url().ok(),
                &title,
                loading,
                self.webview.can_go_back().unwrap_or(false),
                self.webview.can_go_forward().unwrap_or(false),
            );
            state.focused = platform::is_view_focused(&self.webview);
            state.clipped = self.clipped.get();
            state
        }
    }

    #[cfg(target_os = "windows")]
    pub(super) type HostContext =
        Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment>;
    #[cfg(not(target_os = "windows"))]
    type HostContext = ();

    pub(super) fn session(
        window: &WebviewWindow,
        #[allow(unused_variables)] host_ctx: HostContext,
    ) -> Result<Rc<WebView>, String> {
        if let Some(anchor) = SESSIONS.with(|sessions| {
            sessions
                .borrow()
                .get(window.label())
                .map(|session| Rc::clone(&session.anchor))
        }) {
            return Ok(anchor);
        }
        let builder = WebViewBuilder::new()
            .with_html("")
            .with_incognito(true)
            .with_visible(false)
            .with_focused(false)
            .with_devtools(false)
            .with_bounds(to_wry_rect(ValidatedBounds {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            }))
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_download_started_handler(|_, _| false);
        // Only UI anchors belong to windows. Every anchor and page uses the
        // first preview's isolated context, never the main application WebView.
        let shared = SESSIONS.with(|sessions| sessions.borrow().values().next().cloned());
        let id = shared
            .as_ref()
            .map(|session| session.id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        #[cfg(target_os = "windows")]
        let profile_name = shared
            .as_ref()
            .map(|session| session.profile_name.clone())
            .unwrap_or_else(|| format!("preview-{id}"));
        #[cfg(target_os = "windows")]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder.with_profile_name(&profile_name)
        };
        let builder = match &shared {
            Some(shared) => share_context(builder, shared)?,
            None => builder,
        };
        #[cfg(target_os = "windows")]
        let anchor = platform::build_webview(
            window,
            builder,
            if shared.is_some() { None } else { host_ctx },
        )?;
        #[cfg(not(target_os = "windows"))]
        let anchor = platform::build_webview(window, builder)?;
        let anchor = Rc::new(anchor);
        SESSIONS.with(|sessions| {
            sessions.borrow_mut().insert(
                window.label().to_owned(),
                BrowserSession {
                    id,
                    anchor: Rc::clone(&anchor),
                    #[cfg(target_os = "windows")]
                    profile_name,
                },
            );
        });
        Ok(anchor)
    }

    fn share_context<'a>(
        builder: WebViewBuilder<'a>,
        session: &BrowserSession,
    ) -> Result<WebViewBuilder<'a>, String> {
        #[cfg(target_os = "macos")]
        {
            use objc2::MainThreadMarker;
            use objc2_web_kit::WKWebViewConfiguration;
            use wry::{WebViewBuilderExtMacos, WebViewExtMacOS};
            // WKWebsiteDataStore::nonPersistentDataStore works on macOS 12.
            let configuration = unsafe {
                WKWebViewConfiguration::new(
                    MainThreadMarker::new().ok_or("Browser requires the main thread")?,
                )
            };
            unsafe {
                configuration.setWebsiteDataStore(
                    &session.anchor.webview().configuration().websiteDataStore(),
                );
            }
            Ok(builder.with_webview_configuration(configuration))
        }
        #[cfg(target_os = "windows")]
        {
            use wry::{WebViewBuilderExtWindows, WebViewExtWindows};
            Ok(builder
                .with_profile_name(&session.profile_name)
                .with_environment(session.anchor.environment()))
        }
        #[cfg(target_os = "linux")]
        {
            use wry::{WebViewBuilderExtUnix, WebViewExtUnix};
            Ok(builder.with_related_view(session.anchor.webview()))
        }
    }

    fn create(
        window: &WebviewWindow,
        id: &str,
        url: &Url,
        rect: ValidatedBounds,
        #[allow(unused_variables)] host_ctx: HostContext,
    ) -> Result<BrowserView, String> {
        let shared = SESSIONS
            .with(|sessions| sessions.borrow().get(window.label()).cloned())
            .ok_or("Browser cookies must be restored before opening a page")?;
        let load_window = window.clone();
        let load_session = shared.id.clone();
        let parent = window.clone();
        let window_label = window.label().to_owned();
        let view_id = id.to_owned();
        let status = Arc::new(Mutex::new(PageStatus::default()));
        let title_status = Arc::clone(&status);
        let load_status = Arc::clone(&status);
        let navigation = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let navigation_events = Arc::clone(&navigation);
        let selection = Arc::new(Mutex::new(None::<SelectionRequest>));
        let navigation_selection = Arc::clone(&selection);
        let ipc_selection = Arc::clone(&selection);

        let builder = WebViewBuilder::new()
            .with_url(url.as_str())
            .with_bounds(to_wry_rect(rect))
            .with_incognito(true)
            .with_visible(false)
            .with_focused(false)
            .with_devtools(false)
            .with_back_forward_navigation_gestures(true)
            .with_document_title_changed_handler(move |title| {
                if let Ok(mut guard) = title_status.lock() {
                    guard.title = normalize_title(&title);
                }
            })
            .with_on_page_load_handler(move |event, _| {
                if matches!(event, PageLoadEvent::Started) {
                    navigation_events.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    cancel_selection(
                        &navigation_selection,
                        Some("Browser page changed; select again"),
                    );
                }
                if let Ok(mut guard) = load_status.lock() {
                    guard.loading = matches!(event, PageLoadEvent::Started);
                }
                if matches!(event, PageLoadEvent::Finished) {
                    cookie_commands::desktop::sync_after_load(
                        load_window.clone(),
                        load_session.clone(),
                    );
                }
            })
            .with_initialization_script(include_str!("sidebar_browser/selection.js"))
            .with_ipc_handler(move |message| {
                if message.body().len() > 32768 {
                    return;
                }
                let Ok(payload) = serde_json::from_str::<serde_json::Value>(message.body()) else {
                    return;
                };
                let mut pending = ipc_selection.lock().unwrap_or_else(|p| p.into_inner());
                let Some(request) = pending.as_ref() else {
                    return;
                };
                if payload.get("id").and_then(|v| v.as_str()) != Some(request.id.as_str()) {
                    return;
                }
                if payload.get("type").and_then(|v| v.as_str()) == Some("cancel") {
                    if let Some(request) = pending.take() {
                        let _ = request.reply.send(Ok(None));
                    }
                    return;
                }
                if payload.get("type").and_then(|v| v.as_str()) != Some("selection") {
                    return;
                }
                let Ok(result) =
                    serde_json::from_value::<annotation_commands::PageSelection>(payload)
                else {
                    return;
                };
                if result.id != request.id || !annotation_commands::valid_selection(&result) {
                    return;
                }
                if let Some(request) = pending.take() {
                    let _ = request.reply.send(Ok(Some(result)));
                }
            })
            .with_navigation_handler(|target| allows_page_navigation(&target))
            .with_new_window_req_handler(move |target, _| {
                if let Some(url) = web_url(&target) {
                    let window_label = window_label.clone();
                    let view_id = view_id.clone();
                    let parent = parent.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = parent.run_on_main_thread(move || {
                            REGISTRY.with(|registry| {
                                let registry = registry.borrow();
                                if let Some(view) = registry.get(&window_label, &view_id) {
                                    let _ = view.load_url(url.as_str());
                                }
                            });
                        });
                    });
                }
                NewWindowResponse::Deny
            })
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_download_started_handler(|_, _| false);

        let builder = share_context(builder, &shared)?;
        #[cfg(target_os = "windows")]
        let webview = platform::build_webview(window, builder, None)?;
        #[cfg(not(target_os = "windows"))]
        let webview = platform::build_webview(window, builder)?;
        Ok(BrowserView {
            #[cfg(target_os = "macos")]
            overlay_host: overlay::Host::new(&webview)?,
            clipped: Cell::new(false),
            webview: Rc::new(webview),
            status,
            visible: Cell::new(false),
            bounds: Cell::new(rect),
            instance_id: uuid::Uuid::new_v4().to_string(),
            navigation,
            selection,
        })
    }

    pub fn apply(
        window: &WebviewWindow,
        id: String,
        command: SidebarBrowserCommand,
    ) -> Result<Option<SidebarBrowserState>, String> {
        #[cfg(target_os = "windows")]
        {
            apply_with_env(window, id, command, None)
        }
        #[cfg(not(target_os = "windows"))]
        {
            REGISTRY.with(|registry| {
                registry
                    .borrow_mut()
                    .apply(window.label(), id, command, |view_id, url, rect| {
                        create(window, view_id, url, rect, ())
                    })
            })
        }
    }

    #[cfg(target_os = "windows")]
    pub fn apply_with_env(
        window: &WebviewWindow,
        id: String,
        command: SidebarBrowserCommand,
        environment: HostContext,
    ) -> Result<Option<SidebarBrowserState>, String> {
        let mut environment = environment;
        REGISTRY.with(|registry| {
            registry
                .borrow_mut()
                .apply(window.label(), id, command, |view_id, url, rect| {
                    create(window, view_id, url, rect, environment.take())
                })
        })
    }

    pub fn is_focused(window: &str) -> bool {
        REGISTRY.with(|registry| {
            registry
                .borrow()
                .views_for(window)
                .is_some_and(|mut views| views.any(|view| platform::is_view_focused(&view.webview)))
        })
    }

    pub(super) fn capture_snapshot(
        window: &str,
        view_id: &str,
        reply: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
    ) -> Result<bool, String> {
        let view = REGISTRY.with(|registry| {
            registry
                .borrow()
                .get(window, view_id)
                .filter(|view| view.visible.get())
                .map(|view| Rc::clone(&view.webview))
        });
        let Some(view) = view else {
            return Ok(false);
        };
        screenshot_native::capture(&view, reply)?;
        Ok(true)
    }

    pub(super) fn start_annotation(
        window: &str,
        view_id: &str,
        mut ui: annotation_commands::BrowserAnnotationUi,
        reply: SelectionReply,
    ) -> Result<AnnotationStamp, String> {
        if ui.types.len() > 32
            || ui
                .types
                .iter()
                .any(|(key, value)| key.chars().count() > 32 || value.chars().count() > 64)
        {
            return Err("Invalid browser annotation UI types".into());
        }
        for label in [&mut ui.primary, &mut ui.primary_foreground] {
            *label = label.chars().take(200).collect();
        }
        REGISTRY.with(|registry| {
            let registry = registry.borrow();
            let view = registry
                .get(window, view_id)
                .ok_or("Browser page is unavailable")?;
            if !view.visible.get() || view.snapshot().loading {
                return Err("Wait for the browser page to load".into());
            }
            let stamp = AnnotationStamp {
                instance_id: view.instance_id.clone(),
                navigation: view.navigation.load(std::sync::atomic::Ordering::Relaxed),
                url: view.snapshot().url,
            };
            cancel_selection(&view.selection, None);
            let id = uuid::Uuid::new_v4().to_string();
            let args = serde_json::json!([id, ui]);
            *view.selection.lock().unwrap_or_else(|p| p.into_inner()) =
                Some(SelectionRequest { id, reply });
            if view
                .webview
                .evaluate_script(&format!("window.__agenteroBrowserPicker.start(...{args})"))
                .is_err()
            {
                cancel_selection(&view.selection, None);
                return Err("Cannot start browser annotation".into());
            }
            Ok(stamp)
        })
    }

    pub(super) fn cancel_annotation(window: &str, view_id: &str) {
        REGISTRY.with(|registry| {
            if let Some(view) = registry.borrow().get(window, view_id) {
                cancel_selection(&view.selection, None);
                let _ = view
                    .webview
                    .evaluate_script("window.__agenteroBrowserPicker?.cancel()");
            }
        });
    }

    pub(super) fn validate_annotation(
        window: &str,
        view_id: &str,
        stamp: &AnnotationStamp,
    ) -> Result<(), String> {
        REGISTRY.with(|registry| {
            let registry = registry.borrow();
            let view = registry
                .get(window, view_id)
                .ok_or("Browser page changed; select again")?;
            if !view.visible.get()
                || view.instance_id != stamp.instance_id
                || view.navigation.load(std::sync::atomic::Ordering::Relaxed) != stamp.navigation
                || view.snapshot().url != stamp.url
            {
                return Err("Browser page changed; select again".into());
            }
            Ok(())
        })
    }

    pub(super) fn capture_annotation(
        window: &str,
        view_id: &str,
        stamp: &AnnotationStamp,
        reply: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
    ) -> Result<(Url, String), String> {
        validate_annotation(window, view_id, stamp)?;
        let (view, state) = REGISTRY.with(|registry| {
            let registry = registry.borrow();
            let view = registry
                .get(window, view_id)
                .ok_or("Browser page is unavailable")?;
            Ok::<_, String>((Rc::clone(&view.webview), view.snapshot()))
        })?;
        let url = web_url(&state.url).ok_or("Browser page is unavailable")?;
        screenshot_native::capture(&view, reply)?;
        Ok((url, state.title))
    }

    pub(super) fn annotation_geometry(
        window: &str,
        view_id: &str,
        reply: tokio::sync::oneshot::Sender<String>,
    ) -> Result<(), String> {
        REGISTRY.with(|registry| {
            let registry = registry.borrow();
            let view = registry
                .get(window, view_id)
                .ok_or("Browser page is unavailable")?;
            let reply = Mutex::new(Some(reply));
            view.webview
                .evaluate_script_with_callback(
                    "JSON.stringify(window.__agenteroBrowserPicker.geometry())",
                    move |value| {
                        if let Some(reply) = reply.lock().unwrap_or_else(|p| p.into_inner()).take()
                        {
                            let _ = reply.send(value);
                        }
                    },
                )
                .map_err(|_| "Cannot read browser viewport".to_owned())
        })
    }

    pub(super) fn session_id(window: &str) -> Result<String, String> {
        SESSIONS
            .with(|sessions| {
                sessions
                    .borrow()
                    .get(window)
                    .map(|session| session.id.clone())
            })
            .ok_or_else(|| "Browser session is unavailable".into())
    }

    pub(super) fn session_view(window: &str) -> Result<Rc<WebView>, String> {
        SESSIONS
            .with(|sessions| {
                sessions
                    .borrow()
                    .get(window)
                    .map(|session| Rc::clone(&session.anchor))
            })
            .ok_or_else(|| "Browser session is unavailable".into())
    }

    pub(super) fn browser_url(window: &str, view_id: &str) -> Result<Url, String> {
        REGISTRY
            .with(|registry| {
                registry
                    .borrow()
                    .windows
                    .get(window)
                    .and_then(|views| views.get(view_id))
                    .and_then(|entry| web_url(&entry.snapshot().url))
            })
            .ok_or_else(|| "Browser page is unavailable".into())
    }

    pub(super) fn reload_pages() -> Result<(), String> {
        // Do not keep the registry borrowed across native calls/callbacks.
        let views: Vec<_> = REGISTRY.with(|registry| {
            registry
                .borrow()
                .windows
                .values()
                .flat_map(|entries| entries.values())
                .filter_map(|entry| entry.view.as_ref())
                .map(|view| Rc::clone(&view.webview))
                .collect()
        });
        let mut error = None;
        for view in views {
            if let Err(failure) = view.reload().map_err(explain) {
                error.get_or_insert(failure);
            }
        }
        error.map_or(Ok(()), Err)
    }

    pub(super) struct Reopen {
        pub window: String,
        pub id: String,
        pub url: String,
        pub bounds: SidebarBrowserBounds,
        pub visible: bool,
    }

    pub(super) fn reset_sessions() -> Vec<Reopen> {
        cookie_commands::desktop::discard_all();
        let mut pages = Vec::new();
        REGISTRY.with(|registry| {
            for (window, entries) in &mut registry.borrow_mut().windows {
                for (id, entry) in entries {
                    if let Some(view) = &entry.view {
                        let bounds = view.bounds.get();
                        let current_url = entry.snapshot().url;
                        let url = if web_url(&current_url).is_some() {
                            current_url
                        } else {
                            entry.url.clone()
                        };
                        pages.push(Reopen {
                            window: window.clone(),
                            id: id.clone(),
                            url,
                            bounds: SidebarBrowserBounds {
                                x: bounds.x,
                                y: bounds.y,
                                width: bounds.width,
                                height: bounds.height,
                            },
                            visible: entry.visible,
                        });
                    }
                    entry.dormantize();
                }
            }
        });
        // All stores are nonpersistent. Dropping every anchor/page discards all
        // site data; new anchors get a new shared id/profile (invalidating tokens).
        SESSIONS.with(|sessions| sessions.borrow_mut().clear());
        pages.sort_by_key(|page| page.visible);
        pages
    }

    pub fn close_window(window: &str) {
        cookie_commands::discard_window(window);
        REGISTRY.with(|registry| {
            registry.borrow_mut().remove_window(window);
        });
        SESSIONS.with(|sessions| {
            sessions.borrow_mut().remove(window);
        });
        platform::cleanup_window(window);
    }

    #[cfg(target_os = "linux")]
    pub fn prepare_window(window: &WebviewWindow) -> Result<(), String> {
        platform::prepare_window(window)
    }

    #[cfg(target_os = "macos")]
    mod platform {
        use super::{to_wry_rect, ValidatedBounds};
        use objc2_app_kit::NSView;
        use tauri::WebviewWindow;
        use wry::{WebView, WebViewBuilder, WebViewExtMacOS};

        pub fn format_error(error: wry::Error) -> String {
            error.to_string()
        }

        pub fn build_webview(
            window: &WebviewWindow,
            builder: WebViewBuilder<'_>,
        ) -> Result<WebView, String> {
            builder.build_as_child(window).map_err(format_error)
        }

        pub fn set_bounds(view: &WebView, rect: ValidatedBounds) -> Result<(), String> {
            view.set_bounds(to_wry_rect(rect)).map_err(format_error)
        }

        pub fn set_visible(view: &WebView, visible: bool) -> Result<(), String> {
            view.set_visible(visible).map_err(format_error)
        }

        pub fn is_view_focused(view: &WebView) -> bool {
            let wk = view.webview();
            if wk.isHiddenOrHasHiddenAncestor() {
                return false;
            }
            let Some(responder) = wk.window().and_then(|window| window.firstResponder()) else {
                return false;
            };
            responder
                .downcast::<NSView>()
                .is_ok_and(|responder| responder.isDescendantOf(&wk))
        }

        pub fn cleanup_window(_window: &str) {}
    }

    #[cfg(target_os = "windows")]
    mod platform {
        use super::{to_wry_rect, ValidatedBounds};
        use tauri::WebviewWindow;
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment;
        use windows::Win32::UI::{
            Input::KeyboardAndMouse::GetFocus,
            WindowsAndMessaging::{IsChild, IsWindowVisible},
        };
        use wry::{WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

        pub fn format_error(error: wry::Error) -> String {
            match error {
                wry::Error::WebView2Error(inner) => {
                    format!("WebView2 runtime error: {inner}")
                }
                other => other.to_string(),
            }
        }

        pub fn build_webview(
            window: &WebviewWindow,
            mut builder: WebViewBuilder<'_>,
            environment: Option<ICoreWebView2Environment>,
        ) -> Result<WebView, String> {
            // Reuse the host window's WebView2 environment so child views share the
            // app's writable data directory instead of initializing beside the
            // executable (which can fail under Program Files), while keeping site
            // state isolated via `with_incognito(true)`.
            if let Some(environment) = environment {
                builder = builder.with_environment(environment);
            }
            builder.build_as_child(window).map_err(format_error)
        }

        pub fn set_bounds(view: &WebView, rect: ValidatedBounds) -> Result<(), String> {
            view.set_bounds(to_wry_rect(rect)).map_err(format_error)
        }

        pub fn set_visible(view: &WebView, visible: bool) -> Result<(), String> {
            view.set_visible(visible).map_err(format_error)
        }

        pub fn is_view_focused(view: &WebView) -> bool {
            let hwnd = view.hwnd();
            unsafe {
                if !IsWindowVisible(hwnd).as_bool() {
                    return false;
                }
                let focused = GetFocus();
                !focused.is_invalid() && (focused == hwnd || IsChild(hwnd, focused).as_bool())
            }
        }

        pub fn cleanup_window(_window: &str) {}
    }

    #[cfg(target_os = "linux")]
    mod platform {
        use super::ValidatedBounds;
        use gtk::{prelude::*, OverlaySignals, Rectangle};
        use std::{cell::RefCell, collections::HashMap, rc::Rc};
        use tauri::WebviewWindow;
        use wry::{WebView, WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};

        struct OverlayHost {
            overlay: gtk::Overlay,
            /// Logical rectangles keyed by each child `GtkWidget` pointer so
            /// `get-child-position` allocates overlay children directly without
            /// inflating `GtkOverlay`'s minimum window size via margins.
            rects: Rc<RefCell<HashMap<usize, Rectangle>>>,
        }

        thread_local! {
            static OVERLAY_HOSTS: RefCell<HashMap<String, OverlayHost>> = RefCell::default();
        }

        pub fn format_error(error: wry::Error) -> String {
            error.to_string()
        }

        fn widget_key(widget: &impl IsA<gtk::Widget>) -> usize {
            widget.as_ref().as_ptr() as usize
        }

        fn to_gtk_rect(rect: ValidatedBounds) -> Rectangle {
            Rectangle::new(
                rect.x.round() as i32,
                rect.y.round() as i32,
                rect.width.round().max(1.0) as i32,
                rect.height.round().max(1.0) as i32,
            )
        }

        /// Ensure the Tauri window has a `gtk::Overlay` wrapping its existing
        /// `default_vbox`, so each sidebar WebView can be mounted as its own
        /// positioned overlay child on both X11 and Wayland without creating a
        /// second top-level window, calling X11-only child-window APIs, or
        /// covering the workspace with a full-window input surface.
        fn ensure_overlay_host(
            window: &WebviewWindow,
        ) -> Result<(gtk::Overlay, Rc<RefCell<HashMap<usize, Rectangle>>>), String> {
            let label = window.label().to_owned();
            if let Some(existing) = OVERLAY_HOSTS.with(|hosts| {
                hosts
                    .borrow()
                    .get(&label)
                    .map(|host| (host.overlay.clone(), Rc::clone(&host.rects)))
            }) {
                return Ok(existing);
            }

            let gtk_window = window
                .gtk_window()
                .map_err(|error| format!("GTK host window unavailable: {error}"))?;
            let vbox = window
                .default_vbox()
                .map_err(|error| format!("GTK default container unavailable: {error}"))?;

            // Wrap the existing `default_vbox` inside a `gtk::Overlay` once so
            // Tauri's main WebView keeps its container while sidebar WebViews
            // float only over the right-sidebar rect in logical GTK coordinates.
            let overlay = if let Some(existing_overlay) = vbox
                .parent()
                .and_then(|parent| parent.downcast::<gtk::Overlay>().ok())
            {
                existing_overlay
            } else {
                // Keep a strong GObject reference to `vbox` while detaching it
                // from `gtk_window` and reattaching it as the overlay base child.
                let overlay = gtk::Overlay::new();
                overlay.set_hexpand(true);
                overlay.set_vexpand(true);
                gtk_window.remove(&vbox);
                overlay.add(&vbox);
                gtk_window.add(&overlay);
                overlay.show();
                vbox.show();
                overlay
            };

            let rects: Rc<RefCell<HashMap<usize, Rectangle>>> =
                Rc::new(RefCell::new(HashMap::new()));
            let rects_for_signal = Rc::clone(&rects);
            overlay.connect_get_child_position(move |_overlay, widget| {
                rects_for_signal.borrow().get(&widget_key(widget)).cloned()
            });

            OVERLAY_HOSTS.with(|hosts| {
                hosts.borrow_mut().insert(
                    label,
                    OverlayHost {
                        overlay: overlay.clone(),
                        rects: Rc::clone(&rects),
                    },
                );
            });
            Ok((overlay, rects))
        }

        pub fn prepare_window(window: &WebviewWindow) -> Result<(), String> {
            ensure_overlay_host(window).map(|_| ())
        }

        pub fn build_webview(
            window: &WebviewWindow,
            builder: WebViewBuilder<'_>,
        ) -> Result<WebView, String> {
            let (overlay, rects) = ensure_overlay_host(window)?;
            // Build inside a transient `gtk::Box` (not `gtk::Fixed`, so wry
            // does not leave `is_in_fixed_parent` set for a removed parent),
            // then mount the resulting `WebKitWebView` directly onto
            // `gtk::Overlay` via `add_overlay` so it floats above `default_vbox`
            // with input restricted strictly to its allocated sidebar rectangle
            // on both X11 and Wayland.
            let staging = gtk::Box::new(gtk::Orientation::Vertical, 0);
            let webview = builder.build_gtk(&staging).map_err(format_error)?;
            let webkit_view = webview.webview();
            staging.remove(&webkit_view);
            // `no_show_all` prevents any parent `show_all()` from revealing a
            // hidden sidebar tab behind the registry's back.
            webkit_view.set_no_show_all(true);
            webkit_view.set_size_request(0, 0);
            let key = widget_key(&webkit_view);
            let rects_for_destroy = Rc::clone(&rects);
            webkit_view.connect_destroy(move |_| {
                rects_for_destroy.borrow_mut().remove(&key);
            });
            overlay.add_overlay(&webkit_view);
            webkit_view.hide();
            Ok(webview)
        }

        pub fn set_bounds(view: &WebView, rect: ValidatedBounds) -> Result<(), String> {
            let gtk_rect = to_gtk_rect(rect);
            let webkit_view = view.webview();
            let key = widget_key(&webkit_view);

            // Store exact `(x, y, width, height)` for `GtkOverlay`'s
            // `get-child-position` signal instead of using margins +
            // `set_size_request`, which would inflate the window's minimum size
            // and block shrinking the window narrower than `x + width`.
            if let Some(overlay) = webkit_view
                .parent()
                .and_then(|parent| parent.downcast::<gtk::Overlay>().ok())
            {
                OVERLAY_HOSTS.with(|hosts| {
                    for host in hosts.borrow().values() {
                        if host.overlay == overlay {
                            host.rects.borrow_mut().insert(key, gtk_rect);
                            break;
                        }
                    }
                });
                overlay.queue_allocate();
            }
            webkit_view.queue_allocate();
            Ok(())
        }

        pub fn set_visible(view: &WebView, visible: bool) -> Result<(), String> {
            let webkit_view = view.webview();
            if visible {
                webkit_view.show();
                if let Some(overlay) = webkit_view
                    .parent()
                    .and_then(|parent| parent.downcast::<gtk::Overlay>().ok())
                {
                    overlay.queue_allocate();
                }
            } else {
                webkit_view.hide();
            }
            Ok(())
        }

        pub fn is_view_focused(view: &WebView) -> bool {
            let webkit_view = view.webview();
            webkit_view.is_visible() && webkit_view.has_focus()
        }

        pub fn cleanup_window(window: &str) {
            OVERLAY_HOSTS.with(|hosts| {
                hosts.borrow_mut().remove(window);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Debug, Default)]
    struct MockViewState {
        url: String,
        title: String,
        loading: bool,
        can_go_back: bool,
        can_go_forward: bool,
        visible: bool,
        bounds: Option<ValidatedBounds>,
        ops: Vec<String>,
    }

    struct MockSurface {
        state: RefCell<MockViewState>,
    }

    impl MockSurface {
        fn new(url: &str, rect: ValidatedBounds) -> Self {
            Self {
                state: RefCell::new(MockViewState {
                    url: url.to_owned(),
                    title: "Example".to_owned(),
                    loading: false,
                    can_go_back: false,
                    can_go_forward: false,
                    visible: false,
                    bounds: Some(rect),
                    ops: Vec::new(),
                }),
            }
        }
    }

    impl BrowserSurface for MockSurface {
        fn load_url(&self, url: &str) -> Result<(), String> {
            let mut state = self.state.borrow_mut();
            state.url = url.to_owned();
            state.can_go_back = true;
            state.ops.push(format!("load:{url}"));
            Ok(())
        }

        fn reload(&self) -> Result<(), String> {
            self.state.borrow_mut().ops.push("reload".into());
            Ok(())
        }

        fn go_back(&self) -> Result<(), String> {
            let mut state = self.state.borrow_mut();
            state.can_go_back = false;
            state.can_go_forward = true;
            state.ops.push("back".into());
            Ok(())
        }

        fn go_forward(&self) -> Result<(), String> {
            let mut state = self.state.borrow_mut();
            state.can_go_back = true;
            state.can_go_forward = false;
            state.ops.push("forward".into());
            Ok(())
        }

        fn set_bounds(&self, rect: ValidatedBounds) -> Result<(), String> {
            self.state.borrow_mut().bounds = Some(rect);
            Ok(())
        }

        fn set_overlays(&self, _overlays: &[SidebarBrowserOverlay]) -> Result<(), String> {
            Ok(())
        }

        fn set_visible(&self, visible: bool) -> Result<(), String> {
            self.state.borrow_mut().visible = visible;
            Ok(())
        }

        fn snapshot(&self) -> SidebarBrowserState {
            let state = self.state.borrow();
            normalize_snapshot(
                Some(state.url.clone()),
                &state.title,
                state.loading,
                state.can_go_back,
                state.can_go_forward,
            )
        }
    }

    fn sample_bounds() -> SidebarBrowserBounds {
        SidebarBrowserBounds {
            x: 120.0,
            y: 40.0,
            width: 480.0,
            height: 720.0,
        }
    }

    #[test]
    fn browser_selection_rejects_invalid_geometry_and_unbounded_page_messages() {
        let mut selection = annotation_commands::PageSelection {
            id: "demo".into(),
            mode: annotation_commands::BrowserAnnotationMode::Element,
            text: "A local test paragraph".into(),
            element_type: "paragraph".into(),
            selector: Some("#claim".into()),
            rect: annotation_commands::BrowserAnnotationRect {
                x: 20.0,
                y: 30.0,
                width: 80.0,
                height: 50.0,
            },
            viewport: annotation_commands::BrowserAnnotationViewport {
                width: 640.0,
                height: 480.0,
            },
            scroll_x: 0.0,
            scroll_y: 100.0,
        };
        assert!(annotation_commands::valid_selection(&selection));
        selection.rect.x = -1.0;
        assert!(!annotation_commands::valid_selection(&selection));
        selection.rect.x = 600.0;
        assert!(!annotation_commands::valid_selection(&selection));
        selection.rect.x = 20.0;
        selection.viewport.width = f64::NAN;
        assert!(!annotation_commands::valid_selection(&selection));
        selection.viewport.width = 640.0;
        selection.text = "x".repeat(4001);
        assert!(!annotation_commands::valid_selection(&selection));
        selection.text.clear();
        selection.element_type = "x".repeat(32);
        assert!(annotation_commands::valid_selection(&selection));
        selection.element_type.push('x');
        assert!(!annotation_commands::valid_selection(&selection));
    }

    #[test]
    fn cookie_snapshot_encrypts_credentials_and_authenticates_before_restoring() {
        cookie_store::test_encrypted_roundtrip();
    }

    #[test]
    fn cookie_domain_clear_is_exact_while_clear_site_retains_parent_scope() {
        let domain = cookie_file::normalize_domain(".Login.Example.org").unwrap();
        let exact = cookie_native::Filter::Domain(domain);
        assert!(exact.matches(".login.example.org"));
        assert!(exact.matches("LOGIN.EXAMPLE.ORG"));
        assert!(!exact.matches(".example.org"));
        assert!(!exact.matches("other.example.org"));
        assert!(!exact.matches("child.login.example.org"));
        let site = cookie_native::Filter::Site("login.example.org".into());
        assert!(site.matches(".example.org"));
        assert!(!site.matches("example.org"));
    }

    #[test]
    fn cookie_settings_commands_do_not_need_a_page_or_expose_credentials() {
        use cookie_commands::{BrowserCookieCommand, BrowserCookieResult};
        assert!(matches!(
            serde_json::from_str::<BrowserCookieCommand>(r#"{"kind":"list"}"#).unwrap(),
            BrowserCookieCommand::List
        ));
        assert!(matches!(
            serde_json::from_str::<BrowserCookieCommand>(
                r#"{"kind":"clearDomain","domain":"example.org"}"#
            )
            .unwrap(),
            BrowserCookieCommand::ClearDomain { .. }
        ));
        assert_eq!(
            serde_json::to_value(BrowserCookieResult::Sites(Vec::new())).unwrap(),
            serde_json::json!({"kind": "sites", "data": []})
        );
    }

    #[test]
    fn cookie_files_preserve_session_host_scope_and_same_site() {
        let parsed = cookie_file::parse(r#"[{"name":"session","value":"demo","domain":"localhost","path":"/","hostOnly":true,"httpOnly":true,"secure":false,"session":true,"expirationDate":1,"sameSite":null},{"name":"domain","value":"","domain":".example.org","path":"/read","secure":true,"sameSite":"no_restriction","expirationDate":2000.9}]"#, 1000).unwrap();
        assert_eq!(parsed.cookies.len(), 2);
        assert!(parsed.issues.is_empty());
        assert!(parsed.cookies[0].host_only);
        assert!(parsed.cookies[0].http_only);
        assert_eq!(parsed.cookies[0].expires, None);
        assert_eq!(parsed.cookies[0].same_site, None);
        assert!(!parsed.cookies[1].host_only);
        assert_eq!(parsed.cookies[1].domain, "example.org");
        assert_eq!(parsed.cookies[1].expires, Some(2000));
        assert_eq!(
            parsed.cookies[1].same_site,
            Some(wry::cookie::SameSite::None)
        );
    }

    #[test]
    fn netscape_cookie_files_keep_http_only_and_zero_expiry() {
        let parsed = cookie_file::parse("# Netscape HTTP Cookie File\n#HttpOnly_localhost\tFALSE\t/\tFALSE\t0\tsession\tdemo\n.example.org\tTRUE\t/read\tTRUE\t2000\tempty\t\n", 1000).unwrap();
        assert_eq!(parsed.cookies.len(), 2);
        assert!(parsed.cookies[0].http_only);
        assert!(parsed.cookies[0].host_only);
        assert_eq!(parsed.cookies[0].expires, None);
        assert!(!parsed.cookies[1].host_only);
        assert_eq!(parsed.cookies[1].value, "");
    }

    #[test]
    fn cookie_files_reject_unsafe_and_unsupported_entries_without_credentials_in_errors() {
        let parsed = cookie_file::parse(r#"[{"name":"p","value":"private-demo","domain":"example.org","path":"/","partitionKey":{"topLevelSite":"https://example.org"}},{"name":"__Host-p","value":"private-demo","domain":".example.org","hostOnly":false,"path":"/","secure":true},{"name":"p","value":"private-demo","domain":"example.org","path":"/","expirationDate":999},{"name":"p","value":"private-demo\n","domain":"example.org","path":"/"}]"#, 1000).unwrap();
        assert!(parsed.cookies.is_empty());
        assert_eq!(
            parsed
                .issues
                .iter()
                .map(|issue| issue.reason.as_str())
                .collect::<Vec<_>>(),
            ["partitioned", "invalid", "expired", "invalid"]
        );
        assert!(!serde_json::to_string(&parsed.issues)
            .unwrap()
            .contains("private-demo"));
        let error = cookie_file::parse(r#"{"cookies":[{"value":"private-demo"}]}"#, 1000)
            .err()
            .unwrap();
        assert!(!error.contains("private-demo"));
        assert!(cookie_file::parse("session=private-demo", 1000).is_err());
    }

    #[test]
    fn cookie_files_bound_input_size_and_row_count() {
        assert!(cookie_file::parse(&"x".repeat(cookie_file::MAX_FILE_BYTES + 1), 1000).is_err());
        assert!(cookie_file::parse(
            &format!(
                "[{}]",
                vec!["{}"; cookie_file::MAX_COOKIE_ROWS + 1].join(",")
            ),
            1000
        )
        .is_err());
        assert!(cookie_file::parse(
            &format!("[{}]", vec!["{}"; cookie_file::MAX_COOKIE_ROWS].join(",")),
            1000
        )
        .is_ok());
        for domain in [
            "https://example.org",
            "example.org:443",
            "..example.org",
            "*.example.org",
            "example.org/path",
        ] {
            let input =
                serde_json::json!([{ "name": "demo", "value": "", "domain": domain, "path": "/" }]);
            assert!(cookie_file::parse(&input.to_string(), 1000)
                .unwrap()
                .cookies
                .is_empty());
        }
    }

    #[test]
    fn rejects_privileged_schemes_and_embedded_credentials() {
        for raw in [
            "file:///tmp/paper",
            "agentero://localhost/",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
            "https://user:pass@example.org/",
            "https://user@example.org/",
            "http://:pass@example.org/",
            "https://",
        ] {
            assert!(web_url(raw).is_none(), "{raw}");
        }
        assert!(web_url("https://example.org/paper").is_some());
        assert!(web_url("http://localhost:8080/docs").is_some());
    }

    #[test]
    fn validates_bounds_rejecting_invalid_or_empty_rects() {
        assert!(validate_bounds(sample_bounds()).is_ok());
        for invalid in [
            SidebarBrowserBounds {
                x: -1.0,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            },
            SidebarBrowserBounds {
                x: 0.0,
                y: f64::NAN,
                width: 100.0,
                height: 100.0,
            },
            SidebarBrowserBounds {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 100.0,
            },
            SidebarBrowserBounds {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 32769.0,
            },
        ] {
            assert_eq!(
                validate_bounds(invalid).unwrap_err(),
                "Invalid browser bounds"
            );
        }
    }

    #[test]
    fn normalizes_snapshot_url_and_truncates_long_title() {
        let long_title = "a".repeat(300);
        let state = normalize_snapshot(
            Some("file:///etc/passwd".into()),
            &long_title,
            true,
            true,
            false,
        );
        assert_eq!(state.url, "");
        assert_eq!(state.title.chars().count(), MAX_TITLE_CHARS);
        assert!(state.loading);
        assert!(state.can_go_back);
        assert!(!state.can_go_forward);
    }

    #[test]
    fn registry_lifecycle_hides_siblings_and_handles_missing_views_idempotently() {
        let mut registry = BrowserRegistry::<MockSurface>::default();

        // Commands on an unknown view are no-ops.
        assert_eq!(
            registry
                .apply(
                    "main",
                    "missing".into(),
                    SidebarBrowserCommand::Read,
                    |_, _, _| { unreachable!() }
                )
                .unwrap(),
            None
        );
        assert_eq!(
            registry
                .apply(
                    "main",
                    "missing".into(),
                    SidebarBrowserCommand::Close,
                    |_, _, _| { unreachable!() }
                )
                .unwrap(),
            None
        );

        // Showing first view creates and reveals it.
        let first = registry
            .apply(
                "main",
                "v1".into(),
                SidebarBrowserCommand::Show {
                    url: "https://example.org".into(),
                    bounds: sample_bounds(),
                },
                |_, url, rect| Ok(MockSurface::new(url.as_str(), rect)),
            )
            .unwrap()
            .expect("show returns state");
        assert_eq!(first.url, "https://example.org/");
        assert!(registry.get("main", "v1").unwrap().state.borrow().visible);

        // Showing second view hides the first.
        registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Show {
                    url: "https://example.com".into(),
                    bounds: sample_bounds(),
                },
                |_, url, rect| Ok(MockSurface::new(url.as_str(), rect)),
            )
            .unwrap();
        assert!(!registry.get("main", "v1").unwrap().state.borrow().visible);
        assert!(registry.get("main", "v2").unwrap().state.borrow().visible);

        // Navigate rejects non-HTTP(S) URLs without mutating the view.
        assert_eq!(
            registry
                .apply(
                    "main",
                    "v2".into(),
                    SidebarBrowserCommand::Navigate {
                        url: "javascript:alert(1)".into(),
                    },
                    |_, _, _| unreachable!(),
                )
                .unwrap_err(),
            "Invalid web address"
        );

        // Valid navigate, back, forward, reload update view state.
        let nav = registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Navigate {
                    url: "https://example.org/docs".into(),
                },
                |_, _, _| unreachable!(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(nav.url, "https://example.org/docs");
        assert!(nav.can_go_back);

        let back = registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Back,
                |_, _, _| unreachable!(),
            )
            .unwrap()
            .unwrap();
        assert!(!back.can_go_back);
        assert!(back.can_go_forward);

        let fwd = registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Forward,
                |_, _, _| unreachable!(),
            )
            .unwrap()
            .unwrap();
        assert!(fwd.can_go_back);
        assert!(!fwd.can_go_forward);

        registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Reload,
                |_, _, _| unreachable!(),
            )
            .unwrap();
        assert_eq!(
            registry.get("main", "v2").unwrap().state.borrow().ops,
            vec!["load:https://example.org/docs", "back", "forward", "reload"]
        );

        // Hide hides view and returns None.
        assert_eq!(
            registry
                .apply(
                    "main",
                    "v2".into(),
                    SidebarBrowserCommand::Hide,
                    |_, _, _| { unreachable!() }
                )
                .unwrap(),
            None
        );
        assert!(!registry.get("main", "v2").unwrap().state.borrow().visible);

        // Close and window teardown clean up entries idempotently.
        registry
            .apply(
                "main",
                "v2".into(),
                SidebarBrowserCommand::Close,
                |_, _, _| unreachable!(),
            )
            .unwrap();
        assert!(registry.get("main", "v2").is_none());
        registry.remove_window("main");
        assert!(registry.get("main", "v1").is_none());
    }

    #[test]
    fn registry_propagates_creation_and_show_validation_errors() {
        let mut registry = BrowserRegistry::<MockSurface>::default();

        assert_eq!(
            registry
                .apply(
                    "main",
                    "v1".into(),
                    SidebarBrowserCommand::Show {
                        url: "file:///tmp/x".into(),
                        bounds: sample_bounds(),
                    },
                    |_, _, _| unreachable!(),
                )
                .unwrap_err(),
            "Invalid web address"
        );

        assert_eq!(
            registry
                .apply(
                    "main",
                    "v1".into(),
                    SidebarBrowserCommand::Show {
                        url: "https://example.org".into(),
                        bounds: sample_bounds(),
                    },
                    |_, _, _| Err("WebView2 runtime unavailable".into()),
                )
                .unwrap_err(),
            "WebView2 runtime unavailable"
        );
        assert!(registry.get("main", "v1").is_none());
    }

    fn live_views<V>(registry: &BrowserRegistry<V>) -> usize {
        registry
            .windows
            .get("main")
            .map(|entries| {
                entries
                    .values()
                    .filter(|entry| entry.view.is_some())
                    .count()
            })
            .unwrap_or_default()
    }

    #[test]
    fn registry_dormantizes_least_recent_hidden_views_over_budget() {
        let mut registry = BrowserRegistry::<MockSurface>::default();
        let mut created = 0;
        for page in 1..=4 {
            registry
                .apply(
                    "main",
                    format!("v{page}"),
                    SidebarBrowserCommand::Show {
                        url: format!("https://example.org/{page}"),
                        bounds: sample_bounds(),
                    },
                    |_, url, rect| {
                        created += 1;
                        Ok(MockSurface::new(url.as_str(), rect))
                    },
                )
                .unwrap();
        }
        assert_eq!(created, 4);
        assert_eq!(live_views(&registry), MAX_LIVE_VIEWS_PER_WINDOW);
        assert!(registry.get("main", "v1").is_none());

        let retained = registry
            .apply(
                "main",
                "v1".into(),
                SidebarBrowserCommand::Read,
                |_, _, _| unreachable!(),
            )
            .unwrap()
            .expect("dormant view keeps state");
        assert_eq!(retained.url, "https://example.org/1");
        assert_eq!(retained.title, "Example");
        assert!(!retained.loading);

        registry
            .apply(
                "main",
                "v1".into(),
                SidebarBrowserCommand::Show {
                    url: "https://example.org/1".into(),
                    bounds: sample_bounds(),
                },
                |_, url, rect| {
                    created += 1;
                    Ok(MockSurface::new(url.as_str(), rect))
                },
            )
            .unwrap();
        assert_eq!(created, 5);
        assert_eq!(live_views(&registry), MAX_LIVE_VIEWS_PER_WINDOW);
    }

    #[test]
    fn registry_dormantizes_views_hidden_past_ttl() {
        let mut registry = BrowserRegistry::<MockSurface>::default();
        for page in 1..=2 {
            registry
                .apply(
                    "main",
                    format!("v{page}"),
                    SidebarBrowserCommand::Show {
                        url: format!("https://example.org/{page}"),
                        bounds: sample_bounds(),
                    },
                    |_, url, rect| Ok(MockSurface::new(url.as_str(), rect)),
                )
                .unwrap();
        }

        registry.sweep("main", std::time::Instant::now() + HIDDEN_VIEW_TTL);
        assert!(registry.get("main", "v1").is_none());
        assert!(registry.get("main", "v2").is_some());
        assert_eq!(
            registry
                .apply(
                    "main",
                    "v1".into(),
                    SidebarBrowserCommand::Read,
                    |_, _, _| unreachable!(),
                )
                .unwrap()
                .unwrap()
                .url,
            "https://example.org/1"
        );
    }
}
