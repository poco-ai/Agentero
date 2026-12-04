//! Offscreen WebView fetcher for publisher PDFs behind CARSI.
//!
//! Publisher CDNs (Cloudflare in front of `dl.acm.org`, IEEE's `stamp.jsp`
//! session checks, Atypon) bind CARSI SAML sessions to the Chromium TLS stack
//! and to `HttpOnly` cookies held inside the login WebView, rejecting plain
//! `reqwest` requests with HTTP 403 / 502. This module opens a hidden window
//! that shares the app's persistent cookie jar, lets the page's own JavaScript
//! fetch the PDF with `credentials: "include"`, and routes the resulting
//! download back to the caller.

use tauri::webview::{DownloadEvent, PageLoadEvent};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// How long a publisher PDF may take inside the WebView. A first visit can
/// answer with a Cloudflare / AWS WAF JavaScript challenge, and WKWebView
/// needs 10–20s to clear it before the real document loads (measured against
/// `dl.acm.org` on macOS), so the budget covers the wall plus the fetch.
const PUBLISHER_FETCH_TIMEOUT: u64 = 50;
const PUBLISHER_PROBE_TIMEOUT: u64 = 40;

/// Challenge-page sniffing shared by both injected scripts. A bot wall is a
/// document that will be replaced once its JavaScript challenge passes, not
/// the publisher's answer: signalling a failure there is what made the ACM
/// probe fail on macOS, where WKWebView takes much longer to clear the wall.
const CARSI_CHALLENGE_JS: &str = r#"
  function carsiChallengePage() {
    const href = String(location.href || "").toLowerCase();
    const title = String(document.title || "").toLowerCase();
    const text = String((document.body && document.body.innerText) || "")
      .slice(0, 6000)
      .toLowerCase();
    return carsiChallengeMarkup(href, title, text);
  }
  function carsiChallengeMarkup(href, title, text) {
    return (
      href.includes("__cf_chl") ||
      href.includes("/cdn-cgi/challenge-platform") ||
      title.includes("just a moment") ||
      title.includes("请稍候") ||
      title.includes("attention required") ||
      title.includes("verify you are human") ||
      title.includes("human verification") ||
      title.includes("security verification") ||
      title.includes("security check") ||
      text.includes("cf-browser-verification") ||
      text.includes("challenge-platform") ||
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
"#;

const CARSI_CHALLENGE_MARKER: &str = "/*__CARSI_CHALLENGE_JS__*/";

fn carsi_script(script: &str) -> String {
    script.replace(CARSI_CHALLENGE_MARKER, CARSI_CHALLENGE_JS)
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

    let nav_url = Url::parse(&normalized_url).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let label = format!("carsi-fetch-{id}");
    let staging_path = std::env::temp_dir().join(format!("agentero-carsi-{id}.pdf"));

    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));

    let dl_tx = Arc::clone(&tx_slot);
    let dl_staging = staging_path.clone();

    let download_script = r#"
(function () {
/*__CARSI_CHALLENGE_JS__*/
  if (window.__agenteroCarsiHandled) return;
  window.__agenteroCarsiHandled = true;
  function signalSentinel(name) {
    try {
      const b = new Blob(["0"], { type: "application/octet-stream" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = name;
      (document.body || document.documentElement).appendChild(a);
      a.click();
    } catch (_) {}
  }
  const href = String(location.href || "");
  const lower = href.toLowerCase();
  // A bot wall replaces itself once its challenge passes; let the next
  // PageLoadEvent run this script on the real page instead of failing here.
  if (carsiChallengePage()) return;
  if (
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
  ) {
    signalSentinel("__agentero_auth_required__");
    return;
  }
  function pickPdfUrl() {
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
  (async function () {
    try {
      await new Promise((r) => setTimeout(r, 350));
      const pdfUrl = pickPdfUrl();
      const resp = await fetch(pdfUrl, { credentials: "include" });
      if (resp.status === 401 || resp.status === 403) {
        signalSentinel("__agentero_auth_required__");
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
      // HTML body: a paywall / unsubscribed page is not an expired session.
      // Real SSO redirects are caught by the URL check above; 401/403 by the
      // status check. Leave session validity to the saved-cookie marker.
      signalSentinel("__agentero_not_pdf__");
    } catch (_) {
      signalSentinel("__agentero_not_pdf__");
    }
  })();
})();
"#;

    let probe_script = r#"
(function () {
/*__CARSI_CHALLENGE_JS__*/
  if (window.__agenteroCarsiHandled) return;
  window.__agenteroCarsiHandled = true;
  function signalSentinel(name) {
    try {
      const b = new Blob(["0"], { type: "application/octet-stream" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = name;
      (document.body || document.documentElement).appendChild(a);
      a.click();
    } catch (_) {}
  }
  function signalPdf() {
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
  // A bot wall replaces itself once its challenge passes; let the next
  // PageLoadEvent run this script on the real page instead of failing here.
  if (carsiChallengePage()) return;
  if (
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
  ) {
    signalSentinel("__agentero_auth_required__");
    return;
  }
  function pickPdfUrl() {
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
  async function firstChunk(resp) {
    if (resp.body && resp.body.getReader) {
      const reader = resp.body.getReader();
      try {
        const { value } = await reader.read();
        return value || new Uint8Array(0);
      } finally {
        try { await reader.cancel(); } catch (_) {}
      }
    }
    const buf = await resp.arrayBuffer();
    return new Uint8Array(buf.slice(0, 4096));
  }
  (async function () {
    try {
      await new Promise((r) => setTimeout(r, 350));
      const pdfUrl = pickPdfUrl();
      const resp = await fetch(pdfUrl, {
        credentials: "include",
        headers: { Range: "bytes=0-4095" },
      });
      if (resp.status === 401 || resp.status === 403) {
        signalSentinel("__agentero_auth_required__");
        return;
      }
      if (!resp.ok) {
        signalSentinel("__agentero_not_pdf__");
        return;
      }
      const chunk = await firstChunk(resp);
      if (chunk.length >= 4 && chunk[0] === 0x25 && chunk[1] === 0x50 && chunk[2] === 0x44 && chunk[3] === 0x46) {
        signalPdf();
        return;
      }
      // HTML body: paywall / unsubscribed is not an expired session (see the
      // download script). SSO redirects and 401/403 are handled above.
      signalSentinel("__agentero_not_pdf__");
    } catch (_) {
      signalSentinel("__agentero_not_pdf__");
    }
  })();
})();
"#;
    let eval_script = carsi_script(if probe { probe_script } else { download_script });
    log::info!(
        "carsi: {} {} in a shared WebView",
        if probe { "probing" } else { "fetching" },
        nav_url
    );

    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(nav_url))
        .title("CARSI PDF Fetch")
        .inner_size(900.0, 700.0)
        .visible(false);
    let build_res = builder
        .on_download(move |_webview, event| match event {
            DownloadEvent::Requested { destination, .. } => {
                let fname = destination
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if fname.contains("__agentero_auth_required__") {
                    if let Ok(mut guard) = dl_tx.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(Err(
                                "authentication required: institutional session missing or expired"
                                    .into(),
                            ));
                        }
                    }
                    return false;
                }
                if fname.contains("__agentero_not_pdf__") {
                    if let Ok(mut guard) = dl_tx.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(Err(
                                "response was HTML, not a PDF (institution may not subscribe to this resource)"
                                    .into(),
                            ));
                        }
                    }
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
                if let Ok(mut guard) = dl_tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(outcome);
                    }
                }
                true
            }
            _ => true,
        })
        .on_page_load(move |webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if payload.url().as_str().contains("__cf_chl") {
                    log::info!(
                        "carsi: bot wall at {}; waiting for the challenge to clear",
                        payload.url()
                    );
                } else {
                    log::debug!("carsi: fetch page {}", payload.url());
                }
                let _ = webview.eval(eval_script.clone());
            }
        })
        .build();

    if let Err(e) = build_res {
        let _ = std::fs::remove_file(&staging_path);
        return Err(e.to_string());
    }

    let result = match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("CARSI browser PDF channel closed unexpectedly".into()),
        Err(_) => Err("timed out waiting for publisher PDF in browser session".into()),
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
