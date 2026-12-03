use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
use tauri::Emitter;
use tauri::WebviewWindow;

pub static IMPORTING: AtomicBool = AtomicBool::new(false);
pub static IMPORT_CANCEL: AtomicBool = AtomicBool::new(false);
pub static IMPORT_DONE: AtomicUsize = AtomicUsize::new(0);
pub static IMPORT_TOTAL: AtomicUsize = AtomicUsize::new(0);

#[derive(Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BrowserCookieCommand {
    Pick { title: String },
    Import { token: String, domains: Vec<String> },
    Discard { token: String },
    List,
    ImportStatus,
    CancelImport,
    ClearDomain { domain: String },
    ClearSite,
    ClearAll,
    Reset,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCookieDomain {
    domain: String,
    count: usize,
}

#[derive(Serialize, specta::Type)]
pub struct BrowserCookieIssue {
    row: usize,
    reason: String,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCookiePreview {
    token: String,
    format: String,
    domains: Vec<BrowserCookieDomain>,
    issues: Vec<BrowserCookieIssue>,
}

#[derive(Serialize, specta::Type)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum BrowserCookieResult {
    Preview(Option<BrowserCookiePreview>),
    Sites(Vec<BrowserCookieDomain>),
    Imported {
        imported: usize,
        skipped: usize,
        failed: usize,
    },
    Cleared {
        removed: usize,
    },
    Reset,
    Discarded,
    ImportStatus {
        importing: bool,
        done: usize,
        total: usize,
    },
    Cancelled,
}

#[tauri::command]
#[specta::specta]
pub async fn sidebar_browser_cookie_command(
    window: WebviewWindow,
    view_id: String,
    command: BrowserCookieCommand,
) -> Result<BrowserCookieResult, String> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        desktop::execute(window, view_id, command).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (window, view_id, command);
        Err("Embedded browsing is available on desktop".into())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
