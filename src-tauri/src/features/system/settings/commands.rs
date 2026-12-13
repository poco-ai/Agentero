//! App settings commands — durable XDG config file.
//!
//! `settings_set` is schema-agnostic: validate proxy → persist → broadcast.
//! Domain reactions (connector port rebind, agent proxy, import parser
//! refresh, jobs layout cap) subscribe via [`AppSettingsStore::subscribe`]
//! at app assembly, so this feature imports no other domain.

use super::openreview_account;
use crate::core::error::{map_err, ApiResult};
use crate::features::system::settings::{AppSettings, AppSettingsStore, SettingsGetResult};
use agentero_core::features::paper::import::institution_proxy::{
    completes_on_publisher_landing, cookie_for_url, has_institutional_auth_cookie,
    is_carsi_publisher_host, is_carsi_sso_prefix, is_sso_or_wayf_url, merge_carsi_cookie_map,
    preset_login_url, probe_institution_proxy, InstitutionProxyKind, InstitutionProxyPreset,
    InstitutionProxyProbe, CARSI_PUBLISHER_ORIGINS,
};
use agentero_core::features::paper::import::{openreview, web_verify};
use futures_util::future::BoxFuture;
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};

const OPENREVIEW_ACCOUNT_WINDOW: &str = "openreview-account-login";
const OPENREVIEW_LOGIN_URL: &str = "https://openreview.net/login";
/// One window serves every site's verification wall: it is re-navigated when a
/// different site asks for verification while it is open.
const VERIFICATION_WINDOW: &str = "site-verification";
/// OpenReview challenge gate. It covers both paths past the check: anonymous
/// visitors solve the Turnstile widget, account holders take "Sign in".
const OPENREVIEW_CHALLENGE_URL: &str = "https://openreview.net/challenge?redirect=%2F";
/// How often the verification window's cookie jar is polled.
const VERIFICATION_POLL: std::time::Duration = std::time::Duration::from_secs(2);
/// Budget for a verification window opened by a download that hit the bot
/// challenge: a background import must not hang on an ignored window for the
/// whole asset-download budget.
const VERIFICATION_AUTO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
static PROXY_SIGN_IN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Monotonic counter bumped whenever the user clears institution proxy login
/// state so an in-flight login probe cannot write back a stale cookie.
static PROXY_CLEAR_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const INSTITUTION_PROXY_LOGIN_WINDOW_PREFIX: &str = "institution-proxy-login-";
const CARSI_IDENTITY_HOSTS: &[&str] = &[
    "ds.carsi.edu.cn",
    "wayf.springernature.com",
    "authn.sd.elsevier.com",
    "id.elsevier.com",
];
/// Elsevier ID remembers the last institution in `HttpOnly` cookies that page
/// scripts cannot clear (`id.inst`, `quickstart`, `remember.me`, ...). A stale
/// entry sends its PingFederate WAYF into a refresh loop instead of showing the
/// institution picker, so a CARSI login window drops them before its first hop.
const CARSI_STALE_IDENTITY_COOKIES: &[&str] = &[
    "id.inst",
    "id.wayf.result.acct",
    "quickstart",
    "remember.me",
];

/// Returns whether the window is free of stale remembered-institution cookies.
/// The first call right after window creation can race the WebView cookie
/// store, so the login monitor retries until it reads a cleaned store.
fn clear_stale_identity_cookies(window: &tauri::WebviewWindow) -> bool {
    let Ok(cookies) = window.cookies() else {
        return false;
    };
    let mut cleared = true;
    for cookie in cookies {
        let stale = CARSI_STALE_IDENTITY_COOKIES.contains(&cookie.name())
            && cookie
                .domain()
                .is_some_and(|domain| domain.to_ascii_lowercase().contains("elsevier"));
        if stale {
            cleared = window.delete_cookie(cookie).is_ok() && cleared;
        }
    }
    cleared
}

fn proxy_login_window_label(kind: InstitutionProxyKind, prefix: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    format!("{kind:?}:{prefix}").hash(&mut hash);
    format!("{INSTITUTION_PROXY_LOGIN_WINDOW_PREFIX}{:x}", hash.finish())
}

