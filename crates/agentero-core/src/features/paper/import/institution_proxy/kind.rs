//! Gateway kinds, the process-wide active configuration, and the shared
//! `settings.json` slice used by the desktop Host and headless CLI.

use super::carsi::{carsi_configured_hosts, is_carsi_sso_prefix};
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// Environment variable overrides for headless / CLI / server institutional access.
pub const ENV_PROXY_PREFIX: &str = "AGENTERO_INSTITUTION_PROXY_PREFIX";
pub const ENV_PROXY_TYPE: &str = "AGENTERO_INSTITUTION_PROXY_TYPE";
pub const ENV_PROXY_COOKIE: &str = "AGENTERO_INSTITUTION_PROXY_COOKIE";

/// Gateway flavour of the configured institution proxy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstitutionProxyKind {
    /// No gateway: direct connection. On campus networks the institution IP
    /// itself carries the subscription, so this needs zero configuration.
    Direct,
    /// Standard EZProxy query passthrough (`/login?url={encoded target}`).
    EzProxy,
    /// wengine WebVPN path rewriting (`/https/{encrypted-host}/{path}`), used
    /// by several CN universities (ZJU etc.). Hosts are AES-128-CFB encrypted
    /// with the fixed public `wrdvpnisthebest!` key and prefixed with the IV.
    Wengine,
    /// Astraeus-style subdomain mapping: the target host and port become a
    /// dedicated gateway subdomain (`{host with dots as dashes}-{port}`).
    /// The first hop normally redirects through the gateway to mint a
    /// per-subdomain token, so the saved gateway cookie must ride along on
    /// redirects as well.
    Subdomain,
    /// CARSI federated Shibboleth SSO on the publisher itself
    /// (`dl.acm.org`, `ieeexplore.ieee.org`, `link.springer.com`,
    /// `www.sciencedirect.com`, `onlinelibrary.wiley.com`, `www.nature.com`).
    /// No URL rewrite: requests hit the publisher with a per-host session
    /// cookie captured from the login WebView.
    Carsi,
    /// Classify the entered prefix first (gateway fingerprint + rewrite
    /// probe), then use the detected kind. Lets custom gateways work without
    /// the user knowing the vendor.
    Auto,
}

