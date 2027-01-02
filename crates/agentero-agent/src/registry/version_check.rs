//! Detect whether a catalog Agent CLI has a newer silent-update target.
//!
//! Used by Settings to show the Upgrade button only when a newer version is
//! known — not merely because the binary is installed. Network checks stay out
//! of synchronous `scan_catalog` (Doctor / chat switcher also call that path).

use crate::models::CatalogScanResponse;
use crate::registry::discovery::resolve_command;
use crate::registry::templates::template_info;
use agentero_core::process::ProcessSpec;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const NPM_VERSION_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const NPM_VIEW_TIMEOUT: Duration = Duration::from_secs(15);

struct NpmVersionCache {
    entries: HashMap<String, (Instant, String)>,
}

fn npm_version_cache() -> &'static Mutex<NpmVersionCache> {
    static CACHE: OnceLock<Mutex<NpmVersionCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(NpmVersionCache {
            entries: HashMap::new(),
        })
    })
}

/// npm package that silent lifecycle updates toward for a catalog template.
pub fn npm_package_for_template(template_id: &str) -> Option<&'static str> {
    match template_id {
        "opencode" => Some("@opencode/cli"),
        "claude-acp" => Some("@anthropic-ai/claude-code"),
        "codex-acp" => Some("@openai/codex"),
        "pi" => Some("@earendil-works/pi-coding-agent"),
        "grok-build" => Some("@xai-official/grok"),
        "qodercli" => Some("@qoder-ai/qodercli"),
        "qoder-cn" => Some("@qodercn-ai/qoderclicn"),
        "dsh" => Some("@deepseek-ai/dsh"),
        "kimi-code" => Some("@moonshot-ai/kimi-code"),
        "zcode" => Some("zcode-acp-server"),
        "minimax-code" => Some("@minimax-ai/code"),
        "mimo-code" => Some("mimocode"),
        "codebuddy" => Some("@tencent-ai/codebuddy-code"),
        _ => None,
    }
}

/// Enrich installed lifecycle rows with version / update-available fields.
/// Rows that cannot be compared keep `update_available` unset (UI hides Upgrade).
pub fn enrich_catalog_updates(
    scan: &mut CatalogScanResponse,
    proxy_enabled: bool,
    proxy_url: &str,
) {
    for entry in &mut scan.entries {
        entry.installed_version = None;
        entry.latest_version = None;
        entry.update_available = None;

        if !entry.can_install || !entry.binary_available {
            continue;
        }

        let Some(installed) = read_installed_version(&entry.template_id) else {
            continue;
        };

        let latest = latest_version_for_template(&entry.template_id, proxy_enabled, proxy_url);
        (
            entry.installed_version,
            entry.latest_version,
            entry.update_available,
        ) = version_check_fields(installed, latest);
    }
}

/// Version fields for one catalog row: the installed version always, plus the
/// newest silent-update target and its newer-than comparison once a target is
/// known (an unknown target leaves Upgrade hidden).
fn version_check_fields(
    installed: String,
    latest: Option<String>,
) -> (Option<String>, Option<String>, Option<bool>) {
    match latest {
        Some(latest) => {
            let update_available = is_newer(&latest, &installed);
            (Some(installed), Some(latest), Some(update_available))
        }
        None => (Some(installed), None, None),
    }
}

/// Newest version the silent updater can reach for a template. npm-based
/// agents use the package dist-tag; Antigravity (official-installer only, updated
/// through `agy update`) has no npm source, so its Upgrade button stays hidden.
fn latest_version_for_template(
    template_id: &str,
    proxy_enabled: bool,
    proxy_url: &str,
) -> Option<String> {
    npm_package_for_template(template_id)
        .and_then(|pkg| npm_view_version(pkg, proxy_enabled, proxy_url))
}

fn read_installed_version(template_id: &str) -> Option<String> {
    let info = template_info(template_id)?;
    let detect = info
        .detect_command
        .as_deref()
        .unwrap_or(info.command.as_str());
    let path = resolve_command(detect)?;
    read_version_from_executable_with_timeout(&path, VERSION_PROBE_TIMEOUT)
}

