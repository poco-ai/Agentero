//! Application data directories following the [XDG Base Directory
//! Specification](https://specifications.freedesktop.org/basedir-spec/latest/).
//!
//! | Kind | Env | Default (Unix) | Contents |
//! |------|-----|----------------|----------|
//! | config | `$XDG_CONFIG_HOME` | `~/.config` | `agentero/settings.json`, `agents.json` |
//! | cache | `$XDG_CACHE_HOME` | `~/.cache` | remote work mirrors, PDF blobs |
//! | data | `$XDG_DATA_HOME` | `~/.local/share` | `usage.sqlite` (device-local activity), `feeds.sqlite` |
//! | state | `$XDG_STATE_HOME` | `~/.local/state` | reserved |
//!
//! On Windows and iOS, when XDG env vars are unset, falls back to the platform
//! dirs crate (Windows: `config` → `%APPDATA%`, `cache` → `%LOCALAPPDATA%`;
//! iOS: `Library/Application Support` / `Library/Caches` — the container root
//! itself is not writable, so `~/.config` would fail with EPERM).

use std::path::{Path, PathBuf};

/// Resolve XDG config home (`$XDG_CONFIG_HOME` or platform default).
pub fn xdg_config_home() -> PathBuf {
    if let Some(p) = env_dir("XDG_CONFIG_HOME") {
        return p;
    }
    #[cfg(any(windows, target_os = "ios"))]
    {
        dirs::config_dir().unwrap_or_else(|| PathBuf::from("."))
    }
    #[cfg(not(any(windows, target_os = "ios")))]
    {
        home_dir().join(".config")
    }
}

/// Resolve XDG cache home (`$XDG_CACHE_HOME` or platform default).
pub fn xdg_cache_home() -> PathBuf {
    if let Some(p) = env_dir("XDG_CACHE_HOME") {
        return p;
    }
    #[cfg(any(windows, target_os = "ios"))]
    {
        dirs::cache_dir().unwrap_or_else(|| PathBuf::from("."))
    }
    #[cfg(not(any(windows, target_os = "ios")))]
    {
        home_dir().join(".cache")
    }
}

/// `$XDG_CONFIG_HOME/agentero` (created on demand by callers).
pub fn agentero_config_dir() -> PathBuf {
    xdg_config_home().join("agentero")
}

/// Resolve XDG data home (`$XDG_DATA_HOME` or platform default).
pub fn xdg_data_home() -> PathBuf {
    if let Some(p) = env_dir("XDG_DATA_HOME") {
        return p;
    }
    #[cfg(any(windows, target_os = "ios"))]
    {
        dirs::data_dir().unwrap_or_else(|| PathBuf::from("."))
    }
    #[cfg(not(any(windows, target_os = "ios")))]
    {
        home_dir().join(".local").join("share")
    }
}

/// `$XDG_CACHE_HOME/agentero` (created on demand by callers).
pub fn agentero_cache_dir() -> PathBuf {
    xdg_cache_home().join("agentero")
}

/// `$XDG_DATA_HOME/agentero` (created on demand by callers).
pub fn agentero_data_dir() -> PathBuf {
    xdg_data_home().join("agentero")
}

/// Device-local activity log: `…/agentero/usage.sqlite`.
pub fn usage_db_path() -> PathBuf {
    agentero_data_dir().join("usage.sqlite")
}

/// Plaza feed subscriptions + item cache: `…/agentero/feeds.sqlite`.
pub fn feeds_db_path() -> PathBuf {
    agentero_data_dir().join("feeds.sqlite")
}

/// ONNX / other large assets: `$XDG_CACHE_HOME/agentero/models`.
pub fn agentero_models_dir() -> PathBuf {
    agentero_cache_dir().join("models")
}

/// Owned by the built-in ChatGPT tunnel supervisor:
/// `$XDG_CACHE_HOME/agentero/mcp-tunnel` (private `--profile-dir`, health url, log).
pub fn mcp_tunnel_dir() -> PathBuf {
    agentero_cache_dir().join("mcp-tunnel")
}

/// App settings file: `…/agentero/settings.json`.
pub fn settings_path() -> PathBuf {
    agentero_config_dir().join("settings.json")
}

/// Agent registry file: `…/agentero/agents.json`.
pub fn agents_path() -> PathBuf {
    agentero_config_dir().join("agents.json")
}

/// Long-lived desktop Bridge identity and paired-device registry.
pub fn bridge_config_dir() -> PathBuf {
    agentero_config_dir().join("bridge")
}

/// Device-local UI layout storage directory: `$XDG_DATA_HOME/agentero/layout`.
/// Kept outside user Vaults so Git / iCloud syncs stay free of UI geometry churn.
pub fn layout_dir() -> PathBuf {
    agentero_data_dir().join("layout")
}