fn institution_clear_target_hosts(
    saved_kind: Option<InstitutionProxyKind>,
    saved_prefix: Option<&str>,
    extra_prefix: Option<&str>,
) -> Vec<String> {
    let mut hosts = Vec::new();
    let push_host = |hosts: &mut Vec<String>, host: &str| {
        let host = host.to_ascii_lowercase();
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    };
    let explicit = extra_prefix
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let is_carsi = if let Some(target) = explicit {
        target.eq_ignore_ascii_case("carsi") || is_carsi_sso_prefix(target)
    } else {
        saved_kind == Some(InstitutionProxyKind::Carsi)
            || saved_prefix.map(str::trim).is_some_and(is_carsi_sso_prefix)
    };
    let target_url = if let Some(target) = explicit {
        Some(target)
    } else if is_carsi {
        saved_prefix
            .map(str::trim)
            .filter(|value| is_carsi_sso_prefix(value))
    } else {
        saved_prefix
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    if let Some(raw) = target_url {
        if let Ok(url) = Url::parse(raw) {
            if let Some(host) = url.host_str() {
                push_host(&mut hosts, host);
            }
        }
    }
    if is_carsi {
        for raw in CARSI_PUBLISHER_ORIGINS {
            if let Ok(url) = Url::parse(raw) {
                if let Some(host) = url.host_str() {
                    push_host(&mut hosts, host);
                }
            }
        }
        for host in CARSI_IDENTITY_HOSTS {
            push_host(&mut hosts, host);
        }
    }
    hosts
}

fn is_public_suffix_domain(domain: &str) -> bool {
    if !domain.contains('.') {
        return true;
    }
    matches!(
        domain,
        "edu.cn"
            | "ac.cn"
            | "com.cn"
            | "org.cn"
            | "net.cn"
            | "gov.cn"
            | "ac.uk"
            | "co.uk"
            | "org.uk"
            | "edu.au"
            | "com.au"
            | "edu.hk"
            | "edu.tw"
            | "edu.sg"
            | "ac.jp"
            | "co.jp"
    )
}

fn cookie_domain_matches_clear_targets(cookie_domain: &str, target_hosts: &[String]) -> bool {
    let domain = cookie_domain
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if domain.is_empty() {
        return false;
    }
    target_hosts.iter().any(|host| {
        domain == *host
            || domain.ends_with(&format!(".{host}"))
            || (!is_public_suffix_domain(&domain) && host.ends_with(&format!(".{domain}")))
    })
}

fn clear_matching_webview_cookies(window: &tauri::WebviewWindow, target_hosts: &[String]) -> bool {
    let Ok(cookies) = window.cookies() else {
        return false;
    };
    let mut found_any = false;
    for cookie in cookies {
        if cookie
            .domain()
            .is_some_and(|domain| cookie_domain_matches_clear_targets(domain, target_hosts))
        {
            found_any = true;
            let _ = window.delete_cookie(cookie);
        }
    }
    !found_any
}

async fn settle_cleared_institution_cookies(
    window: &tauri::WebviewWindow,
    target_hosts: Vec<String>,
) {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_millis(1200);
    loop {
        let win = window.clone();
        let hosts = target_hosts.clone();
        let clean = tauri::async_runtime::spawn_blocking(move || {
            clear_matching_webview_cookies(&win, &hosts)
        })
        .await
        .unwrap_or(false);
        if clean || Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

fn proxy_gateway_url(prefix: &str) -> Result<Url, String> {
    let url = Url::parse(prefix.trim()).map_err(|e| e.to_string())?;
    // HTTP gateways are common on campus intranets (#1374: plain-HTTP WebVPN
    // origins were rejected outright); anything else (ftp, file, ...) is not
    // a login destination.
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("institution proxy must be an HTTP(S) gateway URL".into());
    }
    Ok(url)
}

/// Open the configured gateway for interactive SSO. Automatic preset selection
/// may reuse a verified session. A manual request opens the gateway portal.
/// Returns true when the gateway session was verified.
#[tauri::command]
#[specta::specta]
pub async fn institution_proxy_login_open(
    caller: tauri::WebviewWindow,
    prefix: String,
    auto_login: Option<bool>,
) -> Result<bool, String> {
    let app = caller.app_handle().clone();
    let prefix = prefix.trim().trim_end_matches('/').to_string();
    let url = proxy_gateway_url(&prefix)?;
    let store = app.state::<AppSettingsStore>();
    let Some((kind, saved_prefix, saved_cookie)) = store.institution_proxy() else {
        return Err("institution proxy is not configured".into());
    };
    if saved_prefix != prefix {
        return Err("institution proxy setting changed; reopen the login window".into());
    }
    let preset_login = preset_login_url(kind, &url);
    let has_login_path = preset_login.is_some();
    let automatic = has_login_path && auto_login.unwrap_or(false);
    if automatic
        && !saved_cookie.is_empty()
        && probe_institution_proxy(kind, &prefix, &saved_cookie)
            .await
            .is_ok()
    {
        return Ok(store.institution_proxy().is_some_and(
            |(selected_kind, selected_prefix, cookie)| {
                selected_kind == kind && selected_prefix == prefix && cookie == saved_cookie
            },
        ));
    }

    // Only window creation is serialized. A manual login can open while
    // another request is waiting for a gateway probe to return.
    let opening = PROXY_SIGN_IN.lock().await;
    if !store
        .institution_proxy()
        .is_some_and(|(selected_kind, selected_prefix, _)| {
            selected_kind == kind && selected_prefix == prefix
        })
    {
        return Ok(false);
    }
    let label = proxy_login_window_label(kind, &prefix);
    if let Some(window) = app.get_webview_window(&label) {
        #[cfg(not(windows))]
        window.show().map_err(|e| e.to_string())?;
        #[cfg(desktop)]
        crate::app::window::commands::raise_existing_window(&window);
        #[cfg(not(desktop))]
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(false);
    }
    let keep_portal_open = has_login_path && !automatic;
    let login_url = if let Some(login) = preset_login.filter(|_| automatic) {
        login
    } else if prefix.ends_with('=') {
        proxy_gateway_url(&format!(
            "{}{}",
            prefix,
            urlencoding::encode("https://doi.org/10.1038/nature12373")
        ))?
    } else {
        url.clone()
    };
    // CARSI windows start on about:blank so stale remembered-institution
    // cookies are gone before PingFederate sees the very first request.
    let is_carsi = kind == InstitutionProxyKind::Carsi;
    let initial_url = if is_carsi {
        Url::parse("about:blank").expect("static about:blank URL")
    } else {
        login_url.clone()
    };
    if is_carsi {
        log::info!("carsi: opening login window for {prefix}");
    }
    // Tell the command when the blank document has finished loading. On macOS
    // a `navigate()` issued while WKWebView is still installing its first
    // document can be dropped, which leaves the login window permanently blank.
    let (blank_tx, mut blank_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let blank_ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let popup_app = app.clone();
    let popup_label = label.clone();
    let builder = || {
        let blank_tx = blank_tx.clone();
        let blank_ready = blank_ready.clone();
        let popup_app = popup_app.clone();
        let popup_label = popup_label.clone();
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(initial_url.clone()))
            .title(login_url.host_str().unwrap_or_default())
            .inner_size(1000.0, 750.0)
            // SSO portals occasionally open the IdP round-trip with
            // `window.open`; a dropped popup leaves the flow stuck. Keep the
            // round-trip in the login window instead.
            .on_new_window(move |url, _features| {
                log::info!("carsi: login popup {url}; continuing in the login window");
                if let Some(window) = popup_app.get_webview_window(&popup_label) {
                    let _ = window.navigate(url);
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .on_page_load(move |_window, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && !blank_ready.swap(true, std::sync::atomic::Ordering::Relaxed)
                {
                    let _ = blank_tx.send(());
                }
            })
    };
    #[cfg(desktop)]
    let window = {
        let base = builder().center();
        if has_login_path || is_carsi {
            // Keep the popup above the settings window (and in its Space when
            // the app is fullscreen) instead of letting macOS drop it behind.
            base.parent(&caller).unwrap_or_else(|_| builder().center())
        } else {
            base
        }
    };
    #[cfg(not(desktop))]
    let window = builder();
    let window = window.build().map_err(|e| e.to_string())?;
    // Window creation is the only serialized part; the blank-page wait and the
    // SSO round-trip must not block another publisher's login window.
    drop(opening);
    let mut cookie_baseline = String::new();
    if is_carsi {
        // Let about:blank settle, drop remembered-institution cookies, and only
        // then start the SSO round-trip. WKWebView resolves cookie-store
        // operations asynchronously, so deleting once and navigating at the
        // same time can still send the stale institution to PingFederate.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), blank_rx.recv()).await;
        settle_stale_identity_cookies(&window).await;
        // Record the window's own cookie state before the first SSO request.
        // A publisher session left over from an earlier sign-in (for example
        // an on-campus `sd_remoteaccess`) is not a new login; counting it as
        // one closed the login window on the first poll and reported a bogus
        // success.
        let win = window.clone();
        let cookie_prefix = prefix.clone();
        cookie_baseline =
            tauri::async_runtime::spawn_blocking(move || carsi_cookie_pairs(&win, &cookie_prefix))
                .await
                .map(|pairs| merge_carsi_cookie_map("", &pairs))
                .unwrap_or_default();
        window
            .navigate(login_url.clone())
            .map_err(|e| e.to_string())?;
    }
    #[cfg(desktop)]
    {
        #[cfg(target_os = "macos")]
        let _ = app.show();
        // A CARSI window is parented to the settings window on desktop, but
        // ordering it in front is still what macOS needs after a rebuild.
        let _ = window.show();
        crate::app::window::commands::raise_existing_window(&window);
    }
    Ok(monitor_institution_login(
        app,
        window,
        kind,
        prefix,
        PolledLogin {
            cookie_url: url,
            login_url,
            cookie_baseline,
            keep_portal_open,
        },
    )
    .await)
}

/// Clear remembered-institution cookies until the WebView cookie store answers
/// a clean read. The first read right after window creation can race the store
/// (macOS) or return before `delete_cookie` lands (Windows), and any stale
/// `id.inst` cookie sends PingFederate into a refresh loop instead of the
/// institution picker.
async fn settle_stale_identity_cookies(window: &tauri::WebviewWindow) -> bool {
    use std::time::{Duration, Instant};
    tokio::time::sleep(Duration::from_millis(120)).await;
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        let win = window.clone();
        let clean =
            tauri::async_runtime::spawn_blocking(move || clear_stale_identity_cookies(&win))
                .await
                .unwrap_or(false);
        if clean || Instant::now() >= deadline {
            if !clean {
                log::warn!("carsi: cookie store did not settle before the SSO navigation");
            }
            return clean;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

/// Everything the login monitor needs beyond the window and the stored
/// institution. Grouped so the monitor signatures stay small.
struct PolledLogin {
    /// Gateway origin used to read the session cookie.
    cookie_url: Url,
    /// Page the window was opened at; also the re-navigation target.
    login_url: Url,
    /// Publisher cookies present before the first SSO request.
    cookie_baseline: String,
    keep_portal_open: bool,
}

async fn monitor_institution_login(
    app: AppHandle,
    window: tauri::WebviewWindow,
    kind: InstitutionProxyKind,
    prefix: String,
    login: PolledLogin,
) -> bool {
    use std::time::{Duration, Instant};

    let PolledLogin {
        cookie_url,
        login_url,
        cookie_baseline,
        keep_portal_open,
    } = login;

    if kind == InstitutionProxyKind::Carsi {
        return monitor_carsi_login(
            app,
            window,
            kind,
            prefix,
            login_url,
            cookie_baseline,
            keep_portal_open,
        )
        .await;
    }

    let clear_epoch = PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire);
    let mut verified = false;
    let mut last_cookie = String::new();
    let mut last_url = String::new();
    let mut last_attempt = None;
    let mut interval = tokio::time::interval(Duration::from_secs(2));
    loop {
        interval.tick().await;
        if PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) != clear_epoch {
            return false;
        }
        let store = app.state::<AppSettingsStore>();
        if !store
            .institution_proxy()
            .is_some_and(|(saved_kind, saved_prefix, _)| {
                saved_kind == kind && saved_prefix == prefix
            })
        {
            let _ = window.close();
            return false;
        }
        if app.get_webview_window(window.label()).is_none() {
            return verified
                && PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) == clear_epoch;
        }
        let url = cookie_url.clone();
        let login_window = window.clone();
        let captured = tauri::async_runtime::spawn_blocking(move || {
            let current_url = login_window.url().ok()?.to_string();
            let cookie = login_window
                .cookies_for_url(url)
                .ok()?
                .into_iter()
                .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                .collect::<Vec<_>>()
                .join("; ");
            Some((current_url, cookie))
        })
        .await;
        if PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) != clear_epoch {
            return false;
        }
        let Ok(Some((current_url, cookie))) = captured else {
            return verified;
        };
        if cookie == last_cookie
            && (verified
                || (current_url == last_url
                    && last_attempt
                        .is_some_and(|at: Instant| at.elapsed() < Duration::from_secs(10))))
        {
            continue;
        }
        verified = false;
        last_cookie = cookie.clone();
        last_url = current_url;
        if cookie.is_empty() {
            continue;
        }
        last_attempt = Some(Instant::now());
        if probe_institution_proxy(kind, &prefix, &cookie)
            .await
            .is_err()
        {
            continue;
        }
        if PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) != clear_epoch {
            return false;
        }
        if app.get_webview_window(window.label()).is_none() {
            return verified;
        }
        let Ok(Some(settings)) = store.update_institution_proxy_cookie(kind, &prefix, cookie)
        else {
            continue;
        };
        let _ = app.emit("settings:changed", settings);
        if !keep_portal_open {
            let _ = window.close();
            return true;
        }
        // Keep the manual portal available for signing out or switching accounts.
        // A new session cookie will be verified and persisted on the next poll.
        verified = true;
    }
}

/// Poll a CARSI login window: the publisher session is a per-host cookie map,
/// so every known publisher origin is scanned and merged. The window closes
/// once a real SSO round-trip lands back on a publisher page.
async fn monitor_carsi_login(
    app: AppHandle,
    window: tauri::WebviewWindow,
    kind: InstitutionProxyKind,
    prefix: String,
    login_url: Url,
    baseline_cookie: String,
    keep_portal_open: bool,
) -> bool {
    use std::time::Duration;

    let started = std::time::Instant::now();
    let clear_epoch = PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire);
    let mut persisted_any = false;
    let mut confirmed = false;
    let mut saw_sso = false;
    let mut identity_cleared = false;
    let mut landing_streak = 0u32;
    let mut blank_retried = false;
    let mut logged_url: Option<String> = None;
    let mut interval = tokio::time::interval(Duration::from_secs(2));
    loop {
        interval.tick().await;
        let store = app.state::<AppSettingsStore>();
        let Some((saved_kind, saved_prefix, existing_cookie)) = store.institution_proxy() else {
            log::info!("carsi: institution proxy was cleared; closing the login window");
            let _ = window.close();
            return persisted_any;
        };
        if saved_kind != kind || saved_prefix != prefix {
            log::info!("carsi: institution setting changed; closing the login window");
            let _ = window.close();
            return persisted_any;
        }
        if PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) != clear_epoch {
            return false;
        }
        if app.get_webview_window(window.label()).is_none() {
            if !confirmed {
                log::info!("carsi: login window closed before a publisher session was confirmed");
            }
            return persisted_any
                && PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) == clear_epoch;
        }
        if !identity_cleared {
            identity_cleared = clear_stale_identity_cookies(&window);
        }
        let current_url = window.url().ok();
        if let Some(url) = current_url.as_ref() {
            if logged_url.as_deref() != Some(url.as_str()) {
                log::info!("carsi: login page {url}");
                logged_url = Some(url.as_str().to_string());
            }
        }
        // A navigate() issued while WKWebView is installing its first document
        // can be dropped silently; retry once if the window is still blank.
        if !blank_retried
            && started.elapsed() >= Duration::from_secs(8)
            && current_url
                .as_ref()
                .is_some_and(|url| url.scheme() == "about")
        {
            log::warn!("carsi: login window is still blank; navigating to {login_url} again");
            if window.navigate(login_url.clone()).is_ok() {
                blank_retried = true;
            }
        }
        // Only a hop off the publisher hosts counts as SSO: ACM, IEEE and
        // ScienceDirect start CARSI from a login-ish path on their own host,
        // which must not look like an IdP round-trip.
        if current_url.as_ref().is_some_and(|url| {
            is_sso_or_wayf_url(url.as_str()) && !is_carsi_publisher_host(url.as_str())
        }) {
            saw_sso = true;
        }
        let on_publisher = current_url
            .as_ref()
            .is_some_and(|url| is_carsi_publisher_host(url.as_str()));

        // One cookie-store read per poll: querying every publisher URL
        // separately stalls the WebView main thread on macOS.
        let win = window.clone();
        let prefix_for_cookies = prefix.clone();
        let collected = tauri::async_runtime::spawn_blocking(move || {
            carsi_cookie_pairs(&win, &prefix_for_cookies)
        })
        .await
        .unwrap_or_default();
        if PROXY_CLEAR_EPOCH.load(std::sync::atomic::Ordering::Acquire) != clear_epoch
            || app.get_webview_window(window.label()).is_none()
        {
            return false;
        }
        if collected.is_empty() {
            continue;
        }
        let merged = merge_carsi_cookie_map(&existing_cookie, &collected);
        let has_auth_cookie = collected
            .iter()
            .any(|(_, cookie)| has_institutional_auth_cookie(cookie));
        if merged != existing_cookie && (on_publisher || saw_sso || has_auth_cookie) {
            if let Ok(Some(settings)) =
                store.update_institution_proxy_cookie(kind, &prefix, merged.clone())
            {
                let _ = app.emit("settings:changed", settings);
                persisted_any = true;
            }
        }
        // Sign-in is complete once a publisher host holds a real institutional
        // session. IEEE returns to its own `wayf.jsp` after the SAML round-trip,
        // so requiring a non-SSO-looking path would never close the window. A
        // newly gained session covers fast chains that finish between two polls;
        // a session that already existed when the window opened only counts
        // after an actual off-publisher IdP hop, so opening a WAYF without
        // signing in never looks like success.
        let baseline = baseline_cookie.as_str();
        let mut has_session = false;
        let mut gained_session = false;
        if let Some(url) = current_url.as_ref() {
            let now = cookie_for_url(&merged, url.as_str());
            let before = cookie_for_url(baseline, url.as_str());
            has_session = has_institutional_auth_cookie(&now);
            // Saved sessions rotate cookie values on every page load
            // (ScienceDirect does this on its login entry), so a value change
            // alone is not a new login.
            gained_session = has_session && !has_institutional_auth_cookie(&before);
        }
        // ACM keeps its institution session on the server: no cookie marker
        // shows up after the IdP hop, so a stable publisher landing page is the
        // only completion signal. Two polls (≈4s) skip SAML ACS hops that flash
        // a publisher URL before the final redirect. A CAS-cached SSO can finish
        // entirely between two polls, so the landing alone must suffice; every
        // WAYF / SSO / ACS hop resets the streak anyway.
        let landed = current_url.as_ref().is_some_and(|url| {
            // A Cloudflare interstitial keeps the publisher URL; it is not the
            // post-login page and must not end the wait.
            !url.as_str().contains("__cf_chl") && completes_on_publisher_landing(url.as_str())
        });
        landing_streak = if on_publisher && landed {
            landing_streak + 1
        } else {
            0
        };
        let settled_landing = landing_streak >= 2;
        if on_publisher && (gained_session || (saw_sso && has_session) || settled_landing) {
            if !confirmed {
                confirmed = true;
                log::info!(
                    "carsi: publisher session confirmed on {} (gained={gained_session} sso={saw_sso} landing={settled_landing})",
                    current_url
                        .as_ref()
                        .map(|url| url.as_str())
                        .unwrap_or_default()
                );
            }
            if !keep_portal_open {
                let _ = window.close();
                return true;
            }
            persisted_any = true;
        }
    }
}