fn read_version_from_executable_with_timeout(path: &Path, timeout: Duration) -> Option<String> {
    let output = ProcessSpec::new(path)
        .arg("--version")
        .in_agent_scratch_dir()
        .timeout(timeout)
        .run_output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let line = text
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    extract_version_token(line).map(|v| normalize_version(&v).to_string())
}

fn npm_view_version(package: &str, proxy_enabled: bool, proxy_url: &str) -> Option<String> {
    if let Some(cached) = cached_npm_version(package) {
        return Some(cached);
    }
    let npm = resolve_command("npm")?;
    let spec = apply_proxy_env(
        ProcessSpec::new(npm)
            .args(["view", package, "version"])
            .in_agent_scratch_dir()
            .timeout(NPM_VIEW_TIMEOUT),
        proxy_enabled,
        proxy_url,
    );
    let output = spec.run_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let version = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| normalize_version(line).to_string())?;
    if version.is_empty() {
        return None;
    }
    store_npm_version(package, version.clone());
    Some(version)
}

fn cached_npm_version(package: &str) -> Option<String> {
    let Ok(cache) = npm_version_cache().lock() else {
        return None;
    };
    let (at, version) = cache.entries.get(package)?;
    if at.elapsed() > NPM_VERSION_CACHE_TTL {
        return None;
    }
    Some(version.clone())
}

fn store_npm_version(package: &str, version: String) {
    if let Ok(mut cache) = npm_version_cache().lock() {
        cache
            .entries
            .insert(package.to_string(), (Instant::now(), version));
    }
}

fn apply_proxy_env(mut spec: ProcessSpec, proxy_enabled: bool, proxy_url: &str) -> ProcessSpec {
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
        spec = spec.env_remove(key).env_remove(key.to_ascii_lowercase());
    }
    if proxy_enabled {
        let proxy_url = proxy_url.trim();
        if !proxy_url.is_empty() {
            for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
                spec = spec.env(key, proxy_url);
            }
        }
    }
    spec
}

/// Strip a leading `v` for comparison / display.
pub fn normalize_version(raw: &str) -> &str {
    raw.trim().trim_start_matches(['v', 'V'])
}

/// Pull a semver-ish token from a `--version` banner line.
pub fn extract_version_token(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Prefer the last whitespace token that starts with a digit (optionally after v).
    let from_tokens = trimmed.split_whitespace().rev().find_map(|token| {
        let candidate = token
            .trim_matches(|c: char| matches!(c, ',' | ';' | ')' | '(' | '[' | ']' | '"' | '\''));
        let stripped = candidate.trim_start_matches(['v', 'V']);
        if stripped.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            Some(stripped.to_string())
        } else {
            None
        }
    });
    if from_tokens.is_some() {
        return from_tokens;
    }
    // Fallback: first digit run in the line (e.g. `version:1.2.3`).
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'-' | b'+'))
            {
                i += 1;
            }
            let token = &trimmed[start..i];
            if token.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(token.to_string());
            }
        } else {
            i += 1;
        }
    }
    None
}

/// True when `candidate` is strictly newer than `installed`.
pub fn is_newer(candidate: &str, installed: &str) -> bool {
    let a = normalize_version(candidate);
    let b = normalize_version(installed);
    if a == b {
        return false;
    }
    match (parse_version(a), parse_version(b)) {
        (Some(candidate), Some(installed)) => candidate.cmp_precedence(&installed).is_gt(),
        _ => a != b,
    }
}

