//! CARSI (Shibboleth/SAML) federated publisher SSO.
//!
//! CARSI authenticates the user at the publisher instead of proxying traffic,
//! so unlike a gateway it never rewrites URLs: the download layer calls the
//! publisher directly and attaches the per-host session cookie captured from
//! the login WebView. Cookies are stored as a JSON `host -> cookie` map so
//! signing into several publishers accumulates sessions instead of replacing
//! them.

use reqwest::Url;
use std::collections::BTreeMap;

/// Publisher origins whose session cookies are captured after a CARSI login.
pub const CARSI_PUBLISHER_ORIGINS: &[&str] = &[
    "https://dl.acm.org",
    "https://ieeexplore.ieee.org",
    "https://link.springer.com",
    "https://www.nature.com",
    "https://www.sciencedirect.com",
    "https://onlinelibrary.wiley.com",
];

/// Publisher hosts that count as an authenticated landing page.
const CARSI_PUBLISHER_HOSTS: &[&str] = &[
    "dl.acm.org",
    "ieeexplore.ieee.org",
    "link.springer.com",
    "www.nature.com",
    "www.sciencedirect.com",
    "onlinelibrary.wiley.com",
];

/// Returns `true` when `prefix` points at a publisher Shibboleth / CARSI WAYF
/// entry rather than an EZProxy or wengine WebVPN gateway.
pub fn is_carsi_sso_prefix(prefix: &str) -> bool {
    let lower = prefix.trim().to_ascii_lowercase();
    [
        "dl.acm.org/action/ssostart",
        "ieeexplore.ieee.org/servlet/wayf.jsp",
        "wayf.springernature.com",
        "sciencedirect.com/user/institution/login",
        "authn.sd.elsevier.com",
        "ds.carsi.edu.cn",
        "onlinelibrary.wiley.com/action/ssostart",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// A known paywalled PDF used to verify a publisher's CARSI session.
pub fn publisher_probe_target(prefix: &str) -> &'static str {
    let lower = prefix.trim().to_ascii_lowercase();
    if lower.contains("acm.org") {
        "https://dl.acm.org/doi/pdf/10.1145/2786805.2786814"
    } else if lower.contains("ieee.org") {
        "https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=7194613"
    } else if lower.contains("springer") {
        "https://link.springer.com/content/pdf/10.1007/s10515-023-00407-8.pdf"
    } else if lower.contains("elsevier") || lower.contains("sciencedirect") {
        "https://www.sciencedirect.com/science/article/pii/S0164121223003199/pdfft?isDTMRedir=true&download=true"
    } else if lower.contains("wiley.com") {
        "https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/smr.2624?download=true"
    } else {
        "https://www.nature.com/articles/nature12373.pdf"
    }
}

/// Direct publisher PDF URLs derived from a DOI so gateway and CARSI requests
/// hit the publisher host directly without a `doi.org` cross-origin redirect
/// (which drops `Cookie` headers in HTTP clients and frequently fails on
/// WebVPN / EZProxy gateways).
pub fn publisher_direct_pdf_targets(doi: &str) -> Vec<String> {
    let d = doi.trim();
    let lower = d.to_ascii_lowercase();
    let mut out = Vec::new();
    if lower.starts_with("10.1145/") {
        out.push(format!("https://dl.acm.org/doi/pdf/{d}"));
    } else if lower.starts_with("10.1007/") || lower.starts_with("10.1186/") {
        out.push(format!("https://link.springer.com/content/pdf/{d}.pdf"));
    } else if let Some(suffix) = d.split_once("10.1038/").map(|(_, s)| s) {
        if !suffix.is_empty() {
            out.push(format!("https://www.nature.com/articles/{suffix}.pdf"));
        }
    } else if lower.starts_with("10.1002/") || lower.starts_with("10.1111/") {
        out.push(format!(
            "https://onlinelibrary.wiley.com/doi/pdfdirect/{d}?download=true"
        ));
    } else if lower.starts_with("10.1080/") {
        out.push(format!("https://www.tandfonline.com/doi/pdf/{d}"));
    } else if lower.starts_with("10.1177/") {
        out.push(format!("https://journals.sagepub.com/doi/pdf/{d}"));
    } else if lower.starts_with("10.1021/") {
        out.push(format!("https://pubs.acs.org/doi/pdf/{d}"));
    } else if let Some(suffix) = d
        .strip_prefix("10.18653/v1/")
        .or_else(|| d.strip_prefix("10.18653/V1/"))
    {
        if !suffix.is_empty() {
            out.push(format!("https://aclanthology.org/{suffix}.pdf"));
        }
    }
    out
}

/// Non-secret list of publisher hostnames currently stored in a CARSI JSON
/// cookie map. Never returns cookie values.
pub fn carsi_configured_hosts(cookie_raw: &str) -> Vec<String> {
    let trimmed = cookie_raw.trim();
    if !trimmed.starts_with('{') {
        return Vec::new();
    }
    let Ok(map) = serde_json::from_str::<BTreeMap<String, String>>(trimmed) else {
        return Vec::new();
    };
    map.into_iter()
        .filter(|(host, val)| host != "*" && !val.trim().is_empty())
        .map(|(host, _)| host)
        .collect()
}

/// Publisher origins a DOI's `doi.org` redirect lands on. Seeding the saved
/// per-host cookie into these origins keeps the CARSI session alive across the
/// cross-origin redirect, which a bare `Cookie` header would not survive.
/// IEEE and Elsevier PDF URLs need internal ids (arnumber / PII) absent from
/// the DOI, so their downloads rely on this seeded redirect plus PDF-link
/// mining instead of a direct PDF target.
pub fn publisher_origins_for_doi(doi: &str) -> Vec<&'static str> {
    let lower = doi.trim().to_ascii_lowercase();
    if lower.starts_with("10.1145/") {
        vec!["https://dl.acm.org"]
    } else if lower.starts_with("10.1007/") || lower.starts_with("10.1186/") {
        vec!["https://link.springer.com"]
    } else if lower.starts_with("10.1038/") {
        vec!["https://www.nature.com"]
    } else if lower.starts_with("10.1002/") || lower.starts_with("10.1111/") {
        vec!["https://onlinelibrary.wiley.com"]
    } else if lower.starts_with("10.1109/") {
        vec!["https://ieeexplore.ieee.org"]
    } else if lower.starts_with("10.1016/") {
        vec![
            "https://www.sciencedirect.com",
            "https://linkinghub.elsevier.com",
        ]
    } else if lower.starts_with("10.1080/") {
        vec!["https://www.tandfonline.com"]
    } else if lower.starts_with("10.1177/") {
        vec!["https://journals.sagepub.com"]
    } else if lower.starts_with("10.1021/") {
        vec!["https://pubs.acs.org"]
    } else if lower.starts_with("10.1103/") {
        vec!["https://journals.aps.org"]
    } else if lower.starts_with("10.1093/") {
        vec!["https://academic.oup.com"]
    } else if lower.starts_with("10.1126/") {
        vec!["https://www.science.org"]
    } else if lower.starts_with("10.1073/") {
        vec!["https://www.pnas.org"]
    } else if lower.starts_with("10.1039/") {
        vec!["https://pubs.rsc.org"]
    } else {
        Vec::new()
    }
}

