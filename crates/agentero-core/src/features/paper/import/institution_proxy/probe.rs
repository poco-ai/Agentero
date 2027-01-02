//! PDF probe and gateway PDF fetch: the first hop often lands on the proxied
//! publisher page rather than the PDF itself, so an HTML response is mined for
//! direct PDF links and retried (bounded).

use super::carsi::{
    cookie_for_url, has_institutional_auth_cookie, publisher_direct_pdf_targets,
    publisher_origins_for_doi, publisher_probe_target,
};
use super::detect::resolve_institution_proxy_kind;
use super::kind::{institution_proxy, InstitutionProxyConf, InstitutionProxyKind};
use super::registry::{campus_probe, CampusProbe};
use super::rewrite::{ezproxy_rewrite, is_subdomain_mapped, subdomain_rewrite, wengine_rewrite};
use super::session::{
    browser_pdf_fetch, browser_pdf_probe, fetch_bytes_checked_with_url,
    fetch_bytes_checked_with_url_seeded_referer, fetch_bytes_same_origin,
    fetch_probe_response_seeded, has_browser_pdf_fetcher, ProbeHttpResponse,
};
use std::collections::HashSet;

/// Structured diagnosis when institutional/publisher PDF download did not succeed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyFailureKind {
    /// Gateway or SSO redirected to a login page or served a sign-in form.
    LoginExpired,
    /// CARSI publisher blocked bare HTTP (Cloudflare / TLS check) in a headless
    /// process without an offscreen Chromium WebView.
    CarsiBrowserRequired,
    /// Reached the publisher via the gateway, but no accessible PDF was served
    /// (institution likely does not subscribe to this journal/article).
    PaywalledOrUnsubscribed,
    /// Auto-detection could not classify the configured gateway prefix.
    GatewayDetectionFailed,
    /// No institution proxy was configured and direct campus access did not
    /// return a PDF.
    NotConfigured,
}

/// Result of the paywalled-PDF fallback. The caller owns file persistence.
#[derive(Debug, Default)]
pub struct ProxyPdfOutcome {
    pub bytes: Option<Vec<u8>>,
    /// Rewritten URL that produced the bytes.
    pub source: Option<String>,
    pub messages: Vec<String>,
    pub failure_kind: Option<ProxyFailureKind>,
}

/// Try to fetch a paywalled PDF through the configured gateway (or a direct
/// connection when none is configured). Uses the user's own institution
/// subscription and session cookie.
pub async fn fetch_pdf(doi: Option<&str>, pdf_url: Option<&str>) -> ProxyPdfOutcome {
    let pdf_urls: Vec<String> = pdf_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .into_iter()
        .collect();
    fetch_pdf_with_hints(doi, &pdf_urls, &[]).await
}