/// Group the login window's cookies by host, keeping only the gateway and the
/// publisher origins CARSI can target. IdP / WAYF and publisher-identity hosts
/// are skipped on purpose: their cookies (campus SSO tickets, Elsevier ID
/// remember-me tokens) are not needed to fetch article PDFs.
fn carsi_cookie_pairs(window: &tauri::WebviewWindow, prefix: &str) -> Vec<(String, String)> {
    let mut allowed: Vec<String> = Vec::new();
    if let Some(host) = Url::parse(prefix)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
    {
        allowed.push(host);
    }
    for raw in CARSI_PUBLISHER_ORIGINS {
        if let Ok(url) = Url::parse(raw) {
            if let Some(host) = url.host_str() {
                allowed.push(host.to_ascii_lowercase());
            }
        }
    }
    let Ok(cookies) = window.cookies() else {
        return Vec::new();
    };
    let mut by_host: std::collections::BTreeMap<String, Vec<String>> =
        std::collections::BTreeMap::new();
    for cookie in cookies {
        let domain = cookie
            .domain()
            .unwrap_or_default()
            .trim_start_matches('.')
            .to_ascii_lowercase();
        if domain.is_empty() {
            continue;
        }
        let matched = allowed.iter().any(|host| {
            domain == *host
                || domain.ends_with(&format!(".{host}"))
                || host.ends_with(&format!(".{domain}"))
        });
        if !matched {
            continue;
        }
        by_host
            .entry(domain)
            .or_default()
            .push(format!("{}={}", cookie.name(), cookie.value()));
    }
    by_host
        .into_iter()
        .map(|(host, values)| (host, values.join("; ")))
        .collect()
}