pub(super) fn discard_window(window: &str) {
    desktop::discard_window(window);
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
pub(super) mod desktop {
    use super::*;
    use crate::app::sidebar_browser::{
        apply_browser_native, cookie_file, cookie_native, cookie_store, ensure_session, native,
        SidebarBrowserCommand,
    };
    use std::{
        collections::{BTreeMap, BTreeSet, HashMap, HashSet},
        io::Read,
        sync::{LazyLock, Mutex},
        time::{Duration, Instant},
    };
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;

    struct PendingImport {
        token: String,
        session_id: String,
        created: Instant,
        parsed: cookie_file::ParsedCookieFile,
    }

    static PENDING: LazyLock<Mutex<HashMap<String, PendingImport>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    pub(crate) fn discard_all() {
        PENDING.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }

    pub(super) fn discard_window(window: &str) {
        PENDING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(window);
    }

    pub(crate) async fn on_main<T: Send + 'static>(
        window: &WebviewWindow,
        f: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                let _ = tx.send(f());
            })
            .map_err(|e| e.to_string())?;
        rx.await
            .map_err(|_| "Browser window was closed".to_owned())?
    }

    async fn cookie_operation<T: Send + 'static>(
        window: &WebviewWindow,
        f: impl FnOnce(&wry::WebView, cookie_native::Completion<T>) -> Result<(), String>
            + Send
            + 'static,
    ) -> Result<T, String> {
        let label = window.label().to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        on_main(window, move || {
            let view = native::session_view(&label)?;
            f(&view, tx)
        })
        .await?;
        rx.await
            .map_err(|_| "Browser cookie operation was interrupted".to_owned())?
    }

    pub(crate) async fn ready(
        window: &WebviewWindow,
        state: &mut Option<cookie_store::Store>,
    ) -> Result<String, String> {
        if state.is_none() {
            *state = Some(cookie_store::Store::load(window).await?);
        }
        let store = state
            .as_mut()
            .ok_or("Browser cookie store is unavailable")?;
        if let Some(error) = store.background_error.take() {
            return Err(error);
        }
        let id = ensure_session(window).await?;
        if store.hydrated.as_ref() != Some(&id) {
            // No page can be created until every native write has completed.
            for cookie in store.cookies()? {
                cookie_operation(window, move |view, tx| {
                    cookie_native::set_cookie(view, cookie, tx)
                })
                .await?;
            }
            store.hydrated = Some(id.clone());
        }
        Ok(id)
    }

    async fn persist(
        window: &WebviewWindow,
        store: &mut cookie_store::Store,
        imported: BTreeSet<String>,
        clear: bool,
    ) -> Result<(), String> {
        // Remember successful import identities even if native enumeration or
        // persistence fails, so a later retry does not lose the imported-site list.
        store.record_imports(imported);
        let cookies = cookie_operation(window, cookie_native::read_cookies).await?;
        store.save(cookies, BTreeSet::new(), clear).await
    }

    pub(crate) async fn sync_if_ready(
        window: &WebviewWindow,
        store: &mut cookie_store::Store,
    ) -> Result<(), String> {
        if let Some(error) = store.background_error.take() {
            return Err(error);
        }
        let label = window.label().to_owned();
        let current = on_main(window, move || Ok(native::session_id(&label).ok())).await?;
        if current.is_some() && current == store.hydrated {
            persist(window, store, BTreeSet::new(), false).await?;
        }
        Ok(())
    }

    pub(crate) fn sync_after_load(window: WebviewWindow, id: String) {
        tauri::async_runtime::spawn(async move {
            let mut state = cookie_store::STATE.lock().await;
            let Some(store) = state.as_mut() else {
                return;
            };
            // A callback from a discarded context must not capture or overwrite
            // the replacement context. Reads happen only after taking the lock.
            if store.hydrated.as_ref() != Some(&id) {
                return;
            }
            if let Err(error) = sync_if_ready(&window, store).await {
                store.background_error = Some(error);
            }
        });
    }

    pub(super) async fn execute(
        window: WebviewWindow,
        view_id: String,
        command: BrowserCookieCommand,
    ) -> Result<BrowserCookieResult, String> {
        let label = window.label().to_owned();
        let mut state = cookie_store::STATE.lock().await;
        if matches!(command, BrowserCookieCommand::List) {
            if state.is_none() {
                *state = Some(cookie_store::Store::load(&window).await?);
            }
            let store = state
                .as_ref()
                .ok_or("Browser cookie store is unavailable")?;
            return Ok(BrowserCookieResult::Sites(
                store
                    .sites()
                    .into_iter()
                    .map(|(domain, count)| BrowserCookieDomain { domain, count })
                    .collect(),
            ));
        }
        if matches!(command, BrowserCookieCommand::ImportStatus) {
            let importing =
                IMPORTING.load(Ordering::Relaxed) && !IMPORT_CANCEL.load(Ordering::Relaxed);
            return Ok(BrowserCookieResult::ImportStatus {
                importing,
                done: IMPORT_DONE.load(Ordering::Relaxed),
                total: IMPORT_TOTAL.load(Ordering::Relaxed),
            });
        }
        if matches!(command, BrowserCookieCommand::CancelImport) {
            IMPORT_CANCEL.store(true, Ordering::Relaxed);
            return Ok(BrowserCookieResult::Cancelled);
        }
        if let BrowserCookieCommand::Pick { title } = command {
            if state.is_none() {
                *state = Some(cookie_store::Store::load(&window).await?);
            }
            let session_id = ensure_session(&window).await?;
            discard_window(&label);
            drop(state);
            let (tx, rx) = tokio::sync::oneshot::channel();
            window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title(title)
                .add_filter("Cookie files", &["json", "txt"])
                .pick_file(move |path| {
                    let _ = tx.send(path);
                });
            let Some(path) = rx
                .await
                .map_err(|_| "Cookie file selection was interrupted")?
            else {
                return Ok(BrowserCookieResult::Preview(None));
            };
            let path = path.into_path().map_err(|_| "Invalid cookie file")?;
            let parsed = tauri::async_runtime::spawn_blocking(move || {
                let mut bytes = Vec::new();
                std::fs::File::open(path)
                    .map_err(|_| "Cannot read cookie file")?
                    .take((cookie_file::MAX_FILE_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "Cannot read cookie file")?;
                if bytes.len() > cookie_file::MAX_FILE_BYTES {
                    return Err("Cookie file exceeds 16 MiB".to_owned());
                }
                let text = String::from_utf8(bytes).map_err(|_| "Cookie file must be UTF-8")?;
                cookie_file::parse(&text, chrono::Utc::now().timestamp())
            })
            .await
            .map_err(|_| "Cookie file could not be parsed")??;
            let _operation = cookie_store::STATE.lock().await;
            let current_label = label.clone();
            let current_id = on_main(&window, move || native::session_id(&current_label)).await?;
            if current_id != session_id {
                return Err("Browser session changed; choose the cookie file again".into());
            }
            let mut domains = BTreeMap::<String, usize>::new();
            for cookie in &parsed.cookies {
                *domains.entry(cookie.domain.clone()).or_default() += 1;
            }
            let token = uuid::Uuid::new_v4().to_string();
            let preview = BrowserCookiePreview {
                token: token.clone(),
                format: match parsed.format {
                    cookie_file::CookieFileFormat::Json => "json",
                    cookie_file::CookieFileFormat::Netscape => "netscape",
                }
                .into(),
                domains: domains
                    .into_iter()
                    .map(|(domain, count)| BrowserCookieDomain { domain, count })
                    .collect(),
                issues: parsed
                    .issues
                    .iter()
                    .map(|issue| BrowserCookieIssue {
                        row: issue.row,
                        reason: issue.reason.clone(),
                    })
                    .collect(),
            };
            let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
            pending.retain(|_, entry| entry.created.elapsed() < Duration::from_secs(300));
            pending.insert(
                label,
                PendingImport {
                    token,
                    session_id,
                    created: Instant::now(),
                    parsed,
                },
            );
            return Ok(BrowserCookieResult::Preview(Some(preview)));
        }
        if let BrowserCookieCommand::Discard { token } = command {
            let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
            if pending
                .get(&label)
                .is_some_and(|entry| entry.token == token)
            {
                pending.remove(&label);
            }
            return Ok(BrowserCookieResult::Discarded);
        }
        let session_id = ready(&window, &mut state).await?;
        let store = state
            .as_mut()
            .ok_or("Browser cookie store is unavailable")?;
        match command {
            BrowserCookieCommand::List
            | BrowserCookieCommand::ImportStatus
            | BrowserCookieCommand::CancelImport => unreachable!(),
            BrowserCookieCommand::Import { token, domains } => {
                let pending = {
                    let mut entries = PENDING.lock().unwrap_or_else(|p| p.into_inner());
                    if !entries.get(&label).is_some_and(|entry| {
                        entry.token == token
                            && entry.session_id == session_id
                            && entry.created.elapsed() < Duration::from_secs(300)
                    }) {
                        return Err("Cookie import expired; choose the file again".into());
                    }
                    entries.remove(&label).ok_or("Cookie import expired")?
                };
                let domains: HashSet<_> = domains.into_iter().collect();
                if domains.is_empty()
                    || domains.iter().any(|domain| {
                        !pending
                            .parsed
                            .cookies
                            .iter()
                            .any(|cookie| &cookie.domain == domain)
                    })
                {
                    return Err("Select domains from the cookie file".into());
                }
                store.require_persistence();
                let total = pending
                    .parsed
                    .cookies
                    .iter()
                    .filter(|c| domains.contains(&c.domain))
                    .count();
                IMPORTING.store(true, Ordering::Relaxed);
                IMPORT_CANCEL.store(false, Ordering::Relaxed);
                IMPORT_DONE.store(0, Ordering::Relaxed);
                IMPORT_TOTAL.store(total, Ordering::Relaxed);
                let _ = window.emit(
                    "cookie-import:progress",
                    serde_json::json!({"done": 0, "total": total}),
                );
                let mut imported = 0;
                let mut imported_domains = BTreeSet::new();
                let mut failure = None;
                let mut cancelled = false;
                let mut skipped = pending.parsed.issues.len();
                for cookie in pending.parsed.cookies {
                    if IMPORT_CANCEL.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    if !domains.contains(&cookie.domain)
                        || cookie
                            .expires
                            .is_some_and(|expires| expires <= chrono::Utc::now().timestamp())
                    {
                        skipped += 1;
                        continue;
                    }
                    let current_label = label.clone();
                    let expected_id = session_id.clone();
                    on_main(&window, move || {
                        if native::session_id(&current_label)? != expected_id {
                            return Err("Browser session changed during import".into());
                        }
                        Ok(())
                    })
                    .await?;
                    let domain = cookie.domain.clone();
                    match cookie_operation(&window, move |view, tx| {
                        cookie_native::set_cookie(view, cookie, tx)
                    })
                    .await
                    {
                        Ok(()) => {
                            imported += 1;
                            imported_domains.insert(domain);
                        }
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    }
                    let done = IMPORT_DONE.fetch_add(1, Ordering::Relaxed) + 1;
                    let _ = window.emit(
                        "cookie-import:progress",
                        serde_json::json!({"done": done, "total": total}),
                    );
                }
                IMPORTING.store(false, Ordering::Relaxed);
                let _ = window.emit("cookie-import:finished", serde_json::json!({"cancelled": cancelled, "imported": imported, "skipped": skipped, "failed": if failure.is_some() {1} else {0}}));
                // Persist successful writes even when a later row fails. Never
                // turn an actual native failure into a successful import result.
                let saved = persist(&window, store, imported_domains, false).await;
                let reloaded = on_main(&window, native::reload_pages).await;
                if let Some(error) = failure {
                    if let Err(save_error) = saved {
                        store.background_error = Some(save_error);
                    }
                    return Err(error);
                }
                saved?;
                reloaded?;
                Ok(BrowserCookieResult::Imported {
                    imported,
                    skipped,
                    failed: 0,
                })
            }
            BrowserCookieCommand::ClearSite
            | BrowserCookieCommand::ClearAll
            | BrowserCookieCommand::ClearDomain { .. } => {
                let clear_all = matches!(command, BrowserCookieCommand::ClearAll);
                let filter = match command {
                    BrowserCookieCommand::ClearDomain { domain } => cookie_native::Filter::Domain(
                        cookie_file::normalize_domain(&domain)
                            .map_err(|_| "Invalid cookie domain")?,
                    ),
                    BrowserCookieCommand::ClearSite => {
                        let current_label = label.clone();
                        cookie_native::Filter::Site(
                            on_main(&window, move || {
                                let url = native::browser_url(&current_label, &view_id)?;
                                Ok(url
                                    .host_str()
                                    .ok_or("Browser page is unavailable")?
                                    .to_owned())
                            })
                            .await?,
                        )
                    }
                    _ => cookie_native::Filter::All,
                };
                discard_all();
                store.require_persistence();
                let removed = cookie_operation(&window, move |view, tx| {
                    cookie_native::clear_cookies(view, filter, tx)
                })
                .await;
                let saved = persist(&window, store, BTreeSet::new(), clear_all).await;
                let reloaded = on_main(&window, native::reload_pages).await;
                let removed = match removed {
                    Ok(removed) => removed,
                    Err(error) => {
                        if let Err(save_error) = saved {
                            store.background_error = Some(save_error);
                        }
                        return Err(error);
                    }
                };
                saved?;
                reloaded?;
                Ok(BrowserCookieResult::Cleared { removed })
            }
            BrowserCookieCommand::Reset => {
                // Commit the empty encrypted snapshot before replacing contexts.
                // Late callbacks carry the old id and cannot revive its cookies.
                store.require_persistence();
                store.save(Vec::new(), BTreeSet::new(), true).await?;
                store.hydrated = None;
                let pages = on_main(&window, || Ok(native::reset_sessions())).await?;
                ready(&window, &mut state).await?;
                for page in pages {
                    let Some(parent) = window.app_handle().get_webview_window(&page.window) else {
                        continue;
                    };
                    ready(&parent, &mut state).await?;
                    apply_browser_native(
                        &parent,
                        page.id.clone(),
                        SidebarBrowserCommand::Show {
                            url: page.url,
                            bounds: page.bounds,
                        },
                    )
                    .await?;
                    if !page.visible {
                        apply_browser_native(&parent, page.id, SidebarBrowserCommand::Hide).await?;
                    }
                }
                Ok(BrowserCookieResult::Reset)
            }
            BrowserCookieCommand::Pick { .. } | BrowserCookieCommand::Discard { .. } => {
                unreachable!()
            }
        }
    }
}
