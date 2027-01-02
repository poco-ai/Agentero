//! Cookie-aware HTTP helpers for gateway requests.
//!
//! Subdomain gateways redirect the first hop through the gateway host to mint
//! a per-subdomain token. reqwest does not replay a manually attached
//! `Cookie` header across redirects, so those requests seed a cookie jar for
//! every relevant origin instead.

use crate::http;
use std::sync::Mutex;
use std::time::Duration;

/// Optional desktop WebView-backed publisher PDF fetcher installed by
/// `src-tauri`.
///
/// Publisher CDNs such as `dl.acm.org` (Cloudflare) and `ieeexplore.ieee.org`
/// bind CARSI SAML sessions to the Chromium TLS stack and `HttpOnly` cookies
/// inside the login WebView, rejecting bare `reqwest` requests with HTTP 403 /
/// 502. When installed, CARSI probes and downloads run inside an offscreen
/// WebView sharing that exact profile.
pub type BrowserPdfFetchFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<u8>, String>> + Send>>;
pub type BrowserPdfFetcher = std::sync::Arc<dyn Fn(String) -> BrowserPdfFetchFuture + Send + Sync>;

static BROWSER_PDF_FETCHER: Mutex<Option<BrowserPdfFetcher>> = Mutex::new(None);

/// Register the desktop host's WebView-backed publisher PDF fetcher.
pub fn install_browser_pdf_fetcher(fetcher: BrowserPdfFetcher) {
    if let Ok(mut guard) = BROWSER_PDF_FETCHER.lock() {
        *guard = Some(fetcher);
    }
}

pub(crate) async fn browser_pdf_fetch(url: &str) -> Option<Result<Vec<u8>, String>> {
    let fetcher = BROWSER_PDF_FETCHER.lock().ok().and_then(|g| g.clone())?;
    Some((fetcher)(url.to_string()).await)
}

/// True when the desktop host has registered an offscreen WebView fetcher
/// (false in the headless CLI process).
pub(crate) fn has_browser_pdf_fetcher() -> bool {
    BROWSER_PDF_FETCHER.lock().ok().is_some_and(|g| g.is_some())
}

/// Head-only probe: resolves once the publisher answers with a `%PDF` body.
///
/// Verification does not need the whole file, so the host reads only the first
/// chunk (a ranged GET, cancelled immediately) instead of downloading the PDF.
pub type BrowserPdfProbeFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<usize, String>> + Send>>;
pub type BrowserPdfProbe = std::sync::Arc<dyn Fn(String) -> BrowserPdfProbeFuture + Send + Sync>;

static BROWSER_PDF_PROBE: Mutex<Option<BrowserPdfProbe>> = Mutex::new(None);

/// Register the desktop host's head-only publisher probe.
pub fn install_browser_pdf_probe(probe: BrowserPdfProbe) {
    if let Ok(mut guard) = BROWSER_PDF_PROBE.lock() {
        *guard = Some(probe);
    }
}

pub(crate) async fn browser_pdf_probe(url: &str) -> Option<Result<usize, String>> {
    let probe = BROWSER_PDF_PROBE.lock().ok().and_then(|g| g.clone())?;
    Some((probe)(url.to_string()).await)
}

/// Fetch `url` and return `(body, final_url)`.
pub(crate) async fn fetch_bytes_checked_with_url(
    url: &str,
    cookie: &str,
) -> Result<(Vec<u8>, String), String> {
    fetch_bytes_checked_with_url_seeded_referer(url, cookie, &[], None).await
}

/// [`fetch_bytes_checked_with_url`] with optional cookie seeding and `Referer`.
///
/// `seed_urls` puts the saved cookie into the client's jar for every origin.
/// Passing `referer` satisfies publishers (IEEE `ielx`, Nature, Wiley, Springer)
/// that reject second-hop PDF downloads without the landing page's `Referer`.
pub(crate) async fn fetch_bytes_checked_with_url_seeded_referer(
    url: &str,
    cookie: &str,
    seed_urls: &[&str],
    referer: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    fetch_with_redirects(
        url,
        cookie,
        seed_urls,
        referer,
        reqwest::redirect::Policy::limited(10),
    )
    .await
}

