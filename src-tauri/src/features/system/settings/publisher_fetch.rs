//! Offscreen WebView fetcher for publisher PDFs behind CARSI.
//!
//! Publisher CDNs (Cloudflare in front of `dl.acm.org`, IEEE's `stamp.jsp`
//! session checks, Atypon) bind CARSI SAML sessions to the WebView TLS stack
//! and to `HttpOnly` cookies held inside the login WebView, rejecting plain
//! `reqwest` requests with HTTP 403 / 502. This module opens a hidden window
//! that shares the app's persistent cookie jar, lets the page's own JavaScript
//! fetch the PDF with `credentials: "include"`, and routes the resulting
//! download or probe signal back to the caller.

use super::wk_cookies::{self, LiveCookie};
use agentero_core::features::paper::import::institution_proxy::{
    carsi_seed_domain, carsi_seed_entries, InstitutionProxyKind,
};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{DownloadEvent, PageLoadEvent};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// How long a publisher PDF may take inside the WebView. A first visit can
/// answer with a Cloudflare / AWS WAF JavaScript challenge, and WKWebView
/// needs 10–20s to clear it before the real document loads (measured against
/// `dl.acm.org` on macOS); on slow campus links the wall plus the fetch can
/// outgrow a tighter budget (#1374: probes timed out while the challenge was
/// still clearing), so this covers the wall, the challenge retry and the
/// document fetch.
const PUBLISHER_FETCH_TIMEOUT: u64 = 50;
const PUBLISHER_PROBE_TIMEOUT: u64 = 90;

/// Title prefix used by injected probe/fetch scripts to signal outcomes via
/// `on_document_title_changed`. Avoiding `<a href="blob:..." download>` for
/// control signals keeps CSP and WKWebView download policies out of the way,
/// and works even when macOS WKWebView renders a PDF inline.
const CARSI_SIGNAL_PREFIX: &str = "__agentero_signal__:";
const CARSI_TRACE_PREFIX: &str = "__agentero_trace__:";

