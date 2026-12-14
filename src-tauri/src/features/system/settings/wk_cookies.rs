//! WebView cookie-store helpers with a native macOS `WKHTTPCookieStore` path.
//!
//! `cookie::Cookie::domain()` strips any leading `.` from cookie domains, and
//! `wry`'s macOS `WKWebView` adapter feeds `cookie.domain()` back into
//! `NSHTTPCookie::cookieWithProperties` for both `set_cookie` and
//! `delete_cookie`. On macOS Foundation:
//! - `NSHTTPCookie` treats an un-dotted domain (`sciencedirect.com`) as
//!   host-only, so seeded parent-domain cookies are never sent to subdomains
//!   (`www.sciencedirect.com`, `ieeexplore.ieee.org`, `dl.acm.org`).
//! - `WKHTTPCookieStore.delete(_:)` with an un-dotted domain silently fails to
//!   delete a dotted cookie (`.id.elsevier.com`, `.sciencedirect.com`),
//!   leaving stale remembered-institution and logged-out cookies behind.
//!
//! Talking directly to `WKHTTPCookieStore` on macOS preserves exact cookie
//! domains (including leading dots and `HttpOnly` entries) without spinning
//! `NSRunLoop` synchronously on the main thread.

#[derive(Debug, Clone)]
pub(super) struct LiveCookie {
    pub domain: String,
    pub name: String,
    pub value: String,
    pub expires_unix: Option<i64>,
    /// True when `domain` preserves the leading `.` distinguishing domain
    /// cookies from host-only cookies (native `NSHTTPCookie` on macOS).
    pub preserves_leading_dot: bool,
}

#[cfg(target_os = "macos")]
const COOKIE_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

#[cfg(target_os = "macos")]
unsafe fn cookie_store_from_webview(
    ptr: *mut std::ffi::c_void,
) -> Option<objc2::rc::Retained<objc2_web_kit::WKHTTPCookieStore>> {
    let webview = ptr as *mut objc2_web_kit::WKWebView;
    if webview.is_null() {
        return None;
    }
    Some(
        (&*webview)
            .configuration()
            .websiteDataStore()
            .httpCookieStore(),
    )
}

#[cfg(target_os = "macos")]
pub(super) async fn read_live_cookies(
    window: &tauri::WebviewWindow,
) -> Result<Vec<LiveCookie>, String> {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{cell::RefCell, ptr::NonNull};

    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<LiveCookie>>();
    let tx = RefCell::new(Some(tx));
    window
        .with_webview(move |native| {
            let Some(store) = (unsafe { cookie_store_from_webview(native.inner()) }) else {
                if let Some(tx) = tx.borrow_mut().take() {
                    let _ = tx.send(Vec::new());
                }
                return;
            };
            unsafe {
                store.getAllCookies(&RcBlock::new(
                    move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                        let Some(tx) = tx.borrow_mut().take() else {
                            return;
                        };
                        let out = cookies
                            .as_ref()
                            .to_vec()
                            .into_iter()
                            .map(|cookie| LiveCookie {
                                domain: cookie.domain().to_string(),
                                name: cookie.name().to_string(),
                                value: cookie.value().to_string(),
                                expires_unix: cookie
                                    .expiresDate()
                                    .map(|dt| dt.timeIntervalSince1970() as i64),
                                preserves_leading_dot: true,
                            })
                            .collect();
                        let _ = tx.send(out);
                    },
                ));
            }
        })
        .map_err(|e| e.to_string())?;

    tokio::time::timeout(COOKIE_OP_TIMEOUT, rx)
        .await
        .map_err(|_| "timed out reading WKHTTPCookieStore".to_string())?
        .map_err(|_| "WKHTTPCookieStore read channel closed".to_string())
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn read_live_cookies(
    window: &tauri::WebviewWindow,
) -> Result<Vec<LiveCookie>, String> {
    let win = window.clone();
    let cookies = tauri::async_runtime::spawn_blocking(move || win.cookies())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(cookies
        .into_iter()
        .map(|cookie| LiveCookie {
            domain: cookie.domain().unwrap_or_default().to_string(),
            name: cookie.name().to_string(),
            value: cookie.value().to_string(),
            expires_unix: cookie.expires_datetime().map(|dt| dt.unix_timestamp()),
            preserves_leading_dot: false,
        })
        .collect())
}