/// Keep a campus probe and its cookie on the configured gateway origin.
pub(super) async fn fetch_bytes_same_origin(
    url: &reqwest::Url,
    cookie: &str,
) -> Result<(Vec<u8>, String), String> {
    let origin = url.origin();
    let limit = reqwest::redirect::Policy::limited(10);
    let redirects = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.url().origin() == origin {
            limit.redirect(attempt)
        } else {
            attempt.stop()
        }
    });
    fetch_with_redirects(url.as_str(), cookie, &[], None, redirects).await
}

/// Raw HTTP response for gateway probes, keeping non-2xx statuses and the
/// landed URL so callers can distinguish a gateway login redirect / 401 from
/// an upstream publisher 403 bot wall or HTML challenge.
#[derive(Debug, Clone)]
pub(super) struct ProbeHttpResponse {
    pub(super) status: u16,
    pub(super) final_url: String,
    pub(super) bytes: Vec<u8>,
}

/// Fetch `url` for a gateway probe, returning non-2xx responses instead of
/// collapsing them into opaque status strings.
pub(super) async fn fetch_probe_response_seeded(
    url: &str,
    cookie: &str,
    seed_urls: &[&str],
) -> Result<ProbeHttpResponse, String> {
    fetch_raw_with_redirects(
        url,
        cookie,
        seed_urls,
        None,
        reqwest::redirect::Policy::limited(10),
        Duration::from_secs(20),
    )
    .await
}

async fn fetch_with_redirects(
    url: &str,
    cookie: &str,
    seed_urls: &[&str],
    referer: Option<&str>,
    redirects: reqwest::redirect::Policy,
) -> Result<(Vec<u8>, String), String> {
    let res = fetch_raw_with_redirects(
        url,
        cookie,
        seed_urls,
        referer,
        redirects,
        Duration::from_secs(60),
    )
    .await?;
    if !(200..300).contains(&res.status) {
        return Err(format!("HTTP {}", res.status));
    }
    Ok((res.bytes, res.final_url))
}

async fn fetch_raw_with_redirects(
    url: &str,
    cookie: &str,
    seed_urls: &[&str],
    referer: Option<&str>,
    redirects: reqwest::redirect::Policy,
    timeout: Duration,
) -> Result<ProbeHttpResponse, String> {
    let cookie = cookie.trim();
    // Cookie store on: publisher bot checks (e.g. nature.com) accept the
    // request once the landing page's cookies ride along, which also makes
    // direct on-campus downloads work with zero configuration.
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(http::BROWSER_USER_AGENT)
        .redirect(redirects);
    let jar = if seed_urls.is_empty() {
        builder = builder.cookie_store(true);
        None
    } else {
        let jar = std::sync::Arc::new(reqwest::cookie::Jar::default());
        if !cookie.is_empty() {
            // A pasted `Cookie` request header is `name=value; …`; the jar
            // wants one Set-Cookie-shaped string at a time.
            for seed in seed_urls {
                let Ok(mut seed_url) = reqwest::Url::parse(seed) else {
                    continue;
                };
                // Seed the whole origin: a cookie minted for a path only would
                // not ride along when the gateway redirects to another path.
                seed_url.set_path("/");
                seed_url.set_query(None);
                seed_url.set_fragment(None);
                for pair in cookie.split(';') {
                    let pair = pair.trim();
                    if !pair.is_empty() {
                        jar.add_cookie_str(pair, &seed_url);
                    }
                }
            }
        }
        builder = builder.cookie_provider(jar.clone());
        Some(jar)
    };
    let client = builder.build().map_err(|e| e.to_string())?;
    let mut req = client.get(url).header(
        reqwest::header::ACCEPT,
        "application/pdf,text/html,application/xhtml+xml,*/*;q=0.8",
    );
    if let Some(ref_url) = referer.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(value) = reqwest::header::HeaderValue::from_str(ref_url) {
            req = req.header(reqwest::header::REFERER, value);
        }
    }
    if jar.is_none() && !cookie.is_empty() {
        let value = reqwest::header::HeaderValue::from_str(cookie)
            .map_err(|e| format!("cookie contains characters invalid in a header ({e})"))?;
        req = req.header("Cookie", value);
    }
    let res = req.send().await.map_err(|e| {
        let mut msg = e.to_string();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            msg.push_str(": ");
            msg.push_str(&s.to_string());
            src = s.source();
        }
        msg
    })?;
    let status = res.status().as_u16();
    let final_url = res.url().to_string();
    let bytes = res.bytes().await.map_err(|e| e.to_string())?.to_vec();
    Ok(ProbeHttpResponse {
        status,
        final_url,
        bytes,
    })
}