/// Shared JS helpers injected into both probe and download scripts:
/// Cloudflare/AWS WAF challenge detection, sentinel signaling, SSO redirect
/// detection, and PDF link discovery.
const CARSI_CHALLENGE_JS: &str = r#"
  const CARSI_EXPLICIT_PDF_URL = /*__CARSI_EXPLICIT_PDF_URL__*/;
  function carsiChallengePage() {
    const href = String(location.href || "").toLowerCase();
    const title = String(document.title || "").trim().toLowerCase();
    const text = String((document.body && document.body.innerText) || "")
      .slice(0, 6000)
      .toLowerCase();
    if (carsiChallengeMarkup(href, title, text)) return true;
    // Detect active interstitial bot challenges without matching Cloudflare's
    // passive Bot Management JS Detection (`jsd/main.js` under
    // `/cdn-cgi/challenge-platform/`) or Turnstile widgets that appear on
    // normal 200 OK publisher pages like `https://dl.acm.org/`.
    try {
      if (
        typeof window.AwsWafIntegration !== "undefined" ||
        typeof window.gokuProps !== "undefined" ||
        document.querySelector('script[src*="awswaf"]') ||
        document.querySelector('#cf-challenge-running, #challenge-running, #challenge-stage') ||
        (document.getElementById("challenge-container") && text.trim().length < 500) ||
        (document.getElementById("captcha-box") && (title === "" || title === "sciencedirect"))
      ) {
        return true;
      }
    } catch (_) {}
    return false;
  }
  function carsiChallengeMarkup(href, title, text) {
    return (
      href.includes("__cf_chl") ||
      href.includes("/cdn-cgi/challenge-platform") ||
      href.includes("crasolve=1") ||
      title.includes("just a moment") ||
      title.includes("请稍候") ||
      title.includes("attention required") ||
      title.includes("verify you are human") ||
      title.includes("human verification") ||
      title.includes("security verification") ||
      title.includes("security check") ||
      text.includes("cf-browser-verification") ||
      text.includes("awswaf") ||
      text.includes("challenge-container") ||
      text.includes("正在安全验证") ||
      text.includes("checking your browser") ||
      text.includes("checking your browser before accessing") ||
      text.includes("enable javascript and cookies to continue") ||
      text.includes("are you a robot") ||
      text.includes("confirm you are a human") ||
      text.includes("verifying you are human") ||
      text.includes("请确认您是人类")
    );
  }
  function traceStage(msg) {
    try {
      document.title = "__agentero_trace__:" + msg;
    } catch (_) {}
  }
  function isResponseChallenge(resp, pdfUrl, snippet) {
    try {
      const cfMitigated = String(
        (resp && resp.headers && resp.headers.get("cf-mitigated")) || ""
      ).toLowerCase();
      if (cfMitigated.includes("challenge")) return true;
    } catch (_) {}
    return carsiChallengeMarkup(String((resp && resp.url) || pdfUrl).toLowerCase(), "", snippet);
  }
  function followPendingPdfRedirect(href, lower) {
    if (!lower.includes("pdfft")) return false;
    try {
      if (document.querySelector('meta[http-equiv="refresh" i]')) return true;
      const direct = document.querySelector('a[href*="sciencedirectassets.com"]');
      if (direct && direct.href && direct.href !== href) {
        location.href = direct.href;
        return true;
      }
    } catch (_) {}
    return false;
  }
  function signalSentinel(kind, fallbackName) {
    try {
      document.title = "__agentero_signal__:" + kind;
      return;
    } catch (_) {}
    try {
      const b = new Blob(["0"], { type: "application/octet-stream" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = fallbackName;
      (document.body || document.documentElement).appendChild(a);
      a.click();
    } catch (_) {}
  }
  function isSsoRedirect(lower) {
    return (
      lower.includes("/ssostart") ||
      lower.includes("/showlogin") ||
      lower.includes("wayf") ||
      lower.includes("carsi") ||
      lower.includes("/shibboleth") ||
      lower.includes("/saml") ||
      lower.includes("/idp/") ||
      lower.includes("/cas/") ||
      lower.includes("/as/authorization.oauth2") ||
      lower.includes("authn.sd.elsevier")
    );
  }
  function pickPdfUrl(href, lower) {
    if (CARSI_EXPLICIT_PDF_URL) {
      try {
        const u = new URL(CARSI_EXPLICIT_PDF_URL);
        if (u.origin === location.origin) return u.href;
      } catch (_) {}
    }
    if (lower.includes("/doi/pdf/") || lower.endsWith(".pdf") || lower.includes("pdfft")) {
      return href;
    }
    const iframe = document.querySelector('iframe[src*="getPDF.jsp"], iframe[src*=".pdf"]');
    if (iframe && iframe.src) return iframe.src;
    const meta = document.querySelector('meta[name="citation_pdf_url"]');
    if (meta && meta.content) {
      try {
        const u = new URL(meta.content, href);
        if (u.origin === location.origin) return u.href;
      } catch (_) {}
    }
    const sel = 'a[href*="/doi/pdf/"], a[href*="/content/pdf/"], a[href*="pdfft"], a[href*="pdfdirect"]';
    const link = document.querySelector(sel);
    if (link && link.href) return link.href;
    const arMatch = /arnumber=(\d+)/i.exec(href) || /\/document\/(\d+)/i.exec(href);
    if (lower.includes("ieeexplore.ieee.org") && arMatch) {
      return location.origin + "/stampPDF/getPDF.jsp?tp=&arnumber=" + arMatch[1] + "&ref=";
    }
    return href;
  }
"#;

const CARSI_CHALLENGE_MARKER: &str = "/*__CARSI_CHALLENGE_JS__*/";
const CARSI_EXPLICIT_PDF_MARKER: &str = "/*__CARSI_EXPLICIT_PDF_URL__*/";

fn carsi_script(script: &str, explicit_pdf_url: Option<&str>) -> String {
    let explicit_literal =
        serde_json::to_string(&explicit_pdf_url).unwrap_or_else(|_| "null".into());
    let helpers = CARSI_CHALLENGE_JS.replace(CARSI_EXPLICIT_PDF_MARKER, &explicit_literal);
    script.replace(CARSI_CHALLENGE_MARKER, &helpers)
}

/// For direct same-origin publisher PDF URLs (ACM, Springer, Nature, Wiley),
/// navigate the hidden WebView to the publisher's non-sandboxed HTML origin
/// root and pass the exact PDF URL to the injected script.
///
/// Direct navigation to `/doi/pdf/...` on macOS WKWebView downloads the entire
/// PDF even during a head-only probe and renders it inline inside a
/// `Content-Security-Policy: sandbox` PDF document (where page-world JS is
/// blocked and same-origin `fetch()` fails due to the opaque `"null"` origin).
///
/// IEEE `stamp.jsp` (already HTML) and ScienceDirect `/pdfft` (cross-origin
/// redirect to `pdf.sciencedirectassets.com`) keep direct navigation.
fn bootstrap_nav_url(normalized_url: &str) -> (String, Option<String>) {
    let Ok(url) = Url::parse(normalized_url) else {
        return (normalized_url.to_string(), None);
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    let is_direct_same_origin_pdf = (host == "dl.acm.org" && path.contains("/doi/pdf/"))
        || (host == "link.springer.com" && path.contains("/content/pdf/"))
        || (host == "www.nature.com" && path.ends_with(".pdf"))
        || (host == "onlinelibrary.wiley.com" && path.contains("/doi/pdfdirect/"));
    if is_direct_same_origin_pdf {
        let origin_root = format!("{}/", url.origin().ascii_serialization());
        (origin_root, Some(normalized_url.to_string()))
    } else {
        (normalized_url.to_string(), None)
    }
}

fn parse_carsi_signal(title: &str, probe: bool) -> Option<Result<Vec<u8>, String>> {
    let kind = title.strip_prefix(CARSI_SIGNAL_PREFIX)?;
    match kind {
        "probe_ok" if probe => Some(Ok(b"%PDF".to_vec())),
        "auth_required" => Some(Err(
            "authentication required: institutional session missing or expired".into(),
        )),
        "not_pdf" => Some(Err(
            "response was HTML, not a PDF (institution may not subscribe to this resource)".into(),
        )),
        "challenge_blocked" => Some(Err("publisher bot challenge blocked PDF fetch".into())),
        _ => None,
    }
}

fn is_safe_cookie_name(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| {
            b.is_ascii()
                && b > 0x20
                && b != 0x7f
                && !matches!(
                    b,
                    b';' | b'=' | b',' | b'"' | b'\\' | b'(' | b')' | b'<' | b'>'
                )
        })
}

fn is_safe_cookie_value(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii() && b >= 0x20 && b != 0x7f && b != b';')
}

fn is_safe_cookie_domain(s: &str) -> bool {
    let trimmed = s.trim_start_matches('.');
    !trimmed.is_empty()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn cookie_covers_host(cookie: &LiveCookie, target_host: &str) -> bool {
    let raw = cookie.domain.trim().to_ascii_lowercase();
    let norm = raw.trim_start_matches('.').trim_end_matches('.');
    if norm.is_empty() {
        return false;
    }
    if norm == target_host {
        return true;
    }
    if cookie.preserves_leading_dot {
        raw.starts_with('.') && target_host.ends_with(&format!(".{norm}"))
    } else {
        target_host.ends_with(&format!(".{norm}"))
    }
}

/// Filter saved CARSI cookie seeds down to entries missing from the live
/// WebView cookie store, formatted with a leading dot on parent domains so
/// macOS `NSHTTPCookie` (and WebView2) delivers them to subdomains.
///
/// Skipping cookies already present in the live store avoids clobbering active
/// `HttpOnly`/`Secure`/`SameSite` session and `cf_clearance` cookies right
/// after login.
fn missing_carsi_seeds(
    seeds: Vec<(String, String, String)>,
    existing: &[LiveCookie],
    target_host: &str,
    now_unix: i64,
) -> Vec<(String, String, String)> {
    let host = target_host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (domain, name, value) in seeds {
        let seed_domain = carsi_seed_domain(&domain, &host);
        if !is_safe_cookie_domain(&seed_domain)
            || !is_safe_cookie_name(&name)
            || !is_safe_cookie_value(&value)
        {
            continue;
        }
        let already_live = existing.iter().any(|cookie| {
            cookie.name == name
                && !cookie.value.trim().trim_matches('"').is_empty()
                && cookie.expires_unix.is_none_or(|expiry| expiry > now_unix)
                && cookie_covers_host(cookie, &host)
        });
        if !already_live {
            out.push((seed_domain, name, value));
        }
    }
    out
}

async fn seed_missing_cookies_on_window(
    window: &tauri::WebviewWindow,
    seeds: Vec<(String, String, String)>,
    target_host: &str,
    secure: bool,
) -> Result<usize, String> {
    let existing = wk_cookies::read_live_cookies(window)
        .await
        .unwrap_or_default();
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default();
    let missing = missing_carsi_seeds(seeds, &existing, target_host, now_unix);
    wk_cookies::set_cookies(window, missing, secure).await
}

async fn restore_missing_cookies(
    window: &tauri::WebviewWindow,
    seeds: Vec<(String, String, String)>,
    target_host: &str,
    nav_url: &Url,
) {
    match seed_missing_cookies_on_window(window, seeds, target_host, nav_url.scheme() == "https")
        .await
    {
        Ok(0) => {}
        Ok(n) => log::info!(
            "carsi: restored {} missing saved cookie(s) into the WebView profile for {}",
            n,
            nav_url
        ),
        Err(e) => log::warn!("carsi: cookie seeding failed ({e}); continuing without restore"),
    }
}

type FetchOutcomeTx =
    std::sync::Mutex<Option<tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>>>;

fn finish_fetch(slot: &FetchOutcomeTx, outcome: Result<Vec<u8>, String>) {
    if let Ok(mut guard) = slot.lock() {
        if let Some(sender) = guard.take() {
            let _ = sender.send(outcome);
        }
    }
}

/// Fetch a publisher PDF inside a WebView sharing the app profile.
pub async fn webview_fetch_publisher_pdf(
    app: AppHandle,
    target_url: String,
) -> Result<Vec<u8>, String> {
    fetch_publisher_pdf(app, target_url, PUBLISHER_FETCH_TIMEOUT, false).await
}

/// Head-only probe: confirms the publisher serves a `%PDF` body without
/// downloading the whole file. Used for CARSI session verification.
pub async fn webview_probe_publisher_pdf(
    app: AppHandle,
    target_url: String,
) -> Result<usize, String> {
    fetch_publisher_pdf(app, target_url, PUBLISHER_PROBE_TIMEOUT, true)
        .await
        .map(|bytes| bytes.len())
}

async fn fetch_publisher_pdf(
    app: AppHandle,
    target_url: String,
    timeout_secs: u64,
    probe: bool,
) -> Result<Vec<u8>, String> {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::sync::{oneshot, Mutex as AsyncMutex};

    static FETCH_SERIALIZER: std::sync::OnceLock<AsyncMutex<()>> = std::sync::OnceLock::new();
    let _guard = FETCH_SERIALIZER
        .get_or_init(|| AsyncMutex::new(()))
        .lock()
        .await;

    let normalized_url =
        if target_url.contains("dl.acm.org/doi/pdf/") && !target_url.contains("download=") {
            format!("{target_url}?download=true")
        } else if target_url.contains("ieeexplore.ieee.org/stampPDF/getPDF.jsp") {
            target_url.replace("/stampPDF/getPDF.jsp", "/stamp/stamp.jsp")
        } else {
            target_url.clone()
        };

    let (bootstrap_url, initial_explicit_pdf) = bootstrap_nav_url(&normalized_url);
    let nav_url = Url::parse(&bootstrap_url).map_err(|e| e.to_string())?;
    let target_host = nav_url
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let label = format!("carsi-fetch-{id}");
    let staging_path = std::env::temp_dir().join(format!("agentero-carsi-{id}.pdf"));

    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));

    let dl_tx = Arc::clone(&tx_slot);
    let title_tx = Arc::clone(&tx_slot);
    let dl_staging = staging_path.clone();
    let last_url = Arc::new(Mutex::new(String::new()));
    let last_title = Arc::new(Mutex::new(String::new()));
    let last_stage = Arc::new(Mutex::new(String::new()));
    let explicit_pdf_slot = Arc::new(Mutex::new(initial_explicit_pdf));
    let sandbox_bounced = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let page_last_url = Arc::clone(&last_url);
    let title_last_url = Arc::clone(&last_url);
    let title_last_title = Arc::clone(&last_title);
    let title_last_stage = Arc::clone(&last_stage);
    let page_last_stage = Arc::clone(&last_stage);
    let title_explicit_pdf = Arc::clone(&explicit_pdf_slot);
    let page_explicit_pdf = Arc::clone(&explicit_pdf_slot);
    let title_sandbox_bounced = Arc::clone(&sandbox_bounced);

    let download_script = r#"
(function () {
/*__CARSI_CHALLENGE_JS__*/
  const href = String(location.href || "");
  const lower = href.toLowerCase();
  // Seeding flow: the window starts on about:blank while saved cookies are
  // restored into the profile. Nothing to fetch there — the target page load
  // runs this script again after the navigation.
  if (location.protocol === "about:") return "about_blank";
  // A bot wall replaces itself once its challenge passes; let the next
  // PageLoadEvent run this script on the real page instead of failing here.
  if (carsiChallengePage()) return "challenge_page";
  if (window.__agenteroCarsiHandled) return "already_handled";
  window.__agenteroCarsiHandled = true;
  if (isSsoRedirect(lower)) {
    signalSentinel("auth_required", "__agentero_auth_required__");
    return "sso_redirect";
  }
  if (followPendingPdfRedirect(href, lower)) return "pending_redirect";
  // Inline PDF served with `Content-Security-Policy: sandbox` has an opaque
  // `"null"` origin where same-origin `fetch()` fails; bounce once to the
  // publisher's non-sandboxed origin root so `fetch()` can read the PDF bytes.
  if (
    String(document.contentType || "").toLowerCase().includes("application/pdf") &&
    location.origin === "null"
  ) {
    signalSentinel("sandbox_pdf_retry", "__agentero_not_pdf__");
    return "sandbox_pdf_retry";
  }
  const pdfUrl = pickPdfUrl(href, lower);
  (async function () {
    try {
      await new Promise((r) => setTimeout(r, 350));
      const resp = await fetch(pdfUrl, { credentials: "include" });
      traceStage("dl_status=" + resp.status + " ct=" + String((resp.headers && resp.headers.get("content-type")) || ""));
      if (isSsoRedirect(String(resp.url || "").toLowerCase())) {
        signalSentinel("auth_required", "__agentero_auth_required__");
        return;
      }
      if (resp.status === 401 || resp.status === 403 || resp.status === 202 || resp.status === 503) {
        let snippet = "";
        try { snippet = (await resp.text()).slice(0, 4000).toLowerCase(); } catch (_) {}
        if (isResponseChallenge(resp, pdfUrl, snippet)) {
          if (pdfUrl !== href) {
            location.href = pdfUrl;
            return;
          }
          signalSentinel("challenge_blocked", "__agentero_not_pdf__");
          return;
        }
        if (resp.status === 401 || resp.status === 403) {
          signalSentinel("auth_required", "__agentero_auth_required__");
          return;
        }
        signalSentinel("not_pdf", "__agentero_not_pdf__");
        return;
      }
      const buf = await resp.arrayBuffer();
      const head = new Uint8Array(buf.slice(0, 5));
      if (head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
        const blob = new Blob([buf], { type: "application/pdf" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "paper.pdf";
        (document.body || document.documentElement).appendChild(a);
        a.click();
        return;
      }
      const snippet = new TextDecoder("utf-8", { fatal: false })
        .decode(new Uint8Array(buf.slice(0, 4096)))
        .toLowerCase();
      if (isResponseChallenge(resp, pdfUrl, snippet)) {
        if (pdfUrl !== href) {
          location.href = pdfUrl;
          return;
        }
        signalSentinel("challenge_blocked", "__agentero_not_pdf__");
        return;
      }
      // HTML body: a paywall / unsubscribed page is not an expired session.
      // Real SSO redirects are caught by the URL check above; 401/403 by the
      // status check. Leave session validity to the saved-cookie marker.
      signalSentinel("not_pdf", "__agentero_not_pdf__");
    } catch (err) {
      traceStage("dl_err=" + String((err && err.message) || err));
      if (pdfUrl !== href) {
        location.href = pdfUrl;
        return;
      }
      signalSentinel("not_pdf", "__agentero_not_pdf__");
    }
  })();
  return "started_dl:" + pdfUrl;
})();
"#;

    let probe_script = r#"
(function () {
/*__CARSI_CHALLENGE_JS__*/
  function signalPdf() {
    try {
      document.title = "__agentero_signal__:probe_ok";
      return;
    } catch (_) {}
    try {
      const b = new Blob(["%PDF"], { type: "application/pdf" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = "paper.pdf";
      (document.body || document.documentElement).appendChild(a);
      a.click();
    } catch (_) {}
  }
  const href = String(location.href || "");
  const lower = href.toLowerCase();
  // Seeding flow: the window starts on about:blank while saved cookies are
  // restored into the profile. Nothing to probe there.
  if (location.protocol === "about:") return "about_blank";
  // A bot wall replaces itself once its challenge passes; let the next
  // PageLoadEvent run this script on the real page instead of failing here.
  if (carsiChallengePage()) return "challenge_page";
  if (window.__agenteroCarsiHandled) return "already_handled";
  window.__agenteroCarsiHandled = true;
  // macOS WKWebView renders inline application/pdf responses inside its native
  // PDF viewer (`canShowMIMEType == true`). Running in `defaultClientWorld`
  // lets us inspect `document.contentType` even under `CSP: sandbox`, proving
  // PDF access without issuing a second fetch.
  if (String(document.contentType || "").toLowerCase().includes("application/pdf")) {
    signalPdf();
    return "inline_pdf";
  }
  if (isSsoRedirect(lower)) {
    signalSentinel("auth_required", "__agentero_auth_required__");
    return "sso_redirect";
  }
  if (followPendingPdfRedirect(href, lower)) return "pending_redirect";
  function isPdfMagic(bytes) {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46
    );
  }
  async function readPrefix(resp, limit, ac) {
    if (resp.body && resp.body.getReader) {
      const reader = resp.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < limit) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            chunks.push(value);
            total += value.length;
            if (total >= 4 && isPdfMagic(chunks[0])) break;
          }
        }
      } finally {
        if (ac) { try { ac.abort(); } catch (_) {} }
        try { Promise.resolve(reader.cancel()).catch(function () {}); } catch (_) {}
      }
      const out = new Uint8Array(Math.min(total, limit));
      let offset = 0;
      for (const c of chunks) {
        const take = Math.min(c.length, out.length - offset);
        out.set(c.subarray(0, take), offset);
        offset += take;
        if (offset >= out.length) break;
      }
      return out;
    }
    const buf = await resp.arrayBuffer();
    return new Uint8Array(buf.slice(0, limit));
  }
  const pdfUrl = pickPdfUrl(href, lower);
  (async function () {
    let fetchTimer = null;
    try {
      await new Promise((r) => setTimeout(r, 350));
      let ac = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (ac) {
        fetchTimer = setTimeout(function () { try { ac.abort(); } catch (_) {} }, 25000);
      }
      let resp = await fetch(pdfUrl, {
        credentials: "include",
        headers: { Range: "bytes=0-4095" },
        signal: ac ? ac.signal : undefined,
      });
      // Some publisher gateways reject Range probes (416/400/501); fall back
      // to a normal GET and cancel the stream right after reading the header.
      if (resp.status === 416 || resp.status === 400 || resp.status === 501) {
        if (fetchTimer) clearTimeout(fetchTimer);
        ac = typeof AbortController !== "undefined" ? new AbortController() : null;
        if (ac) {
          fetchTimer = setTimeout(function () { try { ac.abort(); } catch (_) {} }, 25000);
        }
        resp = await fetch(pdfUrl, {
          credentials: "include",
          signal: ac ? ac.signal : undefined,
        });
      }
      traceStage("probe_status=" + resp.status + " ct=" + String((resp.headers && resp.headers.get("content-type")) || ""));
      if (isSsoRedirect(String(resp.url || "").toLowerCase())) {
        if (ac) { try { ac.abort(); } catch (_) {} }
        signalSentinel("auth_required", "__agentero_auth_required__");
        return;
      }
      if (resp.status === 401 || resp.status === 403 || resp.status === 202 || resp.status === 503) {
        const bytes = await readPrefix(resp, 4096, ac);
        const snippet = new TextDecoder("utf-8", { fatal: false }).decode(bytes).toLowerCase();
        if (isResponseChallenge(resp, pdfUrl, snippet)) {
          if (pdfUrl !== href) {
            location.href = pdfUrl;
            return;
          }
          signalSentinel("challenge_blocked", "__agentero_not_pdf__");
          return;
        }
        if (resp.status === 401 || resp.status === 403) {
          signalSentinel("auth_required", "__agentero_auth_required__");
          return;
        }
        signalSentinel("not_pdf", "__agentero_not_pdf__");
        return;
      }
      if (!resp.ok) {
        if (ac) { try { ac.abort(); } catch (_) {} }
        signalSentinel("not_pdf", "__agentero_not_pdf__");
        return;
      }
      const chunk = await readPrefix(resp, 4096, ac);
      if (isPdfMagic(chunk)) {
        signalPdf();
        return;
      }
      const snippet = new TextDecoder("utf-8", { fatal: false }).decode(chunk).toLowerCase();
      if (isResponseChallenge(resp, pdfUrl, snippet)) {
        if (pdfUrl !== href) {
          location.href = pdfUrl;
          return;
        }
        signalSentinel("challenge_blocked", "__agentero_not_pdf__");
        return;
      }
      // HTML body: paywall / unsubscribed is not an expired session (see the
      // download script). SSO redirects and 401/403 are handled above.
      signalSentinel("not_pdf", "__agentero_not_pdf__");
    } catch (err) {
      traceStage("probe_err=" + String((err && err.message) || err));
      if (pdfUrl !== href) {
        location.href = pdfUrl;
        return;
      }
      signalSentinel("not_pdf", "__agentero_not_pdf__");
    } finally {
      if (fetchTimer) clearTimeout(fetchTimer);
    }
  })();
  return "started_probe:" + pdfUrl;
})();
"#;
    let script_template = if probe { probe_script } else { download_script };

    // Saved CARSI cookies to restore into the WebView profile before the first
    // request (#1374): SAML session cookies live in the profile, which can drop
    // them after a restart even though the saved host→cookie map is still live.
    // Whenever an existing non-incognito window is already open, seed only the
    // missing entries on it BEFORE opening the hidden window so live HttpOnly /
    // Secure / cf_clearance cookies are never clobbered and the hidden window
    // navigates straight to `nav_url` with zero `about:blank` race.
    let seeds = saved_carsi_seeds(&app, normalized_url.as_str());
    let mut deferred_seeds = Vec::new();
    if !seeds.is_empty() {
        let existing_win = app
            .get_webview_window("settings")
            .or_else(|| app.get_webview_window("main"));
        if let Some(win) = existing_win {
            restore_missing_cookies(&win, seeds, &target_host, &nav_url).await;
        } else {
            deferred_seeds = seeds;
        }
    }

    let initial_url = if deferred_seeds.is_empty() {
        nav_url.clone()
    } else {
        Url::parse("about:blank").expect("static about:blank URL")
    };
    log::info!(
        "carsi: {} {} in a shared WebView",
        if probe { "probing" } else { "fetching" },
        normalized_url
    );

    // Blank-page readiness channel used only in the fallback path where no
    // existing app window was open to pre-seed cookies.
    let (blank_tx, mut blank_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let blank_ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(initial_url))
        .title("CARSI PDF Fetch")
        .inner_size(900.0, 700.0)
        .visible(false)
        // macOS 14+ WebKit throttles/suspends JS timers and Cloudflare/WAF
        // challenges inside hidden WKWebViews unless throttling is disabled.
        .background_throttling(BackgroundThrottlingPolicy::Disabled);
    #[cfg(target_os = "macos")]
    let builder = builder.user_agent(super::commands::MACOS_SAFARI_USER_AGENT);
    let build_res = builder
        .on_document_title_changed(move |window, title| {
            if let Some(trace) = title.strip_prefix(CARSI_TRACE_PREFIX) {
                log::debug!("carsi: trace -> {trace}");
                if let Ok(mut guard) = title_last_stage.lock() {
                    *guard = trace.to_string();
                }
            } else if !probe && title == "__agentero_signal__:sandbox_pdf_retry" {
                if !title_sandbox_bounced.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    let landed = title_last_url
                        .lock()
                        .map(|guard| guard.clone())
                        .unwrap_or_default();
                    if let Ok(parsed) = Url::parse(&landed) {
                        if let Ok(mut guard) = title_explicit_pdf.lock() {
                            *guard = Some(landed);
                        }
                        let root = format!("{}/", parsed.origin().ascii_serialization());
                        if let Ok(root_url) = Url::parse(&root) {
                            let _ = window.navigate(root_url);
                            return;
                        }
                    }
                }
                finish_fetch(
                    &title_tx,
                    Err("sandboxed inline PDF could not be fetched in browser session".into()),
                );
            } else if let Some(outcome) = parse_carsi_signal(&title, probe) {
                finish_fetch(&title_tx, outcome);
            } else if let Ok(mut guard) = title_last_title.lock() {
                *guard = title;
            }
        })
        .on_download(move |_webview, event| match event {
            DownloadEvent::Requested { destination, .. } => {
                let fname = destination
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if fname.contains("__agentero_auth_required__") {
                    finish_fetch(
                        &dl_tx,
                        Err(
                            "authentication required: institutional session missing or expired"
                                .into(),
                        ),
                    );
                    return false;
                }
                if fname.contains("__agentero_not_pdf__") {
                    finish_fetch(
                        &dl_tx,
                        Err(
                            "response was HTML, not a PDF (institution may not subscribe to this resource)"
                                .into(),
                        ),
                    );
                    return false;
                }
                *destination = dl_staging.clone();
                true
            }
            DownloadEvent::Finished { path, success, .. } => {
                let file_path = path.unwrap_or_else(|| dl_staging.clone());
                let outcome = if !success {
                    Err("browser PDF download failed".into())
                } else {
                    match std::fs::read(&file_path) {
                        Ok(bytes) if bytes.len() >= 4 && &bytes[..4] == b"%PDF" => Ok(bytes),
                        Ok(_) => Err(
                            "authentication required: downloaded content was not a PDF".into(),
                        ),
                        Err(e) => Err(format!("failed reading downloaded PDF: {e}")),
                    }
                };
                let _ = std::fs::remove_file(&file_path);
                finish_fetch(&dl_tx, outcome);
                true
            }
            _ => true,
        })
        .on_page_load(move |webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if !blank_ready.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    let _ = blank_tx.send(());
                }
                let url_str = payload.url().as_str();
                if let Ok(mut guard) = page_last_url.lock() {
                    *guard = url_str.to_string();
                }
                if super::commands::is_challenge_url(url_str) {
                    log::info!("carsi: bot wall at {url_str}; waiting for the challenge to clear");
                } else {
                    log::debug!("carsi: fetch page {url_str}");
                }
                let explicit = page_explicit_pdf
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone());
                let script = carsi_script(script_template, explicit.as_deref());
                let stage_slot = Arc::clone(&page_last_stage);
                wk_cookies::eval_in_client_world(&webview, script, move |stage| {
                    if let Ok(mut guard) = stage_slot.lock() {
                        *guard = stage;
                    }
                });
            }
        })
        .build();

    if let Err(e) = build_res {
        let _ = std::fs::remove_file(&staging_path);
        return Err(e.to_string());
    }

    // Fallback seeding flow when no existing app window was available above.
    if !deferred_seeds.is_empty() {
        let _ = tokio::time::timeout(Duration::from_secs(3), blank_rx.recv()).await;
        let seed_window = match app.get_webview_window(&label) {
            Some(window) => window,
            None => {
                let _ = std::fs::remove_file(&staging_path);
                return Err("CARSI seeding window closed unexpectedly".into());
            }
        };
        restore_missing_cookies(&seed_window, deferred_seeds, &target_host, &nav_url).await;
        let nav_window = app
            .get_webview_window(&label)
            .ok_or_else(|| "CARSI seeding window closed unexpectedly".to_string())?;
        nav_window
            .navigate(nav_url.clone())
            .map_err(|e| e.to_string())?;
        // WKWebView can drop a navigate() issued while about:blank is still
        // settling; retry once if the window is still on about:blank.
        let retry_window = nav_window.clone();
        let retry_url = nav_url.clone();
        tokio::time::sleep(Duration::from_millis(600)).await;
        let still_blank = tauri::async_runtime::spawn_blocking(move || {
            retry_window
                .url()
                .ok()
                .is_some_and(|u| u.scheme() == "about")
        })
        .await
        .unwrap_or(false);
        if still_blank {
            log::warn!("carsi: hidden fetch window stayed blank; navigating to {retry_url} again");
            let _ = nav_window.navigate(retry_url);
        }
    }

    let result = match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("CARSI browser PDF channel closed unexpectedly".into()),
        Err(_) => {
            let final_url = last_url
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            let final_title = last_title
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            let final_stage = last_stage
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            log::warn!(
                "carsi: WebView {} timed out after {}s (last_url={:?}, last_title={:?}, last_stage={:?})",
                if probe { "probe" } else { "download" },
                timeout_secs,
                final_url,
                final_title,
                final_stage
            );
            Err("timed out waiting for publisher PDF in browser session".into())
        }
    };
    match &result {
        Ok(bytes) => log::info!(
            "carsi: WebView {} returned {} bytes ({})",
            if probe { "probe" } else { "download" },
            bytes.len(),
            normalized_url
        ),
        Err(e) => log::warn!(
            "carsi: WebView {} failed for {}: {e}",
            if probe { "probe" } else { "download" },
            normalized_url
        ),
    }

    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
    let _ = std::fs::remove_file(&staging_path);
    result
}