impl InstitutionProxyKind {
    pub fn from_setting(s: &str) -> Self {
        if s.eq_ignore_ascii_case("wengine") {
            Self::Wengine
        } else if s.eq_ignore_ascii_case("subdomain") {
            Self::Subdomain
        } else if s.eq_ignore_ascii_case("carsi") {
            Self::Carsi
        } else if s.eq_ignore_ascii_case("ezproxy") {
            Self::EzProxy
        } else {
            Self::Auto
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::EzProxy => "ezproxy",
            Self::Wengine => "wengine",
            Self::Subdomain => "subdomain",
            Self::Carsi => "carsi",
            Self::Auto => "auto",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct InstitutionProxyConf {
    pub(crate) kind: InstitutionProxyKind,
    pub(crate) prefix: String,
    pub(crate) cookie: String,
}

impl InstitutionProxyConf {
    pub(crate) fn direct() -> Self {
        Self {
            kind: InstitutionProxyKind::Direct,
            prefix: String::new(),
            cookie: String::new(),
        }
    }
}

/// Non-secret summary of the active institution proxy configuration (safe for
/// `agentero doctor`, logs, and CLI diagnostics — never exposes cookie values).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstitutionProxyStatus {
    pub configured: bool,
    pub kind: &'static str,
    pub prefix: String,
    pub has_cookie: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub carsi_hosts: Vec<String>,
}

/// Active institution proxy credentials for paywalled PDF fallback.
///
/// Set by the host when settings load or change (`set_institution_proxy`);
/// read per request by the download fallback chain. An empty prefix disables
/// the layer — except in `Carsi` mode where a non-empty per-host cookie map
/// activates direct publisher authentication without a gateway prefix.
static INSTITUTION_PROXY: Mutex<Option<InstitutionProxyConf>> = Mutex::new(None);

/// Update the process-wide institution proxy (kind + prefix + session cookie).
/// An empty prefix disables the fallback layer unless `kind == Carsi` and a
/// non-empty publisher cookie map is provided. For EZProxy a bare origin (no
/// query part) gets the `/login?url=` convention appended; the other kinds
/// keep the bare gateway origin.
pub fn set_institution_proxy(kind: InstitutionProxyKind, prefix: &str, cookie: &str) {
    let mut prefix = prefix.trim().trim_end_matches('/').to_string();
    if kind == InstitutionProxyKind::EzProxy && !prefix.is_empty() && !prefix.contains('?') {
        prefix.push_str("/login?url=");
    }
    // Header values reject control characters; pasted cookies often carry
    // stray CR/LF/TAB from terminals or chat windows.
    let cookie: String = cookie
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\t'))
        .collect();
    let active = !prefix.is_empty() || (kind == InstitutionProxyKind::Carsi && !cookie.is_empty());
    let value = if !active {
        None
    } else {
        Some(InstitutionProxyConf {
            kind,
            prefix,
            cookie,
        })
    };
    if let Ok(mut guard) = INSTITUTION_PROXY.lock() {
        *guard = value;
    }
}

pub(crate) fn institution_proxy() -> Option<InstitutionProxyConf> {
    INSTITUTION_PROXY.lock().ok().and_then(|g| g.clone())
}

/// True when an institution proxy (any non-`Direct` kind with a prefix or
/// active CARSI cookie map) is active in this process. Used by the download
/// chain to tell a paywalled failure apart from "campus access was never
/// configured" (#1401).
pub fn is_configured() -> bool {
    institution_proxy()
        .map(|conf| conf.kind != InstitutionProxyKind::Direct)
        .unwrap_or(false)
}

/// Non-secret status snapshot of the active institution proxy configuration.
pub fn status_summary() -> InstitutionProxyStatus {
    match institution_proxy() {
        Some(conf) if conf.kind != InstitutionProxyKind::Direct => {
            let carsi_hosts = if conf.kind == InstitutionProxyKind::Carsi {
                carsi_configured_hosts(&conf.cookie)
            } else {
                Vec::new()
            };
            InstitutionProxyStatus {
                configured: true,
                kind: conf.kind.as_str(),
                prefix: conf.prefix,
                has_cookie: !conf.cookie.trim().is_empty(),
                carsi_hosts,
            }
        }
        _ => InstitutionProxyStatus {
            configured: false,
            kind: InstitutionProxyKind::Direct.as_str(),
            prefix: String::new(),
            has_cookie: false,
            carsi_hosts: Vec::new(),
        },
    }
}

/// Institution-proxy fields as stored in the shared
/// `$XDG_CONFIG_HOME/agentero/settings.json` (camelCase). Mirrors
/// `AppSettings`'s per-bucket `institutionProxyCookies` map so headless CLI
/// runs always pick up the same active credential as the desktop store.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstitutionProxySettings {
    #[serde(default)]
    institution_proxy_prefix: String,
    #[serde(default)]
    institution_proxy_cookie: String,
    #[serde(default)]
    institution_proxy_cookies: BTreeMap<String, String>,
    #[serde(default)]
    institution_proxy_type: String,
}

fn is_mask_only(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.chars().all(|c| c == '*')
}

fn bucket_key(kind: InstitutionProxyKind, prefix: &str) -> Option<String> {
    if kind == InstitutionProxyKind::Carsi {
        return Some("carsi".to_string());
    }
    let norm = prefix.trim().trim_end_matches('/');
    (!norm.is_empty()).then(|| norm.to_string())
}

fn normalize_bucket_key(raw: &str) -> String {
    let norm = raw.trim().trim_end_matches('/');
    if norm.is_empty() {
        return String::new();
    }
    if norm.eq_ignore_ascii_case("carsi") || is_carsi_sso_prefix(norm) {
        "carsi".to_string()
    } else {
        norm.to_string()
    }
}

/// Resolve `(kind, prefix, cookie)` from `settings.json` plus optional CLI
/// environment overrides (`AGENTERO_INSTITUTION_PROXY_*`). Pure so every
/// fallback path (legacy single cookie, `institutionProxyCookies` map, CARSI
/// with empty prefix, env override) is unit-testable without mutating globals.
fn resolve_institution_proxy_settings(
    raw_json: Option<&str>,
    env_type: Option<&str>,
    env_prefix: Option<&str>,
    env_cookie: Option<&str>,
) -> Option<(InstitutionProxyKind, String, String)> {
    let mut parsed = raw_json
        .and_then(|raw| serde_json::from_str::<InstitutionProxySettings>(raw).ok())
        .unwrap_or_default();

    let mut had_override = false;
    if let Some(p) = env_prefix.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.institution_proxy_prefix = p.to_string();
        had_override = true;
    }
    if let Some(t) = env_type.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.institution_proxy_type = t.to_string();
        had_override = true;
    }
    if let Some(c) = env_cookie.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.institution_proxy_cookie = c.to_string();
        had_override = true;
    }
    if raw_json.is_none() && !had_override {
        return None;
    }

    let prefix = parsed
        .institution_proxy_prefix
        .trim()
        .trim_end_matches('/')
        .to_string();
    let kind = {
        let explicit = InstitutionProxyKind::from_setting(&parsed.institution_proxy_type);
        if explicit == InstitutionProxyKind::Auto && is_carsi_sso_prefix(&prefix) {
            InstitutionProxyKind::Carsi
        } else {
            explicit
        }
    };

    let direct_cookie = parsed.institution_proxy_cookie.trim();
    let cookie = if !direct_cookie.is_empty() && !is_mask_only(direct_cookie) {
        direct_cookie.to_string()
    } else if let Some(target_bucket) = bucket_key(kind, &prefix) {
        parsed
            .institution_proxy_cookies
            .iter()
            .find(|(k, v)| {
                normalize_bucket_key(k) == target_bucket && !v.trim().is_empty() && !is_mask_only(v)
            })
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };

    Some((kind, prefix, cookie))
}