/// Merge newly captured publisher-domain cookies `(host, cookie_header)` into
/// an existing `institutionProxyCookie` value. Supports the JSON host->cookie
/// map and legacy plain cookie strings (kept under `"*"`).
pub fn merge_carsi_cookie_map(existing_raw: &str, host_cookies: &[(String, String)]) -> String {
    let trimmed = existing_raw.trim();
    let mut map: BTreeMap<String, String> = if trimmed.starts_with('{') {
        serde_json::from_str(trimmed).unwrap_or_default()
    } else {
        let mut init = BTreeMap::new();
        if !trimmed.is_empty() {
            init.insert("*".to_string(), trimmed.to_string());
        }
        init
    };
    for (host, cookie) in host_cookies {
        let h = host.trim().to_ascii_lowercase();
        let c = cookie.trim();
        if !h.is_empty() && !c.is_empty() {
            map.insert(h, c.to_string());
        }
    }
    serde_json::to_string(&map).unwrap_or_default()
}

/// Resolve the `Cookie` header for `target_url`. Plain strings are returned
/// verbatim. A JSON host map is matched by cookie domain semantics: every
/// entry whose domain equals the target host or is a parent suffix applies
/// (`sciencedirect.com` cookies ride along on `www.sciencedirect.com`). All
/// matching entries are merged, more specific domains overriding parent ones
/// on a name clash, so a session saved on the parent domain is never shadowed
/// by a stray host-only cookie. `"*"` fills in names no domain entry provided.
pub fn cookie_for_url(cookie_raw: &str, target_url: &str) -> String {
    let trimmed = cookie_raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if !trimmed.starts_with('{') {
        return trimmed.to_string();
    }
    let Ok(map) = serde_json::from_str::<BTreeMap<String, String>>(trimmed) else {
        return String::new();
    };
    let host = reqwest::Url::parse(target_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    let mut matching: Vec<(&String, &String)> = map
        .iter()
        .filter(|(k, _)| {
            if k.as_str() == "*" || host.is_empty() {
                return false;
            }
            let kl = k.to_ascii_lowercase();
            host == kl || host.ends_with(&format!(".{kl}"))
        })
        .collect();
    // Shorter (parent) domains first so a more specific host overrides them.
    matching.sort_by_key(|(k, _)| k.len());
    let mut pairs: BTreeMap<String, String> = BTreeMap::new();
    for (_, cookie) in matching {
        for pair in cookie.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            pairs.insert(name.to_string(), value.to_string());
        }
    }
    if let Some(wildcard) = map.get("*") {
        for pair in wildcard.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            pairs
                .entry(name.to_string())
                .or_insert_with(|| value.to_string());
        }
    }
    pairs
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// `(domain, name, value)` triples from the saved CARSI cookie map that apply
/// to `target_url` — the entries [`cookie_for_url`] would merge, kept with
/// their original domains so a WebView cookie store can be re-seeded from
/// them after a restart (#1374: SAML session cookies live in the WebView
/// profile, which may drop them even though the saved map is still live).
pub fn carsi_seed_entries(cookie_raw: &str, target_url: &str) -> Vec<(String, String, String)> {
    let trimmed = cookie_raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return Vec::new();
    }
    let Ok(map) = serde_json::from_str::<BTreeMap<String, String>>(trimmed) else {
        return Vec::new();
    };
    let host = Url::parse(target_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    if host.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (domain, cookie) in &map {
        let d = domain.trim().trim_start_matches('.').to_ascii_lowercase();
        if d.is_empty() || host != d && !host.ends_with(&format!(".{d}")) {
            continue;
        }
        for pair in cookie.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };
            let name = name.trim();
            let value = value.trim();
            if !name.is_empty() && !value.is_empty() {
                out.push((d.clone(), name.to_string(), value.to_string()));
            }
        }
    }
    out
}