/// Richer institutional PDF fetch accepting multiple known PDF candidates and
/// publisher landing URLs (e.g. discovered from OpenAlex / Crossref / catalog
/// metadata).
///
/// Trying direct publisher PDFs and publisher landing pages ahead of `doi.org`
/// avoids cross-domain redirect issues on WebVPN / EZProxy / CARSI gateways,
/// and 3-hop HTML mining handles multi-step publisher readers such as IEEE
/// Xplore (`document -> stamp.jsp -> PDF iframe`) and ScienceDirect (`pii -> pdfft`).
pub async fn fetch_pdf_with_hints(
    doi: Option<&str>,
    pdf_urls: &[String],
    landing_urls: &[String],
) -> ProxyPdfOutcome {
    let mut out = ProxyPdfOutcome::default();
    let mut conf = institution_proxy().unwrap_or_else(InstitutionProxyConf::direct);
    let doi = doi.map(str::trim).filter(|s| !s.is_empty());

    let mut initial_targets: Vec<String> = Vec::new();
    let mut push_target = |url: String| {
        let trimmed = url.trim();
        if !trimmed.is_empty() && !initial_targets.iter().any(|u| u == trimmed) {
            initial_targets.push(trimmed.to_string());
        }
    };

    // 1. Direct publisher PDF targets derived from the DOI hit the publisher
    //    host on the first hop without crossing `doi.org` (crucial for CARSI
    //    cookie jars AND avoids `doi.org` redirect issues on Wengine/EZProxy).
    if let Some(d) = doi {
        for url in publisher_direct_pdf_targets(d) {
            push_target(url);
        }
    }
    // 2. Known PDF candidate URLs (skipped in Direct mode because the open
    //    download cascade already tried them directly).
    if conf.kind != InstitutionProxyKind::Direct {
        for url in pdf_urls {
            push_target(url.clone());
        }
    }
    // 3. Known publisher landing URLs (from OpenAlex / metadata) let gateways
    //    land straight on the publisher article page without a `doi.org` hop.
    for url in landing_urls {
        push_target(url.clone());
    }
    // 4. `doi.org` resolution fallback.
    if let Some(d) = doi {
        push_target(format!("https://doi.org/{d}"));
    }

    if initial_targets.is_empty() {
        if conf.kind == InstitutionProxyKind::Direct {
            out.failure_kind = Some(ProxyFailureKind::NotConfigured);
        }
        return out;
    }

    if conf.kind == InstitutionProxyKind::Auto {
        let Some(kind) =
            resolve_institution_proxy_kind(conf.kind, &conf.prefix, &conf.cookie).await
        else {
            out.failure_kind = Some(ProxyFailureKind::GatewayDetectionFailed);
            out.messages
                .push("institution proxy: could not detect the gateway type".into());
            return out;
        };
        conf.kind = kind;
        // `set_institution_proxy` only appends the EZProxy query form for an
        // explicit kind; a detected one needs the same normalization.
        if kind == InstitutionProxyKind::EzProxy && !conf.prefix.contains('?') {
            conf.prefix.push_str("/login?url=");
        }
    }
    let proxy_origin = conf
        .prefix
        .split("/login?url=")
        .next()
        .unwrap_or(&conf.prefix)
        .to_string();
    let gateway_origin = reqwest::Url::parse(&proxy_origin)
        .ok()
        .map(|url| url.origin());

    let mut targets: Vec<(String, Option<String>)> =
        initial_targets.into_iter().map(|u| (u, None)).collect();
    let mut visited: HashSet<String> = HashSet::new();
    let mut saw_login_wall = false;
    let mut saw_bot_wall_403 = false;
    let mut saw_publisher_html = false;

    for _hop in 0..3 {
        let mut next_targets: Vec<(String, Option<String>)> = Vec::new();
        for (target, referer) in &targets {
            let (rewritten, req_cookie) = match conf.kind {
                InstitutionProxyKind::Direct => (target.clone(), conf.cookie.clone()),
                InstitutionProxyKind::Carsi => {
                    let cookie = match target.strip_prefix("https://doi.org/") {
                        // The doi.org hop redirects cross-origin to the
                        // publisher; attach that publisher's saved cookie.
                        Some(doi) => publisher_origins_for_doi(doi)
                            .first()
                            .map(|origin| cookie_for_url(&conf.cookie, origin))
                            .unwrap_or_default(),
                        None => cookie_for_url(&conf.cookie, target),
                    };
                    (target.clone(), cookie)
                }
                InstitutionProxyKind::Auto => unreachable!("Auto is resolved above"),
                InstitutionProxyKind::EzProxy => {
                    if gateway_origin.is_some()
                        && reqwest::Url::parse(target)
                            .is_ok_and(|url| Some(url.origin()) == gateway_origin)
                        || (!proxy_origin.is_empty() && is_subdomain_mapped(target, &proxy_origin))
                    {
                        (target.clone(), conf.cookie.clone())
                    } else {
                        (ezproxy_rewrite(&conf.prefix, target), conf.cookie.clone())
                    }
                }
                InstitutionProxyKind::Wengine => {
                    if reqwest::Url::parse(target)
                        .is_ok_and(|url| Some(url.origin()) == gateway_origin)
                    {
                        // Already a gateway-shaped URL (mined from a landed
                        // page); rewriting it again would re-encode the host.
                        (target.clone(), conf.cookie.clone())
                    } else {
                        match wengine_rewrite(&proxy_origin, target) {
                            Some(url) => (url, conf.cookie.clone()),
                            None => continue,
                        }
                    }
                }
                InstitutionProxyKind::Subdomain => {
                    if is_subdomain_mapped(target, &proxy_origin) {
                        (target.clone(), conf.cookie.clone())
                    } else {
                        match subdomain_rewrite(&proxy_origin, target) {
                            Some(url) => (url, conf.cookie.clone()),
                            None => continue,
                        }
                    }
                }
            };
            if !visited.insert(rewritten.clone()) {
                continue;
            }
            // A doi.org redirect drops a manually attached Cookie header, so
            // CARSI seeds the publisher origins' cookies into the client jar.
            let carsi_seeds: Vec<&str> = if conf.kind == InstitutionProxyKind::Carsi {
                target
                    .strip_prefix("https://doi.org/")
                    .map(publisher_origins_for_doi)
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let fetch = if conf.kind == InstitutionProxyKind::Subdomain {
                fetch_bytes_checked_with_url_seeded_referer(
                    &rewritten,
                    &req_cookie,
                    &[proxy_origin.as_str(), rewritten.as_str()],
                    referer.as_deref(),
                )
                .await
            } else if !carsi_seeds.is_empty() {
                fetch_bytes_checked_with_url_seeded_referer(
                    &rewritten,
                    &req_cookie,
                    &carsi_seeds,
                    referer.as_deref(),
                )
                .await
            } else {
                fetch_bytes_checked_with_url_seeded_referer(
                    &rewritten,
                    &req_cookie,
                    &[],
                    referer.as_deref(),
                )
                .await
            };
            match fetch {
                Ok((bytes, final_url)) => {
                    if bytes.len() >= 4 && &bytes[..4] == b"%PDF" {
                        out.bytes = Some(bytes);
                        out.source = Some(rewritten);
                        return out;
                    }
                    if conf.kind != InstitutionProxyKind::Direct
                        && (is_login_url(&final_url) || looks_like_gateway_login_html(&bytes))
                    {
                        saw_login_wall = true;
                        out.messages.push(format!(
                            "institution proxy redirected to login ({final_url})"
                        ));
                        continue;
                    }
                    saw_publisher_html = true;
                    if let Ok(html) = String::from_utf8(bytes) {
                        let mined =
                            pdf_links_from_html(&html, &final_url, &proxy_origin, &proxy_origin);
                        for link in mined {
                            if !visited.contains(&link)
                                && !next_targets.iter().any(|(u, _)| u == &link)
                            {
                                next_targets.push((link, Some(final_url.clone())));
                            }
                        }
                    }
                }
                Err(e) => {
                    if e.contains("HTTP 401") {
                        saw_login_wall = true;
                    } else if e.contains("HTTP 403") || e.contains("HTTP 502") {
                        saw_bot_wall_403 = true;
                    }
                    out.messages.push(format!(
                        "institution proxy candidate failed ({rewritten}): {e}"
                    ));
                }
            }
        }
        if next_targets.is_empty() {
            break;
        }
        targets = next_targets;
    }
    if conf.kind == InstitutionProxyKind::Carsi {
        // The publisher may only serve the PDF to the Chromium session that
        // holds the SAML cookie; retry the same targets inside the WebView.
        let mut browser_targets: Vec<String> = Vec::new();
        if let Some(d) = doi {
            browser_targets.extend(publisher_direct_pdf_targets(d));
            browser_targets.push(format!("https://doi.org/{d}"));
        }
        for url in landing_urls {
            if !browser_targets.contains(url) {
                browser_targets.push(url.clone());
            }
        }
        for url in pdf_urls {
            if !browser_targets.contains(url) {
                browser_targets.push(url.clone());
            }
        }
        for target in browser_targets {
            if let Some(Ok(bytes)) = browser_pdf_fetch(&target).await {
                if bytes.len() >= 4 && &bytes[..4] == b"%PDF" {
                    out.bytes = Some(bytes);
                    out.source = Some(target);
                    return out;
                }
            }
        }
    }

    let failure_kind = if conf.kind == InstitutionProxyKind::Direct {
        ProxyFailureKind::NotConfigured
    } else if saw_login_wall {
        ProxyFailureKind::LoginExpired
    } else if conf.kind == InstitutionProxyKind::Carsi
        && saw_bot_wall_403
        && !has_browser_pdf_fetcher()
    {
        ProxyFailureKind::CarsiBrowserRequired
    } else {
        ProxyFailureKind::PaywalledOrUnsubscribed
    };
    out.failure_kind = Some(failure_kind);

    let summary = match failure_kind {
        ProxyFailureKind::LoginExpired => {
            "institution proxy session expired (redirected to login); re-sign in via Settings -> General -> Institution Proxy (or refresh AGENTERO_INSTITUTION_PROXY_COOKIE)"
        }
        ProxyFailureKind::CarsiBrowserRequired => {
            "CARSI publisher blocked headless HTTP (Cloudflare/TLS verification); retry download from Agentero Desktop or configure a WebVPN/EZProxy gateway"
        }
        ProxyFailureKind::PaywalledOrUnsubscribed if saw_publisher_html => {
            "reached publisher via institution proxy, but no full-text PDF was served (journal may not be subscribed or requires browser verification)"
        }
        ProxyFailureKind::PaywalledOrUnsubscribed => {
            "institution proxy did not yield a PDF (cookie expired or not subscribed?)"
        }
        ProxyFailureKind::GatewayDetectionFailed => {
            "institution proxy: could not detect the gateway type"
        }
        ProxyFailureKind::NotConfigured => {
            "direct publisher fetch did not yield a PDF"
        }
    };
    out.messages.push(summary.into());
    out
}

/// Extract candidate PDF links from a proxied or direct publisher landing page.
///
/// Priority order:
/// 1. Highwire / Google Scholar `<meta name="citation_pdf_url" …>` tags
/// 2. IEEE Xplore SPA metadata (`"pdfPath"`, `"pdfUrl"`, `"arnumber"` -> `stamp.jsp`)
///    and Elsevier/ScienceDirect PII -> `/pdfft` URLs
/// 3. `href`, `src`, and `data-pdf-url` attributes (both single and double quoted)
///    pointing to PDF files, PDF iframes, or publisher reader endpoints
///
/// Supplementary material is skipped so a supplement is never saved as the
/// paper. Relative links are resolved via `reqwest::Url::join` against
/// `final_url` (with gateway-absolute `/https/` / `/http/` wengine paths
/// anchored on `gateway_origin`).
fn pdf_links_from_html(
    html: &str,
    final_url: &str,
    proxy_origin: &str,
    gateway_origin: &str,
) -> Vec<String> {
    let mut raw: Vec<String> = citation_pdf_urls(html)
        .into_iter()
        .map(str::to_string)
        .collect();
    raw.extend(ieee_xplore_pdf_urls(html, final_url));
    raw.extend(sciencedirect_pdf_urls(html, final_url));

    for attr in [
        "href=\"",
        "href='",
        "src=\"",
        "src='",
        "data-pdf-url=\"",
        "data-pdf-url='",
    ] {
        let quote = attr.as_bytes()[attr.len() - 1] as char;
        let mut rest = html;
        while let Some(idx) = rest.find(attr) {
            let after = &rest[idx + attr.len()..];
            let Some(end) = after.find(quote) else { break };
            let link = after[..end].trim();
            rest = &after[end + 1..];
            let lower = link.to_ascii_lowercase();
            let looks_like_pdf = lower.ends_with(".pdf")
                || lower.contains(".pdf?")
                || lower.contains("pdfdirect")
                || lower.contains("getfulltxt")
                || lower.contains("/pdf/")
                || lower.contains("articlepdf")
                || lower.contains("/pdfft")
                || lower.contains("/stamp/stamp.jsp")
                || lower.contains("/ielx");
            if looks_like_pdf && !link.is_empty() && !lower.starts_with("javascript:") {
                raw.push(link.replace("&amp;", "&"));
            }
        }
    }

    let base_url = reqwest::Url::parse(final_url)
        .ok()
        .or_else(|| reqwest::Url::parse(proxy_origin).ok());

    let mut out: Vec<String> = Vec::new();
    for link in raw {
        if is_supplementary(&link) {
            continue;
        }
        let resolved = if link.starts_with("http://") || link.starts_with("https://") {
            link
        } else if (link.starts_with("/https/") || link.starts_with("/http/"))
            && !gateway_origin.is_empty()
        {
            // Gateway-absolute wengine path — resolve against the gateway
            // origin, never against the current page's directory.
            format!("{}{link}", gateway_origin.trim_end_matches('/'))
        } else if let Some(ref base) = base_url {
            // Preserve wengine `/https/<enc-host>` root prefix when a
            // publisher emits a root-relative path like `/stamp/stamp.jsp`.
            if link.starts_with('/') {
                if let Some(wengine_prefix) = wengine_host_prefix(final_url) {
                    format!("{wengine_prefix}{link}")
                } else {
                    match base.join(&link) {
                        Ok(joined) => joined.to_string(),
                        Err(_) => continue,
                    }
                }
            } else {
                match base.join(&link) {
                    Ok(joined) => joined.to_string(),
                    Err(_) => continue,
                }
            }
        } else if link.starts_with('/') && !proxy_origin.is_empty() {
            format!("{}{link}", proxy_origin.trim_end_matches('/'))
        } else {
            continue;
        };
        // Atypon hosts differ on which form serves the file: Wiley's
        // `/doi/pdf/` is an HTML reader and `/doi/pdfdirect/` the PDF, while
        // RSNA serves the PDF at `/doi/pdf/`. Try both, as-linked first.
        let direct = resolved
            .contains("/doi/pdf/")
            .then(|| resolved.replacen("/doi/pdf/", "/doi/pdfdirect/", 1));
        for candidate in std::iter::once(resolved).chain(direct) {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out.truncate(8);
    out
}

/// If `url` is a wengine-proxied URL (`https://gw[:port]/https/<enc-host>/...`),
/// return `https://gw[:port]/https/<enc-host>` so root-relative publisher paths
/// (`/stamp/stamp.jsp`, `/doi/pdf/...`) stay inside the proxied publisher host
/// (including gateways hosted on custom ports like `:8443`).
fn wengine_host_prefix(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let path = parsed.path();
    let rest = path
        .strip_prefix("/https/")
        .map(|r| ("https", r))
        .or_else(|| path.strip_prefix("/http/").map(|r| ("http", r)))?;
    let enc_host = rest.1.split('/').next().filter(|s| !s.is_empty())?;
    let origin = parsed.origin().ascii_serialization();
    (origin != "null").then(|| format!("{origin}/{}/{enc_host}", rest.0))
}

/// Mine IEEE Xplore SPA metadata (`xplGlobal.document.metadata`) and stamp URLs.
/// IEEE article pages render PDFs via JS; the HTML contains `"pdfPath"`,
/// `"pdfUrl"`, or `"arnumber"` inside inline JSON.
fn ieee_xplore_pdf_urls(html: &str, final_url: &str) -> Vec<String> {
    let lower_url = final_url.to_ascii_lowercase();
    let is_ieee = lower_url.contains("ieeexplore")
        || html.contains("xplGlobal.document.metadata")
        || html.contains("/stamp/stamp.jsp");
    if !is_ieee {
        return Vec::new();
    }
    let mut out = Vec::new();
    for key in ["\"pdfPath\":\"", "\"pdfUrl\":\""] {
        if let Some(pos) = html.find(key) {
            let after = &html[pos + key.len()..];
            if let Some(end) = after.find('"') {
                let raw = after[..end].replace("\\/", "/");
                if !raw.is_empty() && !out.contains(&raw) {
                    out.push(raw);
                }
            }
        }
    }
    if let Some(pos) = html.find("\"arnumber\":\"") {
        let after = &html[pos + "\"arnumber\":\"".len()..];
        if let Some(end) = after.find('"') {
            let arnumber = after[..end].trim();
            if !arnumber.is_empty() && arnumber.bytes().all(|b| b.is_ascii_digit()) {
                let stamp = format!("/stamp/stamp.jsp?tp=&arnumber={arnumber}");
                if !out.contains(&stamp) {
                    out.push(stamp);
                }
            }
        }
    }
    out
}

/// Mine Elsevier / ScienceDirect PII and build direct `/pdfft` download URL.
fn sciencedirect_pdf_urls(html: &str, final_url: &str) -> Vec<String> {
    let lower_url = final_url.to_ascii_lowercase();
    let is_sd = lower_url.contains("sciencedirect")
        || lower_url.contains("elsevier")
        || html.contains("sciencedirect.com/science/article/pii/");
    if !is_sd {
        return Vec::new();
    }
    let mut out = Vec::new();
    let extract_pii = |hay: &str, marker: &str| -> Option<String> {
        let pos = hay.find(marker)?;
        let tail = &hay[pos + marker.len()..];
        let pii: String = tail
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        (pii.len() >= 10 && pii.starts_with('S')).then_some(pii)
    };
    let pii = extract_pii(final_url, "/pii/")
        .or_else(|| extract_pii(html, "/science/article/pii/"))
        .or_else(|| extract_pii(html, "\"pii\":\""));
    if let Some(pii) = pii {
        out.push(format!(
            "/science/article/pii/{pii}/pdfft?isDTMRedir=true&download=true"
        ));
    }
    out
}

/// `content` of `<meta name="citation_pdf_url" …>` tags (the Highwire /
/// Google Scholar convention publishers use to declare the article PDF).
/// Handles both single- and double-quoted attributes and arbitrary case.
fn citation_pdf_urls(html: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel_idx) = lower[pos..].find("<meta") {
        let idx = pos + rel_idx;
        let tag_rest = &html[idx..];
        let end = tag_rest.find('>').unwrap_or(tag_rest.len());
        let tag = &tag_rest[..end];
        let tag_lower = &lower[idx..idx + end];
        pos = idx + end;
        if !tag_lower.contains("citation_pdf_url") {
            continue;
        }
        let content_val = ["content=\"", "content='"].iter().find_map(|marker| {
            let quote = marker.as_bytes()[marker.len() - 1] as char;
            let start = tag_lower.find(marker)?;
            let value = &tag[start + marker.len()..];
            value.split(quote).next().map(str::trim)
        });
        if let Some(url) = content_val.filter(|u| !u.is_empty()) {
            out.push(url);
        }
    }
    out
}

/// Supplementary-material links (Atypon `/doi/suppl/` and
/// `downloadSupplement`, Springer Nature ESM) are never the article body.
fn is_supplementary(link: &str) -> bool {
    let lower = link.to_ascii_lowercase();
    [
        "/suppl/",
        "suppl_file",
        "downloadsupplement",
        "/esm/",
        "moesm",
    ]
    .iter()
    .any(|part| lower.contains(part))
}

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum InstitutionProxyProbeScope {
    CampusPage,
    Pdf,
    /// A live institutional session was confirmed, but the probe PDF itself was
    /// not served (the journal may be unsubscribed, or a bot wall blocks the
    /// bare HTTP client). The session is valid; access to a specific paper is
    /// not implied.
    Session,
}

#[derive(serde::Serialize, specta::Type)]
pub struct InstitutionProxyProbe {
    pub scope: InstitutionProxyProbeScope,
    pub kind: &'static str,
    pub bytes: usize,
}

#[derive(Debug, Clone, Copy)]
struct ProbeTarget {
    url: &'static str,
    /// Open-access target: only counts as a verified PDF when the response was
    /// served through the gateway itself (never via an unproxied redirect).
    open_access: bool,
}

const GATEWAY_PROBE_TARGETS: &[ProbeTarget] = &[
    ProbeTarget {
        url: "https://arxiv.org/pdf/0704.0001.pdf",
        open_access: true,
    },
    ProbeTarget {
        url: "https://www.nature.com/articles/nature12373.pdf",
        open_access: false,
    },
    ProbeTarget {
        url: "https://dl.acm.org/doi/pdf/10.1145/2786805.2786814",
        open_access: false,
    },
];

const EZPROXY_PROBE_TARGETS: &[ProbeTarget] = &[
    ProbeTarget {
        url: "https://doi.org/10.1038/nature12373",
        open_access: false,
    },
    ProbeTarget {
        url: "https://dl.acm.org/doi/pdf/10.1145/2786805.2786814",
        open_access: false,
    },
    ProbeTarget {
        url: "https://arxiv.org/pdf/0704.0001.pdf",
        open_access: true,
    },
];

#[derive(Debug, Clone, PartialEq, Eq)]
enum GatewayRootState {
    Authenticated,
    AuthRequired,
    Inconclusive(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GatewayProbeOutcome {
    Pdf(usize),
    AuthRequired,
    SessionConfirmed,
    Inconclusive(String),
}

/// Verify the configured campus page or, by default, the gateway session and
/// a resilient set of PDF probe targets.
pub async fn probe_institution_proxy(
    kind: InstitutionProxyKind,
    prefix: &str,
    cookie: &str,
) -> Result<InstitutionProxyProbe, String> {
    let prefix = prefix.trim().trim_end_matches('/');
    if prefix.is_empty() {
        return Err("proxy prefix is empty".into());
    }
    if let Some(probe) = campus_probe(kind, prefix) {
        return probe_campus_page(prefix, cookie, &probe).await;
    }
    let kind = resolve_institution_proxy_kind(kind, prefix, cookie)
        .await
        .ok_or_else(|| {
            "could not detect the gateway type; choose ezproxy / wengine / subdomain".to_string()
        })?;
    if kind == InstitutionProxyKind::Carsi {
        return probe_carsi(prefix, cookie).await;
    }
    if kind == InstitutionProxyKind::Direct {
        return Err("direct mode has no gateway to probe".into());
    }
    let cookie = cookie.trim();
    if cookie.is_empty() {
        return Err("not logged in: no saved institution proxy cookie".into());
    }

    // Wengine and Astraeus-style subdomain gateways issue session/ticket cookies
    // even before sign-in. Checking the gateway root first fails fast on
    // unauthenticated cookies without hammering upstream publishers.
    if matches!(
        kind,
        InstitutionProxyKind::Wengine | InstitutionProxyKind::Subdomain
    ) {
        if let Ok(root_res) = fetch_probe_response_seeded(prefix, cookie, &[prefix]).await {
            if classify_gateway_root_response(prefix, &root_res) == GatewayRootState::AuthRequired {
                return Err("authentication required: gateway redirected to login".into());
            }
        }
    }

    let targets = match kind {
        InstitutionProxyKind::EzProxy => EZPROXY_PROBE_TARGETS,
        _ => GATEWAY_PROBE_TARGETS,
    };
    probe_gateway_targets(kind, prefix, cookie, targets).await
}

async fn probe_gateway_targets(
    kind: InstitutionProxyKind,
    prefix: &str,
    cookie: &str,
    targets: &[ProbeTarget],
) -> Result<InstitutionProxyProbe, String> {
    let mut session_confirmed = false;
    let mut last_error: Option<String> = None;

    for target in targets {
        let (rewritten, seeds) = rewrite_probe_target(kind, prefix, target.url)?;
        let seed_refs: Vec<&str> = seeds.iter().map(String::as_str).collect();
        match fetch_probe_response_seeded(&rewritten, cookie, &seed_refs).await {
            Ok(res) => match classify_gateway_probe_response(kind, prefix, *target, &res) {
                GatewayProbeOutcome::Pdf(bytes) => {
                    return Ok(InstitutionProxyProbe {
                        scope: InstitutionProxyProbeScope::Pdf,
                        kind: kind.as_str(),
                        bytes,
                    });
                }
                GatewayProbeOutcome::AuthRequired => {
                    return Err("authentication required: gateway redirected to login".into());
                }
                GatewayProbeOutcome::SessionConfirmed => {
                    session_confirmed = true;
                }
                GatewayProbeOutcome::Inconclusive(reason) => {
                    last_error = Some(reason);
                }
            },
            Err(err) => {
                last_error = Some(err);
            }
        }
    }

    if session_confirmed {
        return Ok(InstitutionProxyProbe {
            scope: InstitutionProxyProbeScope::Session,
            kind: kind.as_str(),
            bytes: 0,
        });
    }

    Err(last_error.unwrap_or_else(|| {
        "response was HTML, not a PDF (institution may not subscribe to this journal)".into()
    }))
}

fn rewrite_probe_target(
    kind: InstitutionProxyKind,
    prefix: &str,
    target_url: &str,
) -> Result<(String, Vec<String>), String> {
    match kind {
        InstitutionProxyKind::Direct => Err("direct mode has no gateway to probe".into()),
        InstitutionProxyKind::Carsi => unreachable!("CARSI is probed above"),
        InstitutionProxyKind::Auto => unreachable!("Auto is resolved above"),
        InstitutionProxyKind::EzProxy => {
            // The stored prefix may be a bare origin (normalize appends
            // /login?url= only for the runtime config, not for probe args);
            // without the query part the rewrite would concatenate the host
            // and the encoded target into an unparseable URL.
            let mut ez = prefix.to_string();
            if !ez.contains('?') {
                ez.push_str("/login?url=");
            }
            let rewritten = ezproxy_rewrite(&ez, target_url);
            let gateway_origin = prefix.split("/login").next().unwrap_or(prefix).to_string();
            Ok((rewritten, vec![gateway_origin]))
        }
        InstitutionProxyKind::Wengine => {
            let rewritten = wengine_rewrite(prefix, target_url)
                .ok_or_else(|| "wengine rewrite failed".to_string())?;
            Ok((rewritten, vec![prefix.to_string()]))
        }
        InstitutionProxyKind::Subdomain => {
            let mapped = subdomain_rewrite(prefix, target_url)
                .ok_or_else(|| "subdomain rewrite failed".to_string())?;
            // The gateway session cookie must also be present when the mapped
            // host redirects through `/vpn_key/update`.
            Ok((mapped.clone(), vec![prefix.to_string(), mapped]))
        }
    }
}

fn classify_gateway_root_response(prefix: &str, res: &ProbeHttpResponse) -> GatewayRootState {
    if res.status == 401 || is_login_url(&res.final_url) {
        return GatewayRootState::AuthRequired;
    }
    let (Ok(gateway), Ok(final_url)) = (
        reqwest::Url::parse(prefix),
        reqwest::Url::parse(&res.final_url),
    ) else {
        return GatewayRootState::Inconclusive("invalid gateway URL".into());
    };
    if final_url.origin() != gateway.origin() {
        return GatewayRootState::AuthRequired;
    }
    if looks_like_gateway_login_html(&res.bytes) {
        return GatewayRootState::AuthRequired;
    }
    if (200..300).contains(&res.status) {
        GatewayRootState::Authenticated
    } else {
        GatewayRootState::Inconclusive(format!("HTTP {}", res.status))
    }
}

fn classify_gateway_probe_response(
    kind: InstitutionProxyKind,
    prefix: &str,
    target: ProbeTarget,
    res: &ProbeHttpResponse,
) -> GatewayProbeOutcome {
    if res.status == 401 {
        return GatewayProbeOutcome::AuthRequired;
    }
    let gateway_origin_str = prefix.split("/login").next().unwrap_or(prefix);
    let Ok(gateway_url) = reqwest::Url::parse(gateway_origin_str) else {
        return GatewayProbeOutcome::Inconclusive("invalid gateway prefix".into());
    };
    let Ok(final_url) = reqwest::Url::parse(&res.final_url) else {
        return GatewayProbeOutcome::Inconclusive("invalid probe response URL".into());
    };

    let is_pdf =
        (200..300).contains(&res.status) && res.bytes.len() >= 4 && &res.bytes[..4] == b"%PDF";

    let on_gateway_proxy = match kind {
        InstitutionProxyKind::Wengine => {
            final_url.origin() == gateway_url.origin()
                && (final_url.path().starts_with("/https/")
                    || final_url.path().starts_with("/http/"))
        }
        InstitutionProxyKind::Subdomain => {
            is_subdomain_mapped(&res.final_url, gateway_origin_str)
                && final_url.host_str() != gateway_url.host_str()
        }
        InstitutionProxyKind::EzProxy => {
            let proxied_subdomain = is_subdomain_mapped(&res.final_url, gateway_origin_str)
                && final_url.host_str() != gateway_url.host_str();
            let proxied_port = final_url.host_str() == gateway_url.host_str()
                && final_url.port_or_known_default() != gateway_url.port_or_known_default()
                && !is_login_url(&res.final_url);
            proxied_subdomain || proxied_port
        }
        InstitutionProxyKind::Direct | InstitutionProxyKind::Carsi | InstitutionProxyKind::Auto => {
            false
        }
    };

    if is_pdf {
        if !target.open_access || on_gateway_proxy {
            return GatewayProbeOutcome::Pdf(res.bytes.len());
        }
        return GatewayProbeOutcome::Inconclusive(
            "gateway redirected open-access probe off-proxy".into(),
        );
    }

    if on_gateway_proxy {
        if looks_like_gateway_login_html(&res.bytes) {
            return GatewayProbeOutcome::AuthRequired;
        }
        // Gateway accepted the session cookie and forwarded the request to the
        // proxied publisher; bot walls (403/503) or unsubscribed HTML pages do
        // not invalidate the gateway session itself.
        if (200..500).contains(&res.status) || res.status == 503 {
            return GatewayProbeOutcome::SessionConfirmed;
        }
        return GatewayProbeOutcome::Inconclusive(format!("HTTP {}", res.status));
    }

    if is_login_url(&res.final_url) || looks_like_gateway_login_html(&res.bytes) {
        return GatewayProbeOutcome::AuthRequired;
    }

    if matches!(
        kind,
        InstitutionProxyKind::Wengine | InstitutionProxyKind::Subdomain
    ) && final_url.origin() != gateway_url.origin()
    {
        let target_host = reqwest::Url::parse(target.url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase));
        let landed_host = final_url.host_str().map(str::to_ascii_lowercase);
        if target_host != landed_host {
            return GatewayProbeOutcome::AuthRequired;
        }
    }

    GatewayProbeOutcome::Inconclusive(format!(
        "response was HTML (HTTP {}), not a PDF",
        res.status
    ))
}

async fn probe_campus_page(
    prefix: &str,
    cookie: &str,
    probe: &CampusProbe,
) -> Result<InstitutionProxyProbe, String> {
    if cookie.trim().is_empty() {
        return Err("not logged in: no saved institution proxy cookie".into());
    }
    let url: reqwest::Url = wengine_rewrite(prefix, &probe.url)
        .and_then(|rewritten| rewritten.parse().ok())
        .ok_or_else(|| "could not rewrite the campus probe URL".to_string())?;
    let (bytes, final_url) = fetch_bytes_same_origin(&url, cookie).await?;
    if is_login_url(&final_url) {
        return Err("authentication required: gateway redirected to login".into());
    }
    if !matches_campus_page(&url, &final_url, &bytes, &probe.body_marker) {
        return Err("gateway did not return the expected campus page".into());
    }
    Ok(InstitutionProxyProbe {
        scope: InstitutionProxyProbeScope::CampusPage,
        kind: InstitutionProxyKind::Wengine.as_str(),
        bytes: bytes.len(),
    })
}

/// Verify a CARSI publisher session. Prefer the login WebView's own profile
/// (SAML sessions are bound to the Chromium TLS stack and pass the publisher
/// bot walls that reject bare `reqwest`); fall back to the saved per-host
/// cookie for headless runs. A live institutional session is reported as
/// `Session` even when the fixed probe paper is unsubscribed or bot-walled —
/// only a corroborating login redirect (or a missing session) means expired.
async fn probe_carsi(prefix: &str, cookie: &str) -> Result<InstitutionProxyProbe, String> {
    let target = publisher_probe_target(prefix);
    let host_cookie = cookie_for_url(cookie, target);
    let has_session = has_institutional_auth_cookie(&host_cookie);

    let browser = browser_pdf_probe(target).await;
    // HTTP fallback with the saved per-host cookie — only when the WebView
    // did not already confirm a PDF: a PDF here confirms access, a login
    // redirect means the saved session expired. Anything else with a live
    // session marker (bot wall, unsubscribed journal, WebView profile
    // reset) still proves the session itself is valid.
    let http = if let Some(Ok(_)) = browser {
        None
    } else {
        fetch_bytes_checked_with_url(target, &host_cookie)
            .await
            .ok()
            .map(|(bytes, final_url)| CarsiHttpSignal {
                pdf_len: (bytes.len() >= 4 && &bytes[..4] == b"%PDF").then_some(bytes.len()),
                is_login_redirect: is_login_url(&final_url),
            })
    };

    match classify_carsi_probe(has_session, browser, http) {
        CarsiProbeOutcome::Pdf(bytes) => Ok(InstitutionProxyProbe {
            scope: InstitutionProxyProbeScope::Pdf,
            kind: InstitutionProxyKind::Carsi.as_str(),
            bytes,
        }),
        CarsiProbeOutcome::Session => Ok(InstitutionProxyProbe {
            scope: InstitutionProxyProbeScope::Session,
            kind: InstitutionProxyKind::Carsi.as_str(),
            bytes: 0,
        }),
        CarsiProbeOutcome::Err(message) => Err(message),
    }
}

/// What the saved-cookie HTTP fallback saw (absent when the request failed —
/// a bot-walled `reqwest` is inconclusive, not an expired session).
#[derive(Debug, Clone, Copy)]
struct CarsiHttpSignal {
    pdf_len: Option<usize>,
    is_login_redirect: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CarsiProbeOutcome {
    Pdf(usize),
    Session,
    Err(String),
}

/// The CARSI probe decision, extracted so the classification rules are
/// unit-testable without a WebView or network (#1374):
///
/// - A WebView PDF (or an HTTP PDF) verifies the session outright.
/// - A WebView "authentication required" is **not conclusive** when the
///   saved cookie carries a session marker: a WebView profile reset after a
///   restart reports it before any cookie exists, and ScienceDirect answers
///   an unsubscribed probe article with a 403 / login hop even on a live
///   session. The saved cookie arbitrates: a corroborating login redirect
///   means expired, anything else keeps the session valid (`Session`).
/// - Without a session marker, a WebView auth-required is a real
///   not-logged-in, and a WebView bot-wall timeout is reported as an honest
///   probe failure rather than "sign in again".
fn classify_carsi_probe(
    has_session: bool,
    browser: Option<Result<usize, String>>,
    http: Option<CarsiHttpSignal>,
) -> CarsiProbeOutcome {
    if let Some(Ok(bytes)) = browser {
        return CarsiProbeOutcome::Pdf(bytes);
    }
    let browser_error = browser.and_then(|result| result.err());
    if let Some(signal) = http {
        if let Some(len) = signal.pdf_len {
            return CarsiProbeOutcome::Pdf(len);
        }
        if signal.is_login_redirect {
            return CarsiProbeOutcome::Err(
                "authentication required: publisher redirected to login".into(),
            );
        }
    }
    if has_session {
        // Marker present, no PDF, no login redirect: the session stands.
        return CarsiProbeOutcome::Session;
    }
    // No session marker at all.
    match browser_error {
        Some(e) if e.contains("authentication required") => CarsiProbeOutcome::Err(
            "not logged in: sign in via CARSI so the publisher session is active".into(),
        ),
        Some(e) => CarsiProbeOutcome::Err(format!(
            "publisher PDF probe failed and no CARSI session cookie was captured: {e}"
        )),
        None => CarsiProbeOutcome::Err(
            "not logged in: sign in via CARSI so the publisher session is active".into(),
        ),
    }
}

fn matches_campus_page(url: &reqwest::Url, final_url: &str, body: &[u8], marker: &str) -> bool {
    reqwest::Url::parse(final_url).is_ok_and(|final_url| {
        final_url.origin() == url.origin()
            && final_url.path().trim_end_matches('/') == url.path().trim_end_matches('/')
            && !marker.is_empty()
            && std::str::from_utf8(body).is_ok_and(|html| html.contains(marker))
    })
}

fn is_login_url(final_url: &str) -> bool {
    reqwest::Url::parse(final_url).is_ok_and(|url| {
        let path = url.path().to_ascii_lowercase();
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        [
            "/login",
            "/do-login",
            "/sign_in",
            "/authserver",
            "/vpn_key",
            "/cas",
            "/sso",
            "/idp/",
            "/oauth/",
            "/saml",
        ]
        .iter()
        .any(|part| path.contains(part))
            || [
                "login.",
                "sso.",
                "cas.",
                "passport.",
                "ids.",
                "idp.",
                "iaaa.",
                "jaccount.",
                "zjuam.",
                "auth.",
                "uia.",
            ]
            .iter()
            .any(|part| host.starts_with(part))
    })
}

fn looks_like_gateway_login_html(bytes: &[u8]) -> bool {
    let prefix = &bytes[..bytes.len().min(32 * 1024)];
    let Ok(html) = std::str::from_utf8(prefix) else {
        return false;
    };
    let lower = html.to_ascii_lowercase();
    lower.contains("action=\"/do-login\"")
        || lower.contains("action='/do-login'")
        || lower.contains("action=\"/users/sign_in\"")
        || lower.contains("action='/users/sign_in'")
        || lower.contains("action=\"/login\"")
        || lower.contains("action='/login'")
        || (lower.contains("name=\"auth_type\"") && lower.contains("password"))
        || (lower.contains("ezproxy") && lower.contains("type=\"password\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_links_from_html_keeps_pdf_like_and_resolves_relative() {
        let html = r#"<a href="https://pub.example.org/pdf/10.1/x.pdf">pdf</a>
            <a href="/doi/pdf/10.1/x">alt</a>
            <a href="https://pub.example.org/article">no</a>
            <embed src="/delivery/getFullTxt.cpx">"#;
        let links = pdf_links_from_html(
            html,
            "https://webvpn.example.edu/article/1",
            "https://webvpn.example.edu",
            "https://webvpn.example.edu",
        );
        assert!(links.contains(&"https://pub.example.org/pdf/10.1/x.pdf".to_string()));
        assert!(links.contains(&"https://webvpn.example.edu/doi/pdf/10.1/x".to_string()));
        assert!(links.contains(&"https://webvpn.example.edu/delivery/getFullTxt.cpx".to_string()));
        assert!(!links.iter().any(|l| l.ends_with("/article")));
    }

    #[test]
    fn pdf_links_from_html_mines_ieee_sciencedirect_and_wengine_paths() {
        let ieee_html = r#"<script>xplGlobal.document.metadata={"arnumber":"9876543","pdfUrl":"/stamp/stamp.jsp?tp=&arnumber=9876543"};</script>"#;
        let enc = super::super::rewrite::wengine_host("ieeexplore.ieee.org");
        let wengine_landing = format!("https://webvpn.zju.edu.cn/https/{enc}/document/9876543");
        let links = pdf_links_from_html(
            ieee_html,
            &wengine_landing,
            "https://webvpn.zju.edu.cn",
            "https://webvpn.zju.edu.cn",
        );
        assert!(
            links.contains(&format!(
                "https://webvpn.zju.edu.cn/https/{enc}/stamp/stamp.jsp?tp=&arnumber=9876543"
            )),
            "expected wengine-anchored IEEE stamp URL, got {links:?}"
        );

        let sd_html = r#"<meta NAME='citation_pdf_url' CONTENT='https://www.sciencedirect.com/science/article/pii/S0164121223003199/pdfft'>"#;
        let sd_links = pdf_links_from_html(
            sd_html,
            "https://www.sciencedirect.com/science/article/pii/S0164121223003199",
            "",
            "",
        );
        assert!(
            sd_links
                .iter()
                .any(|u| u.contains("/pii/S0164121223003199/pdfft")),
            "{sd_links:?}"
        );
    }

    #[test]
    fn classify_wengine_bot_wall_and_html_confirm_session() {
        let prefix = "https://webvpn.example.edu";
        let target = ProbeTarget {
            url: "https://www.nature.com/articles/nature12373.pdf",
            open_access: false,
        };
        let proxied = wengine_rewrite(prefix, target.url).unwrap();

        // Publisher returns 200 HTML (bot wall or unsubscribed journal) via gateway.
        let html_res = ProbeHttpResponse {
            status: 200,
            final_url: proxied.clone(),
            bytes: b"<html><body>Access through your institution</body></html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Wengine,
                prefix,
                target,
                &html_res
            ),
            GatewayProbeOutcome::SessionConfirmed
        );

        // Publisher returns 403 WAF challenge via gateway.
        let waf_res = ProbeHttpResponse {
            status: 403,
            final_url: proxied.clone(),
            bytes: b"<html><body>Just a moment...</body></html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Wengine,
                prefix,
                target,
                &waf_res
            ),
            GatewayProbeOutcome::SessionConfirmed
        );

        // Publisher returns actual PDF via gateway.
        let pdf_res = ProbeHttpResponse {
            status: 200,
            final_url: proxied,
            bytes: b"%PDF-1.7\n...".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Wengine,
                prefix,
                target,
                &pdf_res
            ),
            GatewayProbeOutcome::Pdf(12)
        );
    }

    #[test]
    fn classify_wengine_login_and_sso_redirects_require_auth() {
        let prefix = "https://webvpn.example.edu";
        let target = ProbeTarget {
            url: "https://www.nature.com/articles/nature12373.pdf",
            open_access: false,
        };

        let login_res = ProbeHttpResponse {
            status: 200,
            final_url: "https://webvpn.example.edu/login".to_string(),
            bytes: b"<html><form action=\"/do-login\"></form></html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Wengine,
                prefix,
                target,
                &login_res
            ),
            GatewayProbeOutcome::AuthRequired
        );

        let sso_res = ProbeHttpResponse {
            status: 200,
            final_url: "https://zjuam.example.edu/authorize".to_string(),
            bytes: b"<html>SSO</html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Wengine,
                prefix,
                target,
                &sso_res
            ),
            GatewayProbeOutcome::AuthRequired
        );

        let root_login = ProbeHttpResponse {
            status: 200,
            final_url: "https://webvpn.example.edu/".to_string(),
            bytes: b"<html><form action=\"/do-login\"><input type=\"password\"></form></html>"
                .to_vec(),
        };
        assert_eq!(
            classify_gateway_root_response(prefix, &root_login),
            GatewayRootState::AuthRequired
        );

        let root_portal = ProbeHttpResponse {
            status: 200,
            final_url: "https://webvpn.example.edu/".to_string(),
            bytes: b"<html><body>WebVPN Resource Portal</body></html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_root_response(prefix, &root_portal),
            GatewayRootState::Authenticated
        );
    }

    #[test]
    fn classify_subdomain_and_ezproxy_session_vs_unproxied_oa() {
        let sub_prefix = "https://webvpn.bjmu.edu.cn";
        let oa_target = ProbeTarget {
            url: "https://arxiv.org/pdf/0704.0001.pdf",
            open_access: true,
        };
        let mapped = subdomain_rewrite(sub_prefix, oa_target.url).unwrap();
        let sub_html = ProbeHttpResponse {
            status: 200,
            final_url: mapped.clone(),
            bytes: b"<html>publisher page</html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Subdomain,
                sub_prefix,
                oa_target,
                &sub_html
            ),
            GatewayProbeOutcome::SessionConfirmed
        );
        let sub_pdf = ProbeHttpResponse {
            status: 200,
            final_url: mapped,
            bytes: b"%PDF-1.4\n".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::Subdomain,
                sub_prefix,
                oa_target,
                &sub_pdf
            ),
            GatewayProbeOutcome::Pdf(9)
        );

        // EZProxy redirecting an OA target off-proxy must NOT count as a valid
        // authenticated gateway session.
        let ez_prefix = "https://ezproxy.example.edu/login?url=";
        let unproxied_oa = ProbeHttpResponse {
            status: 200,
            final_url: "https://arxiv.org/pdf/0704.0001.pdf".to_string(),
            bytes: b"%PDF-1.4\n".to_vec(),
        };
        assert!(matches!(
            classify_gateway_probe_response(
                InstitutionProxyKind::EzProxy,
                ez_prefix,
                oa_target,
                &unproxied_oa
            ),
            GatewayProbeOutcome::Inconclusive(_)
        ));

        // EZProxy proxied publisher host returning HTML confirms the session.
        let ez_proxied_html = ProbeHttpResponse {
            status: 200,
            final_url: "https://www-nature-com.ezproxy.example.edu/articles/nature12373"
                .to_string(),
            bytes: b"<html>Nature</html>".to_vec(),
        };
        assert_eq!(
            classify_gateway_probe_response(
                InstitutionProxyKind::EzProxy,
                ez_prefix,
                ProbeTarget {
                    url: "https://doi.org/10.1038/nature12373",
                    open_access: false,
                },
                &ez_proxied_html
            ),
            GatewayProbeOutcome::SessionConfirmed
        );
    }

    #[tokio::test]
    async fn probe_institution_proxy_reports_not_logged_in_on_empty_cookie() {
        let err = probe_institution_proxy(
            InstitutionProxyKind::Wengine,
            "https://webvpn.example.edu",
            "",
        )
        .await
        .err()
        .expect("empty cookie must fail");
        assert!(
            err.contains("not logged in"),
            "expected not logged in error, got: {err}"
        );
    }

    fn signal(pdf_len: Option<usize>, login: bool) -> Option<CarsiHttpSignal> {
        Some(CarsiHttpSignal {
            pdf_len,
            is_login_redirect: login,
        })
    }

    #[test]
    fn carsi_probe_webview_auth_required_with_session_keeps_session() {
        // #1374 symptom 1: ScienceDirect 403s / login-hops an unsubscribed
        // probe article on a live session; the WebView verdict must not be
        // terminal while a session marker exists.
        let out = classify_carsi_probe(
            true,
            Some(Err(
                "authentication required: institutional session missing or expired".into(),
            )),
            None, // reqwest bot-walled: no HTTP signal at all
        );
        assert_eq!(out, CarsiProbeOutcome::Session);
        // HTTP fallback says HTML (not login): still a valid session.
        assert_eq!(
            classify_carsi_probe(
                true,
                Some(Err("authentication required: ...".into())),
                signal(None, false)
            ),
            CarsiProbeOutcome::Session
        );
    }

    #[test]
    fn carsi_probe_http_login_redirect_with_session_means_expired() {
        // Restart + saved session that the publisher now rejects: the
        // corroborating redirect is the honest "re-login" signal.
        let out = classify_carsi_probe(
            true,
            Some(Err("authentication required: ...".into())),
            signal(None, true),
        );
        assert_eq!(
            out,
            CarsiProbeOutcome::Err("authentication required: publisher redirected to login".into())
        );
        // ...and without any WebView signal the redirect still decides.
        assert_eq!(
            classify_carsi_probe(true, None, signal(None, true)),
            CarsiProbeOutcome::Err("authentication required: publisher redirected to login".into())
        );
    }

    #[test]
    fn carsi_probe_pdf_from_webview_or_http_verifies() {
        assert_eq!(
            classify_carsi_probe(true, Some(Ok(1024)), None),
            CarsiProbeOutcome::Pdf(1024)
        );
        assert_eq!(
            classify_carsi_probe(false, Some(Ok(8)), None),
            CarsiProbeOutcome::Pdf(8)
        );
        // WebView failed, HTTP with the saved cookie served the PDF.
        assert_eq!(
            classify_carsi_probe(
                true,
                Some(Err("timed out".into())),
                signal(Some(2048), false)
            ),
            CarsiProbeOutcome::Pdf(2048)
        );
    }

    #[test]
    fn carsi_probe_without_session_reports_not_logged_in_or_honest_failure() {
        // Fresh profile after restart without a saved cookie: the WebView
        // landing on SSO means "not logged in".
        let out = classify_carsi_probe(
            false,
            Some(Err("authentication required: ...".into())),
            None,
        );
        assert_eq!(
            out,
            CarsiProbeOutcome::Err(
                "not logged in: sign in via CARSI so the publisher session is active".into()
            )
        );
        // A Cloudflare timeout is a probe failure, not a sign-in prompt.
        let out = classify_carsi_probe(
            false,
            Some(Err("timed out waiting for publisher PDF".into())),
            None,
        );
        assert_eq!(
            out,
            CarsiProbeOutcome::Err(
                "publisher PDF probe failed and no CARSI session cookie was captured: timed out waiting for publisher PDF".into()
            )
        );
        // No WebView installed (headless) and no HTTP signal: not logged in.
        assert_eq!(
            classify_carsi_probe(false, None, None),
            CarsiProbeOutcome::Err(
                "not logged in: sign in via CARSI so the publisher session is active".into()
            )
        );
    }

    /// Minimal loopback HTTP server for end-to-end gateway probe tests.
    fn spawn_mock_gateway<F>(handler: F) -> String
    where
        F: Fn(&str, &str) -> String + Send + Sync + 'static,
    {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let handler = Arc::clone(&handler);
                std::thread::spawn(move || {
                    let mut stream = stream;
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let cookie = req
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.eq_ignore_ascii_case("cookie")
                                .then(|| v.trim().to_string())
                        })
                        .unwrap_or_default();
                    let resp = handler(path, &cookie);
                    let _ = stream.write_all(resp.as_bytes());
                });
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    fn http_response(status: &str, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn wengine_probe_distinguishes_unauth_ticket_session_and_fallback_pdf() {
        let arxiv_host = super::super::rewrite::wengine_host("arxiv.org");
        let nature_host = super::super::rewrite::wengine_host("www.nature.com");

        // 1. Unauthenticated wengine_vpn_ticket redirects to /login -> authentication required.
        let unauth_prefix = spawn_mock_gateway(|path, _cookie| {
            if path == "/login" {
                http_response("200 OK", "", "<form action=\"/do-login\">Sign in</form>")
            } else {
                http_response("302 Found", "Location: /login\r\n", "")
            }
        });
        let err = probe_institution_proxy(
            InstitutionProxyKind::Wengine,
            &unauth_prefix,
            "wengine_vpn_ticket=unauthenticated",
        )
        .await
        .err()
        .expect("unauthenticated ticket must fail");
        assert!(
            err.contains("authentication required"),
            "expected auth required, got: {err}"
        );

        // 2. Authenticated ticket where every publisher returns HTML/403 bot wall -> Session.
        let session_prefix = spawn_mock_gateway(|path, cookie| {
            if !cookie.contains("wengine_vpn_ticket=valid") {
                return http_response("302 Found", "Location: /login\r\n", "");
            }
            if path == "/" {
                http_response("200 OK", "", "<html>Portal</html>")
            } else {
                http_response("403 Forbidden", "", "<html>Bot challenge</html>")
            }
        });
        let probe = probe_institution_proxy(
            InstitutionProxyKind::Wengine,
            &session_prefix,
            "wengine_vpn_ticket=valid",
        )
        .await
        .expect("authenticated gateway with publisher bot wall must return Session");
        assert!(matches!(probe.scope, InstitutionProxyProbeScope::Session));
        assert_eq!(probe.kind, "wengine");

        // 3. Authenticated ticket where first target (arxiv) returns 403 but fallback (nature) serves PDF -> Pdf.
        let fallback_prefix = spawn_mock_gateway(move |path, cookie| {
            if !cookie.contains("wengine_vpn_ticket=valid") {
                return http_response("302 Found", "Location: /login\r\n", "");
            }
            if path == "/" {
                http_response("200 OK", "", "<html>Portal</html>")
            } else if path.contains(&arxiv_host) {
                http_response("403 Forbidden", "", "Domain blocked")
            } else if path.contains(&nature_host) {
                http_response(
                    "200 OK",
                    "Content-Type: application/pdf\r\n",
                    "%PDF-1.7\n123",
                )
            } else {
                http_response("403 Forbidden", "", "Blocked")
            }
        });
        let probe = probe_institution_proxy(
            InstitutionProxyKind::Wengine,
            &fallback_prefix,
            "wengine_vpn_ticket=valid",
        )
        .await
        .expect("fallback publisher PDF must succeed");
        assert!(matches!(probe.scope, InstitutionProxyProbeScope::Pdf));
        assert_eq!(probe.bytes, 12);
    }

    #[tokio::test]
    async fn wengine_three_hop_ieee_download_and_expired_session_diagnosis() {
        let ieee_enc = super::super::rewrite::wengine_host("ieeexplore.ieee.org");
        let landing_path = format!("/https/{ieee_enc}/document/9876543");
        let stamp_path = format!("/https/{ieee_enc}/stamp/stamp.jsp?tp=&arnumber=9876543");
        let pdf_path = format!("/https/{ieee_enc}/ielx7/12/34/09876543.pdf");

        let landing_clone = landing_path.clone();
        let stamp_clone = stamp_path.clone();
        let pdf_clone = pdf_path.clone();
        let gateway = spawn_mock_gateway(move |path, cookie| {
            if path == "/login" {
                return http_response("200 OK", "", "<form action=\"/do-login\">Sign in</form>");
            }
            if !cookie.contains("wengine_vpn_ticket=valid") {
                return http_response("302 Found", "Location: /login\r\n", "");
            }
            if path == landing_clone {
                http_response(
                    "200 OK",
                    "Content-Type: text/html\r\n",
                    r#"<html><script>xplGlobal.document.metadata={"arnumber":"9876543","pdfUrl":"/stamp/stamp.jsp?tp=&arnumber=9876543"};</script></html>"#,
                )
            } else if path == stamp_clone {
                http_response(
                    "200 OK",
                    "Content-Type: text/html\r\n",
                    r#"<html><iframe src="/ielx7/12/34/09876543.pdf"></iframe></html>"#,
                )
            } else if path == pdf_clone {
                http_response(
                    "200 OK",
                    "Content-Type: application/pdf\r\n",
                    "%PDF-1.7\nIEEE-FULL-TEXT",
                )
            } else {
                http_response("404 Not Found", "", "not found")
            }
        });

        // 1. Valid cookie follows 3 hops (landing -> stamp.jsp -> ielx PDF) via Wengine.
        super::super::kind::set_institution_proxy(
            InstitutionProxyKind::Wengine,
            &gateway,
            "wengine_vpn_ticket=valid",
        );
        let outcome = fetch_pdf_with_hints(
            None,
            &[],
            &["https://ieeexplore.ieee.org/document/9876543".to_string()],
        )
        .await;
        assert_eq!(
            outcome.bytes.as_deref(),
            Some(b"%PDF-1.7\nIEEE-FULL-TEXT".as_slice()),
            "messages: {:?}",
            outcome.messages
        );

        // 2. Expired cookie redirects to /login and classifies LoginExpired cleanly.
        super::super::kind::set_institution_proxy(
            InstitutionProxyKind::Wengine,
            &gateway,
            "wengine_vpn_ticket=expired",
        );
        let expired = fetch_pdf_with_hints(
            None,
            &[],
            &["https://ieeexplore.ieee.org/document/9876543".to_string()],
        )
        .await;
        assert!(expired.bytes.is_none());
        assert_eq!(expired.failure_kind, Some(ProxyFailureKind::LoginExpired));
        assert!(
            expired
                .messages
                .iter()
                .any(|m| m.contains("session expired")),
            "messages: {:?}",
            expired.messages
        );

        // Reset global proxy state for sibling tests.
        super::super::kind::set_institution_proxy(InstitutionProxyKind::Auto, "", "");
    }
}