/// URL to show in the verification window. An automatic request shows the very
/// page that was blocked — the wall is answered on that page, and the user sees
/// what they are waiting for. With no target, open OpenReview's challenge gate.
fn verification_url(target: Option<&str>) -> Url {
    if let Some(url) = target.and_then(|value| Url::parse(value).ok()) {
        if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() {
            return url;
        }
    }
    Url::parse(OPENREVIEW_CHALLENGE_URL).expect("constant challenge URL parses")
}

fn is_openreview_url(url: &Url) -> bool {
    url.host_str().is_some_and(openreview::is_openreview_host)
}

/// Captured cookies that belong to the verified `host` (subdomains included);
/// expired entries and analytics ids are dropped.
fn site_cookie_header(cookies: &[tauri::webview::Cookie<'static>], host: &str) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default();
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    cookies
        .iter()
        .filter(|cookie| {
            let domain = cookie
                .domain()
                .unwrap_or_default()
                .trim_matches('.')
                .to_ascii_lowercase();
            if domain.is_empty()
                || !(domain == host
                    || host.ends_with(&format!(".{domain}"))
                    || domain.ends_with(&format!(".{host}")))
            {
                return false;
            }
            let name = cookie.name();
            if ["_ga", "_gid", "_fb", "_hj", "__utm"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
            {
                return false;
            }
            cookie
                .expires_datetime()
                .is_none_or(|expiry| expiry.unix_timestamp() > now)
        })
        .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Probe the blocked URL with a bounded response prefix. OpenReview's
/// challenge page uses a public forum probe when there is no target PDF.
async fn verify_cookie(url: &Url, cookie: &str, require_pdf: bool) -> bool {
    if require_pdf {
        return web_verify::probe_pdf_cookie(url.as_str(), cookie).await;
    }
    if is_openreview_url(url) && url.path() == "/challenge" {
        return openreview::probe_openreview_auth(cookie).await.is_ok();
    }
    web_verify::probe_cookie(url.as_str(), cookie).await
}

/// Use the official sign-in page, including any MFA required by the account.
#[tauri::command]
#[specta::specta]
pub async fn openreview_auth_login_open(app: AppHandle) -> Result<bool, String> {
    let url = Url::parse(OPENREVIEW_LOGIN_URL).expect("constant login URL");
    if !open_verification_window(&app, OPENREVIEW_ACCOUNT_WINDOW, &url) {
        return Err("Could not open the OpenReview login window".into());
    }
    let mut interval = tokio::time::interval(VERIFICATION_POLL);
    loop {
        interval.tick().await;
        let Some(window) = app.get_webview_window(OPENREVIEW_ACCOUNT_WINDOW) else {
            return Ok(false);
        };
        let cookies = match tauri::async_runtime::spawn_blocking(move || window.cookies()).await {
            Ok(Ok(cookies)) => cookies,
            _ => continue,
        };
        let result = openreview_account::capture(&cookies).await;
        if result != Ok(false) {
            if let Some(window) = app.get_webview_window(OPENREVIEW_ACCOUNT_WINDOW) {
                let _ = window.close();
            }
            return result;
        }
    }
}

/// Return the expiry of the account session for the Settings indicator.
#[tauri::command]
#[specta::specta]
pub async fn openreview_account_expiry() -> Option<i64> {
    openreview_account::session_expiry().await
}

/// Verify a download URL selected from the paper catalog.
pub(crate) async fn verify_openreview_pdf(app: AppHandle, url: Url) -> bool {
    static INTERACTIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = INTERACTIVE.lock().await;
    if openreview::probe_account_pdf(url.as_str()).await {
        return true;
    }
    if let Some(cookie) = openreview::cookie_header_for(url.as_str()) {
        if verify_cookie(&url, &cookie, true).await {
            return true;
        }
    }
    verify_window(app, Some(url.into()), Some(VERIFICATION_AUTO_TIMEOUT), true).await
}

/// Shared entry for the Settings button and the challenge hook. `target` is
/// the blocked URL (automatic case); `timeout` bounds the automatic wait so a
/// background import never hangs on an ignored window. Async is required when
/// creating a window from WebView2 on Windows.
async fn verify_window(
    app: AppHandle,
    target: Option<String>,
    timeout: Option<std::time::Duration>,
    require_pdf: bool,
) -> bool {
    let target = verification_url(target.as_deref());
    // API attachment endpoints return JSON when challenged. The verification
    // window must navigate to the site's HTML challenge page in that case.
    let window_url = if require_pdf {
        verification_url(None)
    } else {
        target.clone()
    };
    if !open_verification_window(&app, VERIFICATION_WINDOW, &window_url) {
        return false;
    }
    monitor_verification(app, target, timeout, require_pdf).await
}

fn open_verification_window(app: &AppHandle, label: &str, url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if let Some(window) = app.get_webview_window(label) {
        // Do not reload another request's verification on the same site.
        let same_site = window
            .url()
            .is_ok_and(|current| current.host_str() == Some(host));
        if !same_site {
            let _ = window.navigate(url.clone());
        }
        let _ = window.set_focus();
        return true;
    }
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url.clone()))
        .title(host)
        .inner_size(1000.0, 750.0)
        .build()
        .is_ok()
        || app.get_webview_window(label).is_some()
}

async fn monitor_verification(
    app: AppHandle,
    target: Url,
    timeout: Option<std::time::Duration>,
    require_pdf: bool,
) -> bool {
    use std::time::Instant;

    let Some(host) = target.host_str().map(str::to_string) else {
        return false;
    };
    let started = Instant::now();
    let mut last_probe: Option<String> = None;
    let mut last_account: Option<String> = None;
    let mut interval = tokio::time::interval(VERIFICATION_POLL);
    loop {
        interval.tick().await;
        if timeout.is_some_and(|limit| started.elapsed() > limit) {
            if let Some(window) = app.get_webview_window(VERIFICATION_WINDOW) {
                let _ = window.close();
            }
            return false;
        }
        let Some(window) = app.get_webview_window(VERIFICATION_WINDOW) else {
            return false;
        };
        let cookies = match tauri::async_runtime::spawn_blocking(move || window.cookies()).await {
            Ok(Ok(cookies)) => cookies,
            _ => continue,
        };
        let is_openreview = is_openreview_url(&target);
        if is_openreview && require_pdf {
            if let Some(access) = openreview_account::access_cookie(&cookies) {
                if last_account.as_deref() != Some(access) {
                    last_account = Some(access.to_owned());
                    if openreview_account::capture(&cookies).await == Ok(true)
                        && openreview::probe_account_pdf(target.as_str()).await
                    {
                        if let Some(window) = app.get_webview_window(VERIFICATION_WINDOW) {
                            let _ = window.close();
                        }
                        return true;
                    }
                }
            }
        }
        let mut cookie = site_cookie_header(&cookies, &host);
        if is_openreview {
            cookie = openreview::verification_cookies(&cookie);
        }
        if cookie.is_empty() || last_probe.as_deref() == Some(cookie.as_str()) {
            continue;
        }
        last_probe = Some(cookie.clone());
        // Interstitials set unrelated cookies of their own; only a probe that
        // reaches the site's content proves the credential.
        if !verify_cookie(&target, &cookie, require_pdf).await {
            continue;
        }
        // The same captured cookie has to be visible to the download and
        // page-snapshot layers, and every opened window: the session map holds
        // it for any site, and OpenReview keeps its durable Settings row.
        web_verify::set_site_cookie(target.as_str(), &cookie);
        if is_openreview {
            let expires_at = openreview::credential_expiry(&cookie).unwrap_or(0);
            let store = app.state::<AppSettingsStore>();
            let Ok(Some(settings)) = store.update_openreview_auth(cookie, expires_at) else {
                continue;
            };
            let _ = app.emit("settings:changed", settings);
        }
        if let Some(window) = app.get_webview_window(VERIFICATION_WINDOW) {
            let _ = window.close();
        }
        return true;
    }
}

/// Install the core verification hook: a download or page fetch that hits an
/// interactive wall opens the verification window on that URL (bounded by
/// [`VERIFICATION_AUTO_TIMEOUT`]), and the request retries once with the
/// captured cookie. Without a Host (headless CLI) the operation fails with a
/// readable "verification required" reason instead.
pub fn install_web_verification_hook(app: AppHandle) {
    openreview::install_access_token_provider(openreview_account::access_token);
    web_verify::install_auth_requester(move |url| -> BoxFuture<'static, Option<String>> {
        let app = app.clone();
        Box::pin(async move {
            let target = Some(url.clone());
            let _ = verify_window(app, target, Some(VERIFICATION_AUTO_TIMEOUT), false).await;
            // A concurrent waiter may have completed the same window; the
            // stored credential is the shared outcome either way.
            openreview::cookie_header_for(&url).or_else(|| web_verify::cookie_header_for(&url))
        })
    });
}