/// CLI banners sometimes use abbreviated releases (`1` / `1.2`). Expand only
/// numeric release components; opaque banners keep the existing inequality
/// fallback, while full SemVer precedence is owned by the semver crate.
fn parse_version(raw: &str) -> Option<semver::Version> {
    if let Ok(version) = semver::Version::parse(raw) {
        return Some(version);
    }
    let parts: Vec<_> = raw.split('.').collect();
    if !(1..=2).contains(&parts.len())
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let expanded = format!("{raw}{}", ".0".repeat(3 - parts.len()));
    semver::Version::parse(&expanded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_package_map_covers_lifecycle_npm_templates() {
        assert_eq!(npm_package_for_template("opencode"), Some("@opencode/cli"));
        assert_eq!(
            npm_package_for_template("claude-acp"),
            Some("@anthropic-ai/claude-code")
        );
        assert_eq!(npm_package_for_template("dsh"), Some("@deepseek-ai/dsh"));
        assert_eq!(
            npm_package_for_template("qodercli"),
            Some("@qoder-ai/qodercli")
        );
        assert_eq!(
            npm_package_for_template("qoder-cn"),
            Some("@qodercn-ai/qoderclicn")
        );
        assert_eq!(
            npm_package_for_template("minimax-code"),
            Some("@minimax-ai/code")
        );
        assert_eq!(npm_package_for_template("mimo-code"), Some("mimocode"));
        assert_eq!(
            npm_package_for_template("codebuddy"),
            Some("@tencent-ai/codebuddy-code")
        );
    }

    #[test]
    fn version_check_fields_flag_only_a_newer_target() {
        // Registry moved ahead → Upgrade shows.
        let (installed, latest, update) =
            version_check_fields("1.0.0".to_string(), Some("1.1.0".to_string()));
        assert_eq!(installed.as_deref(), Some("1.0.0"));
        assert_eq!(latest.as_deref(), Some("1.1.0"));
        assert_eq!(update, Some(true));

        // Registry still on the installed release → nothing to upgrade.
        let (_, _, update) = version_check_fields("1.1.0".to_string(), Some("1.1.0".to_string()));
        assert_eq!(update, Some(false));

        // No target (offline / no npm package): installed version only.
        let (installed, latest, update) = version_check_fields("1.0.0".to_string(), None);
        assert_eq!(installed.as_deref(), Some("1.0.0"));
        assert_eq!(latest, None);
        assert_eq!(update, None);
    }

    #[test]
    fn antigravity_has_no_npm_target() {
        assert_eq!(npm_package_for_template("antigravity-acp"), None);
        assert!(latest_version_for_template("antigravity-acp", false, "").is_none());
    }

    #[test]
    fn stepcode_has_no_npm_target() {
        assert_eq!(npm_package_for_template("stepcode"), None);
        assert!(latest_version_for_template("stepcode", false, "").is_none());
    }

    #[test]
    fn extract_version_from_common_banners() {
        assert_eq!(
            extract_version_token("opencode 1.2.3").as_deref(),
            Some("1.2.3")
        );
        assert_eq!(
            extract_version_token("claude-code/v2.0.1").as_deref(),
            Some("2.0.1")
        );
        assert_eq!(
            extract_version_token("pi v0.84.1 — coding agent").as_deref(),
            Some("0.84.1")
        );
        assert_eq!(extract_version_token("not a version"), None);
    }

    #[test]
    fn is_newer_semver_and_prerelease() {
        assert!(is_newer("1.2.4", "1.2.3"));
        assert!(!is_newer("1.2.3", "1.2.3"));
        assert!(!is_newer("1.2.3", "1.2.4"));
        assert!(is_newer("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer("1.0.0-rc.1", "1.0.0"));
        assert!(is_newer("0.1.1-rc.3", "0.1.1-rc.2"));
        assert!(is_newer("v2.0.0", "2.0.0-beta"));
        assert!(is_newer("1.0.0-beta.10", "1.0.0-beta.2"));
        assert!(!is_newer("1.0.0-beta.2", "1.0.0-beta.10"));
        assert!(is_newer("1.0.0-beta.a", "1.0.0-beta.10"));
        assert!(!is_newer("1.0.0+new", "1.0.0+old"));
        assert!(!is_newer("1.2", "1.2.0"));
        assert!(is_newer("2", "1.9.9"));
        assert!(parse_version("1.2.invalid").is_none());
        assert!(parse_version("1.2.3.4").is_none());
    }

    #[test]
    fn is_newer_falls_back_to_inequality_for_opaque_strings() {
        assert!(is_newer("abc", "xyz"));
        assert!(!is_newer("same", "same"));
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_times_out_on_hanging_binary() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("hang-cli");
        std::fs::write(&script, "#!/bin/sh\nsleep 60\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let version =
            read_version_from_executable_with_timeout(&script, Duration::from_millis(200));
        assert!(version.is_none());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "hanging version probe did not time out promptly: {:?}",
            started.elapsed()
        );
    }
}