/// Saved CARSI cookie entries that apply to `target_url`, ready to re-seed
/// into a WebView cookie store (#1374). Reads the raw bucket cookie (the
/// store redacts only its echo surfaces, not the internal map; masked values
/// are filtered by `institution_proxy_cookie_for`) so a stale UI echo never
/// seeds `*` placeholders into the profile.
fn saved_carsi_seeds(app: &AppHandle, target_url: &str) -> Vec<(String, String, String)> {
    let store = app.state::<super::AppSettingsStore>();
    let cookie = store.institution_proxy_cookie_for(InstitutionProxyKind::Carsi, "");
    carsi_seed_entries(&cookie, target_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live_cookie(domain: &str, name: &str, value: &str, expires_unix: Option<i64>) -> LiveCookie {
        LiveCookie {
            domain: domain.to_string(),
            name: name.to_string(),
            value: value.to_string(),
            expires_unix,
            preserves_leading_dot: true,
        }
    }

    #[test]
    fn parse_carsi_signal_maps_sentinels_and_ignores_normal_titles() {
        assert_eq!(
            parse_carsi_signal("__agentero_signal__:probe_ok", true),
            Some(Ok(b"%PDF".to_vec()))
        );
        // Download mode must never resolve with synthetic 4-byte probe bytes.
        assert!(parse_carsi_signal("__agentero_signal__:probe_ok", false).is_none());
        assert!(
            parse_carsi_signal("__agentero_signal__:auth_required", true)
                .unwrap()
                .unwrap_err()
                .contains("authentication required")
        );
        assert!(parse_carsi_signal("__agentero_signal__:not_pdf", true)
            .unwrap()
            .unwrap_err()
            .contains("HTML, not a PDF"));
        assert!(
            parse_carsi_signal("__agentero_signal__:challenge_blocked", true)
                .unwrap()
                .unwrap_err()
                .contains("bot challenge")
        );
        assert!(parse_carsi_signal("Just a moment...", true).is_none());
        assert!(parse_carsi_signal("ACM Digital Library", true).is_none());
    }

    #[test]
    fn missing_carsi_seeds_skips_live_cookies_and_dot_prefixes_parent_domains() {
        let now = 1_800_000_000;
        let existing = vec![
            // Live parent-domain cookie covering www.sciencedirect.com
            live_cookie(".sciencedirect.com", "SD_REMOTEACCESS", "live-ra", None),
            // Empty placeholder must NOT suppress seeding a real saved value
            live_cookie(".sciencedirect.com", "sd_access", "\"\"", None),
            // Host-only cookie on parent domain does NOT cover subdomain on macOS
            live_cookie("sciencedirect.com", "sd_session", "host-only", None),
            // Live exact-host cookie
            live_cookie("www.sciencedirect.com", "amzn_consent", "1", None),
        ];
        let seeds = vec![
            (
                "sciencedirect.com".into(),
                "SD_REMOTEACCESS".into(),
                "old-ra".into(),
            ),
            (
                "sciencedirect.com".into(),
                "sd_access".into(),
                "real-tok".into(),
            ),
            (
                "sciencedirect.com".into(),
                "sd_session".into(),
                "sub-tok".into(),
            ),
            (
                "www.sciencedirect.com".into(),
                "amzn_consent".into(),
                "1".into(),
            ),
            (
                "www.sciencedirect.com".into(),
                "bad;name".into(),
                "val".into(),
            ),
            (
                "www.sciencedirect.com".into(),
                "bad_val".into(),
                "a;b\r\n".into(),
            ),
        ];

        let missing = missing_carsi_seeds(seeds, &existing, "www.sciencedirect.com", now);
        assert_eq!(
            missing,
            vec![
                (
                    ".sciencedirect.com".to_string(),
                    "sd_access".to_string(),
                    "real-tok".to_string()
                ),
                (
                    ".sciencedirect.com".to_string(),
                    "sd_session".to_string(),
                    "sub-tok".to_string()
                ),
            ]
        );
    }

    #[test]
    fn missing_carsi_seeds_replaces_expired_live_cookies() {
        let now = 1_800_000_000;
        let expired = live_cookie("dl.acm.org", "JSESSIONID", "stale", Some(now - 60));
        let seeds = vec![("dl.acm.org".into(), "JSESSIONID".into(), "fresh".into())];
        let missing = missing_carsi_seeds(seeds, &[expired], "dl.acm.org", now);
        assert_eq!(
            missing,
            vec![(
                "dl.acm.org".to_string(),
                "JSESSIONID".to_string(),
                "fresh".to_string()
            )]
        );
    }

    #[test]
    fn carsi_script_injects_cloudflare_and_aws_waf_detectors() {
        let rendered = carsi_script(
            "/*__CARSI_CHALLENGE_JS__*/",
            Some("https://dl.acm.org/doi/pdf/10.1145/1?download=true"),
        );
        assert!(rendered.contains("carsiChallengePage"));
        assert!(rendered.contains("AwsWafIntegration"));
        assert!(rendered.contains("awswaf"));
        assert!(rendered.contains("__cf_chl"));
        assert!(rendered.contains("crasolve=1"));
        assert!(rendered.contains("captcha-box"));
        assert!(rendered.contains("cf-mitigated"));
        assert!(rendered.contains("https://dl.acm.org/doi/pdf/10.1145/1?download=true"));
    }

    #[test]
    fn bootstrap_nav_url_uses_origin_root_for_direct_same_origin_pdfs() {
        let (nav, explicit) =
            bootstrap_nav_url("https://dl.acm.org/doi/pdf/10.1145/2786805.2786814?download=true");
        assert_eq!(nav, "https://dl.acm.org/");
        assert_eq!(
            explicit.as_deref(),
            Some("https://dl.acm.org/doi/pdf/10.1145/2786805.2786814?download=true")
        );

        let (nav, explicit) = bootstrap_nav_url(
            "https://link.springer.com/content/pdf/10.1007/s10515-023-00407-8.pdf",
        );
        assert_eq!(nav, "https://link.springer.com/");
        assert!(explicit.is_some());

        // IEEE stamp.jsp (HTML) and ScienceDirect pdfft (cross-origin CDN redirect)
        // stay on direct navigation.
        let (nav, explicit) =
            bootstrap_nav_url("https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=7194613");
        assert_eq!(
            nav,
            "https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=7194613"
        );
        assert!(explicit.is_none());

        let (nav, explicit) = bootstrap_nav_url(
            "https://www.sciencedirect.com/science/article/pii/S0164121223003199/pdfft?isDTMRedir=true&download=true",
        );
        assert_eq!(
            nav,
            "https://www.sciencedirect.com/science/article/pii/S0164121223003199/pdfft?isDTMRedir=true&download=true"
        );
        assert!(explicit.is_none());
    }
}