/// Global chrome & panel geometry preferences: `…/agentero/layout/chrome.json`.
pub fn chrome_layout_path() -> PathBuf {
    layout_dir().join("chrome.json")
}

/// Per-vault workspace layout snapshots: `…/agentero/layout/workspaces`.
pub fn workspace_layouts_dir() -> PathBuf {
    layout_dir().join("workspaces")
}

/// Normalize a vault path into a canonical key for device-local layout lookup.
/// Normalizes backslashes to forward slashes and strips trailing separators
/// (preserving `"/"` for root).
pub fn normalize_vault_layout_key(vault_path: &str) -> String {
    let trimmed = vault_path.trim().replace('\\', "/");
    let stripped = trimmed.trim_end_matches('/');
    let key = if stripped.is_empty() && trimmed.starts_with('/') {
        "/".to_string()
    } else {
        stripped.to_string()
    };
    #[cfg(windows)]
    let key = {
        let mut key = key;
        key.make_ascii_lowercase();
        key
    };
    key
}

/// Deterministic filename stem (24-char SHA-256 hex prefix) for a vault's
/// device-local workspace layout snapshot.
pub fn workspace_layout_stem(vault_path: &str) -> String {
    use sha2::{Digest, Sha256};
    let key = normalize_vault_layout_key(vault_path);
    let digest = Sha256::digest(key.as_bytes());
    let encoded = hex::encode(digest);
    encoded[..24].to_string()
}

/// Per-vault workspace snapshot file: `…/agentero/layout/workspaces/<hash>.json`.
pub fn workspace_layout_path(vault_path: &str) -> PathBuf {
    workspace_layouts_dir().join(format!("{}.json", workspace_layout_stem(vault_path)))
}

/// Private working directory for a spawned ACP agent when no Vault is known
/// (initialize probe, warm before a Vault opens, history listing).
///
/// Never fall back to the process working directory: a macOS GUI app launched
/// by LaunchServices has `/` as its cwd, so an agent that inspects its process
/// cwd treats the whole filesystem as its workspace and enumerates `$HOME`.
/// That trips macOS TCC prompts for Music / Desktop / Downloads / iCloud Drive
/// / other apps' data (#570).
///
/// Created on demand; if the data dir is not writable, try an Agentero-only
/// subdirectory of the OS temp dir. If both locations fail, return an error
/// rather than use the process cwd or the whole temp directory.
pub fn agent_scratch_dir() -> std::io::Result<PathBuf> {
    agent_scratch_dir_in(&agentero_data_dir(), &std::env::temp_dir())
}

fn agent_scratch_dir_in(data_dir: &Path, temp_dir: &Path) -> std::io::Result<PathBuf> {
    let dir = data_dir.join("agent-cwd");
    match std::fs::create_dir_all(&dir) {
        Ok(()) => Ok(dir),
        Err(primary_error) => {
            let fallback = temp_dir.join("agentero").join("agent-cwd");
            std::fs::create_dir_all(&fallback).map_err(|fallback_error| {
                std::io::Error::new(
                    fallback_error.kind(),
                    format!(
                        "cannot create agent scratch directory at {} ({primary_error}) or {} ({fallback_error})",
                        dir.display(),
                        fallback.display(),
                    ),
                )
            })?;
            Ok(fallback)
        }
    }
}

/// Pre-XDG path used by older builds (`dirs::config_dir()/agentero`).
/// On Linux this often equals the XDG path; on macOS it was
/// `~/Library/Application Support/agentero`.
pub fn legacy_config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("agentero"))
}

/// If `target` is missing but a legacy file exists, copy it once (best-effort).
pub fn migrate_legacy_file(file_name: &str, target: &std::path::Path) {
    if target.exists() {
        return;
    }
    let Some(legacy_dir) = legacy_config_dir() else {
        return;
    };
    // Same directory as the new path — nothing to migrate.
    if legacy_dir == agentero_config_dir() {
        return;
    }
    let src = legacy_dir.join(file_name);
    if !src.is_file() {
        return;
    }
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match std::fs::copy(&src, target) {
        Ok(_) => {
            log::info!(
                target: "agentero::paths",
                "migrated {file_name} from {} → {}",
                src.display(),
                target.display()
            );
        }
        Err(e) => {
            log::warn!(
                target: "agentero::paths",
                "failed to migrate {file_name} from {}: {e}",
                src.display()
            );
        }
    }
}