/// Load the institution proxy (EZProxy / WebVPN / Subdomain / CARSI) from the
/// shared `settings.json` plus optional `AGENTERO_INSTITUTION_PROXY_*` env
/// overrides into this process. Missing, unreadable, or malformed settings
/// leave the unauthenticated direct default unless env overrides are set.
pub fn load_institution_proxy_from_settings() -> bool {
    let raw = std::fs::read_to_string(crate::paths::settings_path()).ok();
    let env_type = std::env::var(ENV_PROXY_TYPE).ok();
    let env_prefix = std::env::var(ENV_PROXY_PREFIX).ok();
    let env_cookie = std::env::var(ENV_PROXY_COOKIE).ok();
    let Some((kind, prefix, cookie)) = resolve_institution_proxy_settings(
        raw.as_deref(),
        env_type.as_deref(),
        env_prefix.as_deref(),
        env_cookie.as_deref(),
    ) else {
        return false;
    };
    set_institution_proxy(kind, &prefix, &cookie);
    institution_proxy().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_cookie_from_bucket_map_when_single_field_empty() {
        let raw = r#"{
            "institutionProxyType": "wengine",
            "institutionProxyPrefix": "https://webvpn.zju.edu.cn/",
            "institutionProxyCookie": "",
            "institutionProxyCookies": {
                "https://webvpn.zju.edu.cn": "wengine_vpn_ticket=abc123"
            }
        }"#;
        let (kind, prefix, cookie) =
            resolve_institution_proxy_settings(Some(raw), None, None, None).unwrap();
        assert_eq!(kind, InstitutionProxyKind::Wengine);
        assert_eq!(prefix, "https://webvpn.zju.edu.cn");
        assert_eq!(cookie, "wengine_vpn_ticket=abc123");
    }

    #[test]
    fn resolves_carsi_bucket_even_with_empty_prefix() {
        let raw = r#"{
            "institutionProxyType": "carsi",
            "institutionProxyPrefix": "",
            "institutionProxyCookie": "",
            "institutionProxyCookies": {
                "carsi": "{\"dl.acm.org\":\"acm=ok\"}"
            }
        }"#;
        let (kind, prefix, cookie) =
            resolve_institution_proxy_settings(Some(raw), None, None, None).unwrap();
        assert_eq!(kind, InstitutionProxyKind::Carsi);
        assert_eq!(prefix, "");
        assert_eq!(cookie, r#"{"dl.acm.org":"acm=ok"}"#);
    }

    #[test]
    fn env_overrides_work_without_settings_file() {
        let (kind, prefix, cookie) = resolve_institution_proxy_settings(
            None,
            Some("ezproxy"),
            Some("https://ezproxy.example.edu"),
            Some("ezproxy=token"),
        )
        .unwrap();
        assert_eq!(kind, InstitutionProxyKind::EzProxy);
        assert_eq!(prefix, "https://ezproxy.example.edu");
        assert_eq!(cookie, "ezproxy=token");
    }
}