/// Domain attribute to pass to `WebviewWindow::set_cookie` when seeding a saved
/// CARSI cookie for `target_host`.
///
/// Exact host matches stay host-only (`dl.acm.org`), while parent domains get a
/// leading dot (`.sciencedirect.com`, `.ieee.org`, `.acm.org`): both macOS
/// `NSHTTPCookie` and WebView2 treat an un-dotted parent domain as host-only,
/// so without the leading dot subdomains like `www.sciencedirect.com` or
/// `ieeexplore.ieee.org` never receive the seeded session cookie.
pub fn carsi_seed_domain(domain: &str, target_host: &str) -> String {
    let d = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    let host = target_host.trim().to_ascii_lowercase();
    if d.is_empty() || host == d {
        d
    } else {
        format!(".{d}")
    }
}

/// True when a captured cookie header carries an institutional session marker
/// with a non-empty value. Anonymous load-balancer / machine-id cookies (IEEE's
/// `WLSESSION`, Springer's probe-minted `idp_session`, ACM's `MAID`) and empty
/// placeholders (`sim-inst-token=""`) are deliberately excluded: they appear on
/// a plain homepage visit and must not look like a sign-in.
pub fn has_institutional_auth_cookie(cookie_header: &str) -> bool {
    const EXACT: &[&str] = &[
        "erights",
        "xpluserinfo",
        "sim-inst-token",
        "sd_remoteaccess",
        "sns_session",
        "i2kbrck",
        "almighty",
        "shibstate",
        "wengine_vpn_ticket",
    ];
    cookie_header.split(';').any(|pair| {
        let Some((name, value)) = pair.trim().split_once('=') else {
            return false;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().trim_matches('"');
        if value.is_empty() {
            return false;
        }
        name.starts_with("_shibsession_")
            || EXACT.contains(&name.as_str())
            || name.contains("athens")
            || name.contains("ezproxy")
    })
}

/// SSO discovery / sign-in hop rather than the publisher's own page.
pub fn is_sso_or_wayf_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or_default().to_ascii_lowercase();
    host.contains("carsi")
        || host == "id.elsevier.com"
        || host.contains("openathens")
        || host.starts_with("wayf.")
        || host.starts_with("authn.")
        || host.starts_with("idp.")
        || host.starts_with("sso.")
        || host.starts_with("cas.")
        || host.starts_with("login.")
        || host.starts_with("passport.")
        || path.contains("/ssostart")
        || path.contains("/showlogin")
        || path.contains("/wayf")
        || path.contains("/shibboleth")
        || path.contains("/saml")
        // PingFederate authorization endpoint (ScienceDirect's `id.elsevier.com`
        // hop carries no `idp.` / `login.` host or path marker).
        || path.contains("/as/authorization.oauth2")
        || path.contains("/idp/")
        || path.contains("/cas/")
        || path.contains("/login")
        || query.contains("wayf")
}