fn env_dir(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Fallback home directory for XDG defaults. Only used where the `~/.config`
/// convention applies (not Windows/iOS), hence the cfg gate to avoid a
/// dead-code warning on those builds.
#[cfg(not(any(windows, target_os = "ios")))]
fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_dir_ends_with_agentero() {
        let p = agentero_config_dir();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("agentero"));
    }

    #[test]
    fn settings_and_agents_share_config_dir() {
        let settings = settings_path();
        let agents = agents_path();
        assert_eq!(settings.parent(), agents.parent());
    }

    #[test]
    fn cache_dir_ends_with_agentero() {
        let p = agentero_cache_dir();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("agentero"));
    }

    #[test]
    fn models_dir_under_cache() {
        let p = agentero_models_dir();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("models"));
        assert_eq!(p.parent(), Some(agentero_cache_dir().as_path()));
    }

    #[test]
    fn mcp_tunnel_dir_under_cache() {
        let p = mcp_tunnel_dir();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("mcp-tunnel"));
        assert_eq!(p.parent(), Some(agentero_cache_dir().as_path()));
    }

    #[test]
    fn data_dir_ends_with_agentero() {
        let p = agentero_data_dir();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("agentero"));
    }

    #[test]
    fn agent_scratch_dir_prefers_and_reuses_the_data_directory() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let temp_dir = root.path().join("temp");
        let expected = data_dir.join("agent-cwd");

        for _ in 0..2 {
            let cwd = agent_scratch_dir_in(&data_dir, &temp_dir).unwrap();
            assert_eq!(cwd, expected);
            assert!(cwd.is_dir());
        }
        assert!(!temp_dir.exists());
    }

    #[test]
    fn agent_scratch_fallback_stays_in_a_dedicated_subdirectory() {
        let root = tempfile::tempdir().unwrap();
        let blocked_data_dir = root.path().join("data-file");
        std::fs::write(&blocked_data_dir, b"not a directory").unwrap();
        let temp_dir = root.path().join("temp");
        std::fs::create_dir(&temp_dir).unwrap();

        let cwd = agent_scratch_dir_in(&blocked_data_dir, &temp_dir).unwrap();
        assert_eq!(cwd, temp_dir.join("agentero").join("agent-cwd"));
        assert!(cwd.is_dir());
    }

    #[test]
    fn agent_scratch_dir_errors_when_both_locations_are_unavailable() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data-file");
        let temp_dir = root.path().join("temp-file");
        std::fs::write(&data_dir, b"not a directory").unwrap();
        std::fs::write(&temp_dir, b"not a directory").unwrap();

        let error = agent_scratch_dir_in(&data_dir, &temp_dir).unwrap_err();
        let message = error.to_string();
        assert!(message.contains("cannot create agent scratch directory"));
        assert!(message.contains(&data_dir.join("agent-cwd").display().to_string()));
        assert!(message.contains(
            &temp_dir
                .join("agentero")
                .join("agent-cwd")
                .display()
                .to_string()
        ));
    }

    #[test]
    fn usage_db_under_data_dir() {
        let p = usage_db_path();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("usage.sqlite"));
        assert_eq!(p.parent(), Some(agentero_data_dir().as_path()));
    }

    #[test]
    fn feeds_db_under_data_dir() {
        let p = feeds_db_path();
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("feeds.sqlite"));
        assert_eq!(p.parent(), Some(agentero_data_dir().as_path()));
    }

    #[test]
    fn layout_paths_under_data_dir() {
        let dir = layout_dir();
        assert_eq!(dir.parent(), Some(agentero_data_dir().as_path()));
        assert_eq!(dir.file_name().and_then(|s| s.to_str()), Some("layout"));
        assert_eq!(chrome_layout_path(), dir.join("chrome.json"));
        assert_eq!(workspace_layouts_dir(), dir.join("workspaces"));
    }

    #[test]
    fn workspace_layout_key_normalizes_separators_and_trailing_slashes() {
        let expected = if cfg!(windows) {
            "/users/alice/vault"
        } else {
            "/Users/alice/Vault"
        };
        assert_eq!(normalize_vault_layout_key("/Users/alice/Vault/"), expected);
        assert_eq!(
            normalize_vault_layout_key("  /Users/alice/Vault/// "),
            expected
        );
        assert_eq!(normalize_vault_layout_key(r"\Users\alice\Vault\"), expected);
        assert_eq!(normalize_vault_layout_key("/"), "/");
        assert_eq!(
            workspace_layout_stem("/Users/alice/Vault"),
            workspace_layout_stem("/Users/alice/Vault/")
        );
        #[cfg(windows)]
        assert_eq!(
            workspace_layout_stem(r"C:\Users\Alice\Vault\"),
            workspace_layout_stem("c:/users/alice/vault")
        );
        assert_ne!(
            workspace_layout_stem("/Users/alice/VaultA"),
            workspace_layout_stem("/Users/alice/VaultB")
        );
        assert_eq!(workspace_layout_stem("/Users/alice/Vault").len(), 24);
    }
}