#[tauri::command]
#[specta::specta]
pub fn settings_get(store: State<'_, AppSettingsStore>) -> ApiResult<SettingsGetResult> {
    match store.get() {
        Ok(r) => ApiResult::ok(r),
        Err(e) => map_err(e),
    }
}

/// Detected OS system proxy (Windows "Internet Settings"). Host requests
/// already fall back to it when the app proxy is off; the updater plugin and
/// the settings UI query it here.
#[tauri::command]
#[specta::specta]
pub fn network_system_proxy() -> ApiResult<Option<String>> {
    ApiResult::ok(crate::core::http::system_proxy_url())
}

/// Return unique system font family names (sorted). Empty on mobile / failure.
///
/// Scanning system fonts is slow (disk walk on Windows), so it runs in
/// `run_blocking` and the result is cached for the process lifetime — the
/// installed-font set does not change while the app is running.
#[tauri::command]
#[specta::specta]
pub async fn list_system_fonts() -> ApiResult<Vec<String>> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        ApiResult::ok(Vec::new())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        use crate::core::blocking::run_blocking;
        use std::sync::OnceLock;

        static FONTS: OnceLock<Vec<String>> = OnceLock::new();
        if let Some(names) = FONTS.get() {
            return ApiResult::ok(names.clone());
        }
        run_blocking(move || {
            let names = FONTS.get_or_init(|| {
                use std::collections::BTreeSet;
                let mut db = fontdb::Database::new();
                db.load_system_fonts();
                let mut names = BTreeSet::new();
                for face in db.faces() {
                    for (family, _) in &face.families {
                        let t = family.trim();
                        if !t.is_empty() {
                            names.insert(t.to_string());
                        }
                    }
                }
                names.into_iter().collect()
            });
            ApiResult::ok(names.clone())
        })
        .await
    }
}