/// True when `raw` is on a CARSI publisher host (exact or subdomain),
/// regardless of path. Used to tell a publisher's own login-ish pages apart
/// from a real IdP / WAYF hop during federated sign-in.
pub fn is_carsi_publisher_host(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    CARSI_PUBLISHER_HOSTS
        .iter()
        .any(|pub_host| host == *pub_host || host.ends_with(&format!(".{pub_host}")))
}

/// Publishers whose institutional session may be bound server-side (or inside
/// rotating OAuth2 cookies without a legacy cookie marker), where returning to
/// a non-SSO publisher landing page after an off-publisher IdP hop confirms
/// login.
const CARSI_SERVER_SIDE_SESSION_HOSTS: &[&str] = &["dl.acm.org", "www.sciencedirect.com"];

/// True when `raw` is a publisher landing page for a publisher whose sign-in
/// cannot be read reliably from a legacy cookie name, where the settled landing
/// page itself is the completion signal.
pub fn completes_on_publisher_landing(raw: &str) -> bool {
    if is_sso_or_wayf_url(raw) {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    // Intermediate Elsevier ID OAuth2 callback & institutional login entry
    // pages must finish redirecting to the real ScienceDirect landing page
    // before the login window closes.
    if host == "www.sciencedirect.com"
        && (path.starts_with("/user/identity/") || path.starts_with("/user/institution/"))
    {
        return false;
    }
    CARSI_SERVER_SIDE_SESSION_HOSTS
        .iter()
        .any(|known| host == *known || host.ends_with(&format!(".{known}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_carsi_sso_prefixes() {
        assert!(is_carsi_sso_prefix("https://dl.acm.org/action/ssostart"));
        assert!(is_carsi_sso_prefix(
            "https://ieeexplore.ieee.org/servlet/wayf.jsp?entity=xxx"
        ));
        assert!(is_carsi_sso_prefix(
            "https://wayf.springernature.com/?redirect_uri=https%3A%2F%2Flink.springer.com%2F"
        ));
        assert!(is_carsi_sso_prefix(
            "https://www.sciencedirect.com/user/institution/login"
        ));
        assert!(is_carsi_sso_prefix("https://ds.carsi.edu.cn/discovery"));
        assert!(!is_carsi_sso_prefix("https://webvpn.zju.edu.cn"));
        assert!(!is_carsi_sso_prefix(
            "https://webvpn.example.edu/login?url="
        ));
    }

    #[test]
    fn merges_publisher_cookies_without_overwriting_other_hosts() {
        let merged = merge_carsi_cookie_map(
            r#"{"dl.acm.org":"acm=1"}"#,
            &[
                ("dl.acm.org".to_string(), "acm=2".to_string()),
                ("ieeexplore.ieee.org".to_string(), "ieee=1".to_string()),
            ],
        );
        assert_eq!(
            cookie_for_url(&merged, "https://dl.acm.org/doi/pdf/10.1145/1"),
            "acm=2"
        );
        assert_eq!(
            cookie_for_url(&merged, "https://ieeexplore.ieee.org/stamp/stamp.jsp"),
            "ieee=1"
        );
    }

    #[test]
    fn keeps_legacy_plain_cookie_as_wildcard() {
        let merged = merge_carsi_cookie_map("legacy=1", &[]);
        assert_eq!(cookie_for_url(&merged, "https://dl.acm.org/x"), "legacy=1");
    }

    #[test]
    fn maps_doi_prefixes_to_publisher_pdfs() {
        assert_eq!(
            publisher_direct_pdf_targets("10.1145/2786805.2786814"),
            vec!["https://dl.acm.org/doi/pdf/10.1145/2786805.2786814"]
        );
        assert_eq!(
            publisher_direct_pdf_targets("10.1038/nature12373"),
            vec!["https://www.nature.com/articles/nature12373.pdf"]
        );
        assert!(publisher_direct_pdf_targets("10.1109/ICSE.2024.1").is_empty());
    }

    #[test]
    fn maps_dois_to_publisher_origins_for_cookie_seeding() {
        assert_eq!(
            publisher_origins_for_doi("10.1109/ICSE.2024.1"),
            vec!["https://ieeexplore.ieee.org"]
        );
        assert_eq!(
            publisher_origins_for_doi("10.1016/j.jss.2023.111878"),
            vec![
                "https://www.sciencedirect.com",
                "https://linkinghub.elsevier.com"
            ]
        );
        assert_eq!(
            publisher_origins_for_doi("10.1145/2786805.2786814"),
            vec!["https://dl.acm.org"]
        );
        assert!(publisher_origins_for_doi("10.48550/arXiv.2401.00001").is_empty());
    }

    #[test]
    fn seed_entries_pick_matching_domains_and_skip_garbage() {
        let map = r#"{"sciencedirect.com":"SD_REMOTEACCESS=ra; sd_access=tok","www.sciencedirect.com":"amzn_consent=1;","dl.acm.org":"JSESSIONID=abc; empty=; MAID=x","*":"legacy=1"}"#;
        let entries = carsi_seed_entries(
            map,
            "https://www.sciencedirect.com/science/article/pii/S1/pdfft",
        );
        // Parent-domain session and host-only cookie both seed; empty values
        // are dropped; other hosts and the legacy wildcard do not apply.
        assert!(entries.contains(&(
            "sciencedirect.com".into(),
            "SD_REMOTEACCESS".into(),
            "ra".into()
        )));
        assert!(entries.contains(&("sciencedirect.com".into(), "sd_access".into(), "tok".into())));
        assert!(entries.contains(&(
            "www.sciencedirect.com".into(),
            "amzn_consent".into(),
            "1".into()
        )));
        assert!(!entries.iter().any(|(_, name, _)| name == "empty"));
        assert!(!entries.iter().any(|(_, name, _)| name == "JSESSIONID"));
        assert!(!entries.iter().any(|(_, name, _)| name == "legacy"));
        // Plain (non-map) cookies never seed — their domain is unknown.
        assert!(carsi_seed_entries("a=1", "https://dl.acm.org/x").is_empty());
        assert!(carsi_seed_entries("", "https://dl.acm.org/x").is_empty());
    }

    #[test]
    fn detects_auth_cookie_markers() {
        assert!(has_institutional_auth_cookie(
            "_shibsession_abc=xyz; other=1"
        ));
        assert!(has_institutional_auth_cookie("sd_remoteaccess=1"));
        assert!(has_institutional_auth_cookie("xpluserinfo=inst%3Dfoo"));
        assert!(!has_institutional_auth_cookie("_ga=GA1.2.3"));
        // Anonymous load-balancer / machine cookies and empty placeholders are
        // not a sign-in (IEEE WLSESSION, Springer sim-inst-token="").
        assert!(!has_institutional_auth_cookie(
            "WLSESSION=117666314.47873.0000"
        ));
        assert!(!has_institutional_auth_cookie("sim-inst-token=\"\""));
        assert!(!has_institutional_auth_cookie("idp_session=abc; MAID=123"));
    }

    #[test]
    fn cookie_for_url_merges_parent_domain_session() {
        // ScienceDirect keeps the session on .sciencedirect.com while a stray
        // host-only cookie sits on www.sciencedirect.com; both must ride along.
        let map = r#"{"sciencedirect.com":"sd_access=tok; SD_REMOTEACCESS=ra","www.sciencedirect.com":"amzn_consent=1"}"#;
        let header = cookie_for_url(
            map,
            "https://www.sciencedirect.com/science/article/pii/S1/pdfft",
        );
        assert!(header.contains("sd_access=tok"));
        assert!(header.contains("SD_REMOTEACCESS=ra"));
        assert!(header.contains("amzn_consent=1"));
        // IEEE institutional identity lives on the parent ieee.org domain.
        let ieee = r#"{"ieee.org":"xpluserinfo=inst","ieeexplore.ieee.org":"ERIGHTS=rights"}"#;
        let header = cookie_for_url(ieee, "https://ieeexplore.ieee.org/stamp/stamp.jsp");
        assert!(header.contains("xpluserinfo=inst"));
        assert!(header.contains("ERIGHTS=rights"));
    }

    #[test]
    fn cookie_for_url_specific_host_overrides_parent_on_clash() {
        let map = r#"{"example.com":"a=parent; b=2","www.example.com":"a=host"}"#;
        let header = cookie_for_url(map, "https://www.example.com/x");
        assert!(header.contains("a=host"));
        assert!(!header.contains("a=parent"));
        assert!(header.contains("b=2"));
    }

    #[test]
    fn completes_only_on_server_side_session_landings() {
        assert!(!completes_on_publisher_landing(
            "https://ds.carsi.edu.cn/discovery"
        ));
        assert!(!completes_on_publisher_landing(
            "https://idp.example.edu/idp/profile/SAML2/Redirect/SSO"
        ));
        assert!(completes_on_publisher_landing(
            "https://dl.acm.org/doi/10.1145/2786805.2786814"
        ));
        assert!(completes_on_publisher_landing("https://dl.acm.org/"));
        // ScienceDirect confirms once OAuth2 finishes redirecting past
        // `/user/identity/landing` onto the real publisher page.
        assert!(completes_on_publisher_landing(
            "https://www.sciencedirect.com/"
        ));
        assert!(!completes_on_publisher_landing(
            "https://www.sciencedirect.com/user/identity/landing"
        ));
        assert!(!completes_on_publisher_landing(
            "https://www.sciencedirect.com/user/institution/login"
        ));
        // Publishers whose session shows up as a cookie marker must not close
        // on the page alone.
        assert!(!completes_on_publisher_landing(
            "https://link.springer.com/article/10.1007/s10515-023-00407-8"
        ));
    }

    #[test]
    fn publisher_host_check_ignores_path() {
        // A publisher's own login-ish entry is still the publisher, not an IdP
        // hop; Springer's WAYF lives on a separate springernature.com host.
        assert!(is_carsi_publisher_host(
            "https://ieeexplore.ieee.org/Xplore/home.jsp"
        ));
        assert!(is_carsi_publisher_host(
            "https://www.sciencedirect.com/user/institution/login"
        ));
        assert!(is_carsi_publisher_host("https://link.springer.com/"));
        assert!(!is_carsi_publisher_host(
            "https://wayf.springernature.com/?redirect_uri=https%3A%2F%2Flink.springer.com%2F"
        ));
        assert!(!is_carsi_publisher_host(
            "https://idp.example.edu/idp/shibboleth"
        ));
    }

    #[test]
    fn seed_domain_prefixes_parent_domains_for_subdomain_matching() {
        assert_eq!(
            carsi_seed_domain("sciencedirect.com", "www.sciencedirect.com"),
            ".sciencedirect.com"
        );
        assert_eq!(
            carsi_seed_domain(".ieee.org", "ieeexplore.ieee.org"),
            ".ieee.org"
        );
        assert_eq!(carsi_seed_domain("acm.org", "dl.acm.org"), ".acm.org");
        assert_eq!(carsi_seed_domain("dl.acm.org", "dl.acm.org"), "dl.acm.org");
        assert_eq!(carsi_seed_domain(".dl.acm.org", "dl.acm.org"), "dl.acm.org");
    }

    #[test]
    fn recognizes_publisher_sso_entries_and_pingfederate_hop() {
        // ScienceDirect's institutional entry redirects to PingFederate, whose
        // host and path carry none of the usual `idp.` / `login.` markers.
        assert!(is_sso_or_wayf_url(
            "https://id.elsevier.com/as/authorization.oauth2?authType=SINGLE_SIGN_IN"
        ));
        assert!(is_sso_or_wayf_url("https://id.elsevier.com/as/resume"));
        assert!(is_sso_or_wayf_url(
            "https://my.openathens.net/auth?entityID=foo"
        ));
        assert!(!completes_on_publisher_landing(
            "https://id.elsevier.com/as/authorization.oauth2?authType=SINGLE_SIGN_IN"
        ));
        // The ScienceDirect entry path looks login-ish but stays on the
        // publisher host, so it must not count as an off-publisher hop.
        let sd_entry = "https://www.sciencedirect.com/user/institution/login";
        assert!(is_sso_or_wayf_url(sd_entry));
        assert!(is_carsi_publisher_host(sd_entry));
        assert!(!completes_on_publisher_landing(sd_entry));
        assert!(is_sso_or_wayf_url(
            "https://wayf.springernature.com/?redirect_uri=https%3A%2F%2Flink.springer.com%2F"
        ));
    }
}
