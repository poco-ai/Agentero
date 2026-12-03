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

/// Direct publisher PDF URLs derived from a DOI so CARSI requests hit the
/// publisher host without a `doi.org` cross-origin redirect (which strips
/// `Cookie` headers in HTTP clients).
pub fn publisher_direct_pdf_targets(doi: &str) -> Vec<String> {
    let d = doi.trim();
    let lower = d.to_ascii_lowercase();
    let mut out = Vec::new();
    if lower.starts_with("10.1145/") {
        out.push(format!("https://dl.acm.org/doi/pdf/{d}"));
    } else if lower.starts_with("10.1007/") {
        out.push(format!("https://link.springer.com/content/pdf/{d}.pdf"));
    } else if let Some(suffix) = d.split_once("10.1038/").map(|(_, s)| s) {
        if !suffix.is_empty() {
            out.push(format!("https://www.nature.com/articles/{suffix}.pdf"));
        }
    } else if lower.starts_with("10.1002/") {
        out.push(format!(
            "https://onlinelibrary.wiley.com/doi/pdfdirect/{d}?download=true"
        ));
    }
    out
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
    } else if lower.starts_with("10.1007/") {
        vec!["https://link.springer.com"]
    } else if lower.starts_with("10.1038/") {
        vec!["https://www.nature.com"]
    } else if lower.starts_with("10.1002/") {
        vec!["https://onlinelibrary.wiley.com"]
    } else if lower.starts_with("10.1109/") {
        vec!["https://ieeexplore.ieee.org"]
    } else if lower.starts_with("10.1016/") {
        vec![
            "https://www.sciencedirect.com",
            "https://linkinghub.elsevier.com",
        ]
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
/// verbatim; JSON host maps match the exact hostname first, then a parent
/// domain suffix, then the `"*"` fallback.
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
    if !host.is_empty() {
        if let Some(exact) = map.get(&host) {
            return exact.clone();
        }
        for (k, v) in &map {
            if k == "*" {
                continue;
            }
            let kl = k.to_ascii_lowercase();
            if host.ends_with(&format!(".{kl}")) || kl.ends_with(&format!(".{host}")) {
                return v.clone();
            }
        }
    }
    map.get("*").cloned().unwrap_or_default()
}

/// True when a captured cookie header carries an institutional session marker.
pub fn has_institutional_auth_cookie(cookie_header: &str) -> bool {
    let lower = cookie_header.to_ascii_lowercase();
    [
        "_shibsession_",
        "shibstate",
        "erights=",
        "wlsession=",
        "sim-inst-token=",
        "idp_session=",
        "sd_remoteaccess=",
        "sns_session=",
        "maid=",
        "i2kbrck=",
        "almighty=",
        "athens",
        "wengine_vpn_ticket",
        "ezproxy",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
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
        || path.contains("/idp/")
        || path.contains("/cas/")
        || path.contains("/login")
        || query.contains("wayf")
}

/// Landing on a publisher page (no SSO hop) after the login window navigated.
pub fn is_authenticated_publisher_landing(raw: &str) -> bool {
    if is_sso_or_wayf_url(raw) {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    CARSI_PUBLISHER_HOSTS
        .iter()
        .any(|pub_host| host == *pub_host || host.ends_with(&format!(".{pub_host}")))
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
    fn detects_auth_cookie_markers() {
        assert!(has_institutional_auth_cookie(
            "_shibsession_abc=xyz; other=1"
        ));
        assert!(has_institutional_auth_cookie("sd_remoteaccess=1"));
        assert!(!has_institutional_auth_cookie("_ga=GA1.2.3"));
    }

    #[test]
    fn distinguishes_sso_hops_from_publisher_landings() {
        assert!(!is_authenticated_publisher_landing(
            "https://ds.carsi.edu.cn/discovery"
        ));
        assert!(!is_authenticated_publisher_landing(
            "https://idp.example.edu/idp/profile/SAML2/Redirect/SSO"
        ));
        assert!(is_authenticated_publisher_landing(
            "https://dl.acm.org/doi/10.1145/2786805.2786814"
        ));
        assert!(is_authenticated_publisher_landing(
            "https://link.springer.com/article/10.1007/s10515-023-00407-8"
        ));
    }
}