#[cfg(target_os = "macos")]
pub(super) async fn set_cookies(
    window: &tauri::WebviewWindow,
    entries: Vec<(String, String, String)>,
    secure: bool,
) -> Result<usize, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{
        ns_string, NSDictionary, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieName,
        NSHTTPCookiePath, NSHTTPCookieSecure, NSHTTPCookieValue, NSString,
    };
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
    };

    if entries.is_empty() {
        return Ok(0);
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<usize>();
    window
        .with_webview(move |native| {
            let tx = Rc::new(RefCell::new(Some(tx)));
            let Some(store) = (unsafe { cookie_store_from_webview(native.inner()) }) else {
                if let Some(tx) = tx.borrow_mut().take() {
                    let _ = tx.send(0);
                }
                return;
            };
            let mut native_cookies = Vec::with_capacity(entries.len());
            for (domain, name, value) in entries {
                let name_ns = NSString::from_str(&name);
                let value_ns = NSString::from_str(&value);
                let domain_ns = NSString::from_str(&domain);
                let path_ns = ns_string!("/");
                let mut keys = unsafe {
                    vec![
                        NSHTTPCookieName,
                        NSHTTPCookieValue,
                        NSHTTPCookieDomain,
                        NSHTTPCookiePath,
                    ]
                };
                let mut values: Vec<&AnyObject> = vec![&name_ns, &value_ns, &domain_ns, path_ns];
                if secure {
                    keys.push(unsafe { NSHTTPCookieSecure });
                    values.push(ns_string!("TRUE"));
                }
                let props = NSDictionary::from_slices(&keys, &values);
                match unsafe { NSHTTPCookie::cookieWithProperties(&props) } {
                    Some(cookie) => native_cookies.push(cookie),
                    None => {
                        log::warn!("carsi: skipping invalid NSHTTPCookie seed {name} for {domain}")
                    }
                }
            }
            let total = native_cookies.len();
            if total == 0 {
                if let Some(tx) = tx.borrow_mut().take() {
                    let _ = tx.send(0);
                }
                return;
            }
            let remaining = Rc::new(Cell::new(total));
            unsafe {
                for cookie in native_cookies {
                    let remaining = Rc::clone(&remaining);
                    let tx = Rc::clone(&tx);
                    store.setCookie_completionHandler(
                        &cookie,
                        Some(&RcBlock::new(move || {
                            let left = remaining.get().saturating_sub(1);
                            remaining.set(left);
                            if left == 0 {
                                if let Some(tx) = tx.borrow_mut().take() {
                                    let _ = tx.send(total);
                                }
                            }
                        })),
                    );
                }
            }
        })
        .map_err(|e| e.to_string())?;

    tokio::time::timeout(COOKIE_OP_TIMEOUT, rx)
        .await
        .map_err(|_| "timed out seeding WKHTTPCookieStore".to_string())?
        .map_err(|_| "WKHTTPCookieStore seed channel closed".to_string())
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn set_cookies(
    window: &tauri::WebviewWindow,
    entries: Vec<(String, String, String)>,
    secure: bool,
) -> Result<usize, String> {
    if entries.is_empty() {
        return Ok(0);
    }
    let win = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut seeded = 0usize;
        for (domain, name, value) in entries {
            let mut builder = tauri::webview::cookie::CookieBuilder::new(name.clone(), value)
                .domain(domain)
                .path("/");
            if secure {
                builder = builder.secure(true);
            }
            match win.set_cookie(builder.build()) {
                Ok(()) => seeded += 1,
                Err(e) => log::warn!("carsi: cookie seed failed for {name}: {e}"),
            }
        }
        seeded
    })
    .await
    .map_err(|e| e.to_string())
}