/// Persist the full settings snapshot and broadcast `settings:changed`.
///
/// Domain side effects are not wired here: they run as
/// [`AppSettingsStore::subscribe`] listeners registered by the app assembly
/// (see `app/mod.rs`), fired inside `store.set` with the redacted snapshot.
///
/// `async` is deliberate. A synchronous `#[tauri::command]` runs inside the
/// WebView2 interface-thread IPC callback, and this path rewrites
/// `settings.json` and fans out to every subscriber on each edit. Keep the
/// `AppHandle` argument rather than `State<'_, _>`: an async command cannot
/// borrow the invoke context.
#[tauri::command]
#[specta::specta]
pub async fn settings_set(app: AppHandle, settings: AppSettings) -> ApiResult<AppSettings> {
    let store = app.state::<AppSettingsStore>();
    if let Err(e) = crate::core::http::configure_proxy(
        settings.network_proxy_enabled,
        &settings.network_proxy_url,
    ) {
        return map_err(e);
    }
    match store.set(settings) {
        Ok(s) => {
            // Keep every window's settings cache fresh (settings window, main windows).
            let _ = app.emit("settings:changed", &s);
            ApiResult::ok(s)
        }
        Err(e) => map_err(e),
    }
}

/// Built-in institution gateway presets for the settings quick-fill menu.
/// The registry lives in `agentero-core/.../institution_proxy/presets.json`;
/// exposing it here keeps the UI free of a duplicated address list.
#[tauri::command]
#[specta::specta]
pub fn institution_proxy_presets() -> ApiResult<Vec<InstitutionProxyPreset>> {
    ApiResult::ok(agentero_core::features::paper::import::institution_proxy::presets())
}

