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
    fetch_bytes_checked_with_url_seeded, fetch_bytes_same_origin,
};

/// Result of the paywalled-PDF fallback. The caller owns file persistence.
#[derive(Debug, Default)]
pub struct ProxyPdfOutcome {
    pub bytes: Option<Vec<u8>>,
    /// Rewritten URL that produced the bytes.
    pub source: Option<String>,
    pub messages: Vec<String>,
}

/// Try to fetch a paywalled PDF through the configured gateway (or a direct
/// connection when none is configured). Uses the user's own institution
/// subscription and session cookie.
pub async fn fetch_pdf(doi: Option<&str>, pdf_url: Option<&str>) -> ProxyPdfOutcome {
    let mut out = ProxyPdfOutcome::default();
    let mut conf = institution_proxy().unwrap_or_else(InstitutionProxyConf::direct);
    let mut targets = Vec::new();
    if conf.kind != InstitutionProxyKind::Direct {
        targets.extend(pdf_url.map(str::to_owned));
    }
    if conf.kind == InstitutionProxyKind::Carsi {
        // Publisher-host PDFs come first: a `doi.org` hop would drop the
        // per-host CARSI cookie on the cross-origin redirect.
        if let Some(doi) = doi {
            targets.extend(publisher_direct_pdf_targets(doi));
        }
    }
    targets.extend(doi.map(|doi| format!("https://doi.org/{doi}")));
    if targets.is_empty() {
        return out;
    }
    if conf.kind == InstitutionProxyKind::Auto {
        let Some(kind) =
            resolve_institution_proxy_kind(conf.kind, &conf.prefix, &conf.cookie).await
        else {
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

    for _hop in 0..2 {
        let mut next_targets: Vec<String> = Vec::new();
        for target in &targets {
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
                    (ezproxy_rewrite(&conf.prefix, target), conf.cookie.clone())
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
                fetch_bytes_checked_with_url_seeded(
                    &rewritten,
                    &req_cookie,
                    &[proxy_origin.as_str(), rewritten.as_str()],
                )
                .await
            } else if !carsi_seeds.is_empty() {
                fetch_bytes_checked_with_url_seeded(&rewritten, &req_cookie, &carsi_seeds).await
            } else {
                fetch_bytes_checked_with_url(&rewritten, &req_cookie).await
            };
            match fetch {
                Ok((bytes, final_url)) => {
                    if bytes.len() >= 4 && &bytes[..4] == b"%PDF" {
                        out.bytes = Some(bytes);
                        out.source = Some(rewritten);
                        return out;
                    }
                    if let Ok(html) = String::from_utf8(bytes) {
                        // Resolve relative PDF links against the landed page:
                        // for wengine that is /https/{enc-host}/..., not the
                        // bare gateway origin.
                        let link_base = match conf.kind {
                            InstitutionProxyKind::Direct | InstitutionProxyKind::Carsi => final_url
                                .split("://")
                                .take(2)
                                .last()
                                .and_then(|rest| rest.split('/').next())
                                .map(|host| {
                                    format!(
                                        "://{}",
                                        if final_url.starts_with("http://") {
                                            format!("http://{host}")
                                        } else {
                                            format!("https://{host}")
                                        }
                                    )
                                })
                                .map(|full| {
                                    full.replacen("://https", "https", 1)
                                        .replacen("://http", "http", 1)
                                })
                                .unwrap_or_else(|| proxy_origin.clone()),
                            InstitutionProxyKind::Wengine | InstitutionProxyKind::Subdomain => {
                                // Path-preserving gateways: relative links
                                // resolve against the landed page directory
                                // (wengine keeps the `/https/{enc-host}/`
                                // prefix, subdomain keeps the mapped host).
                                let mut base = final_url.clone();
                                while base.ends_with('/') {
                                    base.pop();
                                }
                                match base.rfind('/') {
                                    Some(i) => base[..i].to_string(),
                                    None => proxy_origin.clone(),
                                }
                            }
                            InstitutionProxyKind::EzProxy => proxy_origin.clone(),
                            InstitutionProxyKind::Auto => {
                                unreachable!("Auto is resolved before link resolution")
                            }
                        };
                        let mined = pdf_links_from_html(&html, &link_base, &proxy_origin);
                        for link in mined {
                            if !next_targets.contains(&link) {
                                next_targets.push(link);
                            }
                        }
                    }
                }
                Err(e) => out.messages.push(format!(
                    "institution proxy candidate failed ({rewritten}): {e}"
                )),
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
        if let Some(doi) = doi {
            browser_targets.extend(publisher_direct_pdf_targets(doi));
            browser_targets.push(format!("https://doi.org/{doi}"));
        }
        if let Some(url) = pdf_url {
            browser_targets.push(url.to_string());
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
    out.messages
        .push("institution proxy did not yield a PDF (cookie expired or not subscribed?)".into());
    out
}

/// Extract candidate PDF links from a proxied landing page. The publisher's
/// declared `citation_pdf_url` goes first, and supplementary material is
/// skipped so a supplement is never saved as the paper. Absolute links are
/// returned as-is; publisher-relative paths are resolved against the proxy
/// origin so the caller can rewrite them again.
fn pdf_links_from_html(html: &str, proxy_origin: &str, gateway_origin: &str) -> Vec<String> {
    let mut raw = citation_pdf_urls(html);
    for attr in ["href=\"", "src=\""] {
        let mut rest = html;
        while let Some(idx) = rest.find(attr) {
            let after = &rest[idx + attr.len()..];
            let Some(end) = after.find('"') else { break };
            let link = &after[..end];
            rest = &after[end..];
            let lower = link.to_ascii_lowercase();
            let looks_like_pdf = lower.ends_with(".pdf")
                || lower.contains("pdfdirect")
                || lower.contains("getfulltxt")
                || lower.contains("/pdf/")
                || lower.contains("articlepdf");
            if looks_like_pdf && !link.is_empty() {
                raw.push(link);
            }
        }
    }
    let mut out: Vec<String> = Vec::new();
    for link in raw {
        if is_supplementary(link) {
            continue;
        }
        let resolved = if link.starts_with("http") {
            link.to_string()
        } else if link.starts_with("/https/") || link.starts_with("/http/") {
            // Gateway-absolute wengine path — resolve against the gateway
            // origin, never against the current page's directory.
            format!("{gateway_origin}{link}")
        } else if link.starts_with('/') {
            format!("{proxy_origin}{link}")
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
    out.truncate(5);
    out
}

/// `content` of `<meta name="citation_pdf_url" …>` tags (the Highwire /
/// Google Scholar convention publishers use to declare the article PDF).
fn citation_pdf_urls(html: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = html;
    while let Some(idx) = rest.find("<meta") {
        let tag_rest = &rest[idx..];
        let end = tag_rest.find('>').unwrap_or(tag_rest.len());
        let tag = &tag_rest[..end];
        rest = &tag_rest[end..];
        if !tag.contains("citation_pdf_url") {
            continue;
        }
        let Some(start) = tag.find("content=\"") else {
            continue;
        };
        let value = &tag[start + "content=\"".len()..];
        if let Some(url) = value.split('"').next().map(str::trim) {
            if !url.is_empty() {
                out.push(url);
            }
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

/// Verify the configured campus page or, by default, a publisher PDF.
pub async fn probe_institution_proxy(
    kind: InstitutionProxyKind,
    prefix: &str,
    cookie: &str,
) -> Result<InstitutionProxyProbe, String> {
    const PROBE_DOI: &str = "10.1038/nature12373";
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
    let target = "https://www.nature.com/articles/nature12373.pdf";
    let (rewritten, seeds) = match kind {
        InstitutionProxyKind::Direct => {
            return Err("direct mode has no gateway to probe".into());
        }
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
            (
                ezproxy_rewrite(&ez, &format!("https://doi.org/{PROBE_DOI}")),
                Vec::new(),
            )
        }
        InstitutionProxyKind::Wengine => (
            wengine_rewrite(prefix, target).ok_or_else(|| "wengine rewrite failed".to_string())?,
            Vec::new(),
        ),
        InstitutionProxyKind::Subdomain => {
            let mapped = subdomain_rewrite(prefix, target)
                .ok_or_else(|| "subdomain rewrite failed".to_string())?;
            // The gateway session cookie must also be present when the mapped
            // host redirects through `/vpn_key/update`.
            (mapped.clone(), vec![prefix.to_string(), mapped])
        }
    };
    let seeds: Vec<&str> = seeds.iter().map(String::as_str).collect();
    let (bytes, final_url) =
        fetch_bytes_checked_with_url_seeded(&rewritten, cookie.trim(), &seeds).await?;
    if bytes.len() >= 4 && &bytes[..4] == b"%PDF" {
        return Ok(InstitutionProxyProbe {
            scope: InstitutionProxyProbeScope::Pdf,
            kind: kind.as_str(),
            bytes: bytes.len(),
        });
    }
    if is_login_url(&final_url) {
        return Err("authentication required: gateway redirected to login".into());
    }
    Err("response was HTML, not a PDF (institution may not subscribe to this journal)".into())
}

async fn probe_campus_page(
    prefix: &str,
    cookie: &str,
    probe: &CampusProbe,
) -> Result<InstitutionProxyProbe, String> {
    if cookie.trim().is_empty() {
        return Err("authentication required: institution proxy cookie is missing".into());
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
/// only a redirect to login / SSO (or a missing session) means expired.
async fn probe_carsi(prefix: &str, cookie: &str) -> Result<InstitutionProxyProbe, String> {
    let target = publisher_probe_target(prefix);
    let host_cookie = cookie_for_url(cookie, target);
    let has_session = has_institutional_auth_cookie(&host_cookie);

    let mut browser_error: Option<String> = None;
    if let Some(result) = browser_pdf_probe(target).await {
        match result {
            Ok(bytes) => {
                return Ok(InstitutionProxyProbe {
                    scope: InstitutionProxyProbeScope::Pdf,
                    kind: InstitutionProxyKind::Carsi.as_str(),
                    bytes,
                });
            }
            Err(e) if e.contains("authentication required") => {
                return Err("authentication required: publisher redirected to login".into());
            }
            Err(e) => browser_error = Some(e),
        }
    }
    if !has_session {
        // ACM keeps its session server-side, so this is the only signal. A
        // timed-out bot challenge is not an expired sign-in: say so instead of
        // telling the reader to sign in again.
        return Err(match browser_error {
            Some(e) => {
                format!("publisher PDF probe failed and no CARSI session cookie was captured: {e}")
            }
            None => "authentication required: sign in via CARSI so the publisher session is active"
                .to_string(),
        });
    }
    // HTTP fallback: a PDF confirms access, a login redirect means expired.
    // Anything else with a live session marker (bot wall, unsubscribed journal)
    // still proves the session itself is valid.
    if let Ok((bytes, final_url)) = fetch_bytes_checked_with_url(target, &host_cookie).await {
        if bytes.len() >= 4 && &bytes[..4] == b"%PDF" {
            return Ok(InstitutionProxyProbe {
                scope: InstitutionProxyProbeScope::Pdf,
                kind: InstitutionProxyKind::Carsi.as_str(),
                bytes: bytes.len(),
            });
        }
        if is_login_url(&final_url) {
            return Err("authentication required: publisher redirected to login".into());
        }
    }
    Ok(InstitutionProxyProbe {
        scope: InstitutionProxyProbeScope::Session,
        kind: InstitutionProxyKind::Carsi.as_str(),
        bytes: 0,
    })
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
            "/sign_in",
            "/authserver",
            "/vpn_key",
            "/cas",
            "/sso",
        ]
        .iter()
        .any(|part| path.contains(part))
            || ["login.", "sso.", "cas.", "passport."]
                .iter()
                .any(|part| host.starts_with(part))
    })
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
            "https://webvpn.example.edu",
            "https://webvpn.example.edu",
        );
        assert!(links.contains(&"https://pub.example.org/pdf/10.1/x.pdf".to_string()));
        assert!(links.contains(&"https://webvpn.example.edu/doi/pdf/10.1/x".to_string()));
        assert!(links.contains(&"https://webvpn.example.edu/delivery/getFullTxt.cpx".to_string()));
        assert!(!links.iter().any(|l| l.ends_with("/article")));
    }
}