/// Delete every cookie in the WebView store matching `predicate(name, domain)`.
/// Returns `Ok(true)` when no matching cookies remain in the store.
#[cfg(target_os = "macos")]
pub(super) async fn delete_matching_cookies<F>(
    window: &tauri::WebviewWindow,
    predicate: F,
) -> Result<bool, String>
where
    F: Fn(&str, &str) -> bool + Send + 'static,
{
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{
        cell::{Cell, RefCell},
        ptr::NonNull,
        rc::Rc,
    };

    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    window
        .with_webview(move |native| {
            let tx = Rc::new(RefCell::new(Some(tx)));
            let predicate = Rc::new(predicate);
            let Some(store) = (unsafe { cookie_store_from_webview(native.inner()) }) else {
                if let Some(tx) = tx.borrow_mut().take() {
                    let _ = tx.send(false);
                }
                return;
            };
            unsafe {
                let delete_store = store.clone();
                let pred = Rc::clone(&predicate);
                let tx_read = Rc::clone(&tx);
                store.getAllCookies(&RcBlock::new(
                    move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                        let matching: Vec<_> = cookies
                            .as_ref()
                            .to_vec()
                            .into_iter()
                            .filter(|cookie| {
                                pred(&cookie.name().to_string(), &cookie.domain().to_string())
                            })
                            .collect();
                        if matching.is_empty() {
                            if let Some(tx) = tx_read.borrow_mut().take() {
                                let _ = tx.send(true);
                            }
                            return;
                        }
                        let remaining = Rc::new(Cell::new(matching.len()));
                        for cookie in matching {
                            let remaining = Rc::clone(&remaining);
                            let tx_del = Rc::clone(&tx_read);
                            let verify_store = delete_store.clone();
                            let pred_verify = Rc::clone(&pred);
                            // Passing the exact `NSHTTPCookie` returned by
                            // `getAllCookies` preserves its leading dot and
                            // attributes so `WKHTTPCookieStore` actually removes it.
                            delete_store.deleteCookie_completionHandler(
                                &cookie,
                                Some(&RcBlock::new(move || {
                                    let left = remaining.get().saturating_sub(1);
                                    remaining.set(left);
                                    if left != 0 {
                                        return;
                                    }
                                    let tx_verify = Rc::clone(&tx_del);
                                    let pred_final = Rc::clone(&pred_verify);
                                    verify_store.getAllCookies(&RcBlock::new(
                                        move |after: NonNull<NSArray<NSHTTPCookie>>| {
                                            let still_present =
                                                after.as_ref().to_vec().iter().any(|cookie| {
                                                    pred_final(
                                                        &cookie.name().to_string(),
                                                        &cookie.domain().to_string(),
                                                    )
                                                });
                                            if let Some(tx) = tx_verify.borrow_mut().take() {
                                                let _ = tx.send(!still_present);
                                            }
                                        },
                                    ));
                                })),
                            );
                        }
                    },
                ));
            }
        })
        .map_err(|e| e.to_string())?;

    tokio::time::timeout(COOKIE_OP_TIMEOUT, rx)
        .await
        .map_err(|_| "timed out clearing WKHTTPCookieStore".to_string())?
        .map_err(|_| "WKHTTPCookieStore clear channel closed".to_string())
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn delete_matching_cookies<F>(
    window: &tauri::WebviewWindow,
    predicate: F,
) -> Result<bool, String>
where
    F: Fn(&str, &str) -> bool + Send + 'static,
{
    let win = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(cookies) = win.cookies() else {
            return false;
        };
        let mut found_any = false;
        for cookie in cookies {
            if cookie
                .domain()
                .is_some_and(|domain| predicate(cookie.name(), domain))
            {
                found_any = true;
                let _ = win.delete_cookie(cookie);
            }
        }
        !found_any
    })
    .await
    .map_err(|e| e.to_string())
}

/// Evaluate `script` in `WKContentWorld.defaultClientWorld()` on macOS,
/// forwarding any string return value or error to `on_stage` for diagnostics.
///
/// `WebviewWindow::eval` runs in `WKContentWorld.pageWorld()`, which WebKit
/// rejects with `WKErrorDomain Code=4 ("Cannot execute JavaScript in this
/// document")` on inline PDFs served with `Content-Security-Policy: sandbox`
/// (such as `dl.acm.org/doi/pdf/...`). `defaultClientWorld` bypasses page
/// script sandboxing while still sharing the document DOM, cookies, and KVO
/// `document.title` updates.
#[cfg(target_os = "macos")]
pub(super) fn eval_in_client_world<F>(window: &tauri::WebviewWindow, script: String, on_stage: F)
where
    F: Fn(String) + Send + Sync + 'static,
{
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::MainThreadMarker;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::{WKContentWorld, WKWebView};

    let on_stage = std::sync::Arc::new(on_stage);
    let err_cb = std::sync::Arc::clone(&on_stage);
    if let Err(err) = window.with_webview(move |native| {
        let ptr = native.inner() as *mut WKWebView;
        if ptr.is_null() {
            on_stage("eval_dispatch:null_webview".into());
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            on_stage("eval_dispatch:not_main_thread".into());
            return;
        };
        unsafe {
            let world = WKContentWorld::defaultClientWorld(mtm);
            let js = NSString::from_str(&script);
            let cb = std::sync::Arc::clone(&on_stage);
            let handler = RcBlock::new(move |val: *mut AnyObject, err: *mut NSError| {
                if !err.is_null() {
                    let desc = (*err).localizedDescription().to_string();
                    log::warn!("carsi: WKWebView client-world eval error: {desc}");
                    cb(format!("eval_error:{desc}"));
                } else if !val.is_null() {
                    if let Some(s) = (*val).downcast_ref::<NSString>() {
                        let stage = s.to_string();
                        log::debug!("carsi: eval stage -> {stage}");
                        cb(stage);
                    }
                }
            });
            (&*ptr).evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                &js,
                None,
                &world,
                Some(&handler),
            );
        }
    }) {
        log::warn!("carsi: failed dispatching WKWebView client-world eval: {err}");
        err_cb(format!("eval_dispatch_error:{err}"));
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn eval_in_client_world<F>(window: &tauri::WebviewWindow, script: String, on_stage: F)
where
    F: Fn(String) + Send + Sync + 'static,
{
    if let Err(err) = window.eval(script) {
        log::warn!("carsi: WebView eval error: {err}");
        on_stage(format!("eval_error:{err}"));
    }
}