/// Verify access to the preset's campus page or the default publisher PDF.
#[tauri::command]
#[specta::specta]
pub async fn institution_proxy_probe(
    app: AppHandle,
    prefix_override: Option<String>,
) -> ApiResult<InstitutionProxyProbe> {
    let store = app.state::<AppSettingsStore>();
    let (kind, prefix, cookie) = match prefix_override {
        // Per-publisher CARSI checks probe a preset without changing the saved
        // configuration; the cookie map is shared across publishers.
        Some(prefix) => {
            let kind = if is_carsi_sso_prefix(&prefix) {
                InstitutionProxyKind::Carsi
            } else {
                store
                    .institution_proxy_target()
                    .map(|(kind, _)| kind)
                    .unwrap_or(InstitutionProxyKind::Auto)
            };
            let cookie = store.institution_proxy_cookie_for(kind, &prefix);
            (kind, prefix, cookie)
        }
        None => {
            let Some(configured) = store.institution_proxy() else {
                return ApiResult::err(agentero_core::error::AppError::message(
                    "prefix not configured",
                ));
            };
            configured
        }
    };
    match probe_institution_proxy(kind, &prefix, &cookie).await {
        Ok(probe) => ApiResult::ok(probe),
        Err(e) => ApiResult::err(agentero_core::error::AppError::domain(
            if e.contains("not logged in") {
                "institution_proxy_not_logged_in"
            } else if e.contains("authentication required") || e.contains("HTTP 401") {
                "institution_proxy_auth_required"
            } else {
                "institution_proxy_probe_failed"
            },
            e,
        )),
    }
}

/// Clear the saved institution proxy cookie, close any open login window for
/// the gateway, and delete matching gateway (and CARSI publisher) cookies from
/// the WebView cookie store so the next sign-in starts fresh.
#[tauri::command]
#[specta::specta]
pub async fn institution_proxy_login_clear(
    caller: tauri::WebviewWindow,
    prefix: Option<String>,
) -> ApiResult<AppSettings> {
    PROXY_CLEAR_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let app = caller.app_handle().clone();
    let store = app.state::<AppSettingsStore>();
    let configured = store.institution_proxy_target();
    let target_hosts = institution_clear_target_hosts(
        configured.as_ref().map(|(kind, _)| *kind),
        configured
            .as_ref()
            .map(|(_, saved_prefix)| saved_prefix.as_str()),
        prefix.as_deref(),
    );
    let settings = match store.clear_institution_proxy_cookie(prefix.as_deref()) {
        Ok(s) => s,
        Err(e) => return map_err(e),
    };
    let _ = app.emit("settings:changed", &settings);
    for (label, window) in app.webview_windows() {
        if label.starts_with(INSTITUTION_PROXY_LOGIN_WINDOW_PREFIX) {
            let _ = window.close();
        }
    }
    if !target_hosts.is_empty() {
        settle_cleared_institution_cookies(&caller, target_hosts).await;
    }
    ApiResult::ok(settings)
}

/// Probe the configured EasyScholar key by querying a stable journal.
/// Returns false when no key is configured, the request fails, or the API
/// rejects the key (non-200 / non-200 code).
#[tauri::command]
#[specta::specta]
pub async fn easy_scholar_probe(app: AppHandle) -> ApiResult<bool> {
    use crate::features::paper::scholar_api::sources::easy_scholar::EasyScholarApi;

    let store = app.state::<AppSettingsStore>();
    let Some(key) = store.easy_scholar_key() else {
        return ApiResult::ok(false);
    };
    let source = EasyScholarApi::new(key);
    let ok = match source.fetch_raw("Nature").await {
        Ok(json) => json
            .get("code")
            .and_then(|v| v.as_i64())
            .is_some_and(|code| code == 200),
        Err(_) => false,
    };
    ApiResult::ok(ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_target_hosts_matches_gateway_subdomains_and_never_unrelated_or_public_suffix() {
        let hosts = institution_clear_target_hosts(
            Some(InstitutionProxyKind::Wengine),
            Some("https://webvpn.zju.edu.cn"),
            None,
        );
        assert_eq!(hosts, vec!["webvpn.zju.edu.cn".to_string()]);
        assert!(cookie_domain_matches_clear_targets(
            "webvpn.zju.edu.cn",
            &hosts
        ));
        assert!(cookie_domain_matches_clear_targets(
            ".webvpn.zju.edu.cn",
            &hosts
        ));
        assert!(cookie_domain_matches_clear_targets(
            "www-nature-com-443.webvpn.zju.edu.cn",
            &hosts
        ));
        assert!(cookie_domain_matches_clear_targets(".zju.edu.cn", &hosts));
        assert!(!cookie_domain_matches_clear_targets("edu.cn", &hosts));
        assert!(!cookie_domain_matches_clear_targets(".edu.cn", &hosts));
        assert!(!cookie_domain_matches_clear_targets(
            "openreview.net",
            &hosts
        ));
    }

    #[test]
    fn clear_target_hosts_includes_carsi_publishers_when_carsi() {
        let hosts = institution_clear_target_hosts(
            Some(InstitutionProxyKind::Carsi),
            Some("https://dl.acm.org/action/ssostart"),
            None,
        );
        assert!(hosts.contains(&"dl.acm.org".to_string()));
        assert!(hosts.contains(&"ieeexplore.ieee.org".to_string()));
        assert!(hosts.contains(&"www.sciencedirect.com".to_string()));
        assert!(hosts.contains(&"ds.carsi.edu.cn".to_string()));
        assert!(cookie_domain_matches_clear_targets(
            ".sciencedirect.com",
            &hosts
        ));
        assert!(!cookie_domain_matches_clear_targets("github.com", &hosts));
    }

    #[test]
    fn clear_target_hosts_isolates_explicit_gateway_and_stale_carsi_prefix() {
        let ustc_only = institution_clear_target_hosts(
            Some(InstitutionProxyKind::Wengine),
            Some("https://webvpn.zju.edu.cn"),
            Some("https://wvpn.ustc.edu.cn"),
        );
        assert_eq!(ustc_only, vec!["wvpn.ustc.edu.cn".to_string()]);

        let carsi_with_stale_gateway = institution_clear_target_hosts(
            Some(InstitutionProxyKind::Carsi),
            Some("https://webvpn.zju.edu.cn"),
            None,
        );
        assert!(!carsi_with_stale_gateway.contains(&"webvpn.zju.edu.cn".to_string()));
        assert!(carsi_with_stale_gateway.contains(&"dl.acm.org".to_string()));
    }
}
