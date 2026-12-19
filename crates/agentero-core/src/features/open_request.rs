//! Deep-link / second-instance vault open requests (tauri-free core).
//!
//! Paths to open arrive via:
//! 1. `agentero://open?path=…` deep link / second-instance argv
//! 2. **CLI request file** (`…/agentero/cli-open-request.json`) — reliable when
//!    deep-link is unregistered (dev) or a second GUI process would miss the
//!    window the user is looking at
//! 3. **Bare directory argv** — OS shell integrations (Finder Quick Action,
//!    Explorer context menu) pass the folder path directly
//!
//! The same request-file / `agentero://ui` deep-link plumbing also carries
//! generic workspace **UI actions** (`open-paper` / `open-path` / `open-window`
//! / `close-path`) as [`UiRequestPayload`] — the CLI-side of Herdr-like window
//! management.
//!
//! The desktop Host (`agentero_lib::features::open_request`) adds the Tauri
//! side: fs-scope extension, pending-request caching, event emit, and window
//! focus on top of these pure parsing/validation/request-file helpers.

use crate::error::AppError;
use crate::paths::agentero_config_dir;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const EVENT_VAULT_OPEN_REQUEST: &str = "vault:open-request";
/// Generic workspace UI action request (open paper / path / window, close path).
pub const EVENT_UI_REQUEST: &str = "ui:request";

pub const UI_ACTION_OPEN_PAPER: &str = "open-paper";
pub const UI_ACTION_OPEN_PATH: &str = "open-path";
pub const UI_ACTION_OPEN_WINDOW: &str = "open-window";
pub const UI_ACTION_CLOSE_PATH: &str = "close-path";
pub const UI_ACTION_SPLIT: &str = "split";

/// Dockview split directions accepted by [`UI_ACTION_SPLIT`].
pub const SPLIT_DIRECTIONS: &[&str] = &["left", "right", "above", "below", "within"];

/// Written by headless CLI; consumed by the running desktop Host.
const CLI_OPEN_REQUEST_FILE: &str = "cli-open-request.json";
/// CLI UI-action request file (`agentero paper open` / `agentero ui …`).
const CLI_UI_REQUEST_FILE: &str = "cli-ui-request.json";
/// Ignore stale requests older than this (seconds).
const CLI_OPEN_REQUEST_MAX_AGE_SECS: u64 = 120;

pub type PendingVaultOpen = PendingRequests<String>;
pub type PendingUiRequest = PendingRequests<UiRequestPayload>;

#[derive(specta::Type, Debug, Clone, Serialize)]
pub struct PendingDelivery<T> {
    pub id: String,
    pub payload: T,
}

struct Queued<T> {
    target: String,
    created: std::time::Instant,
    delivery: PendingDelivery<T>,
}

pub struct PendingRequests<T>(Mutex<std::collections::VecDeque<Queued<T>>>);

impl<T> Default for PendingRequests<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T: Clone> PendingRequests<T> {
    pub fn new() -> Self {
        Self::default()
    }

    fn active(&self) -> std::sync::MutexGuard<'_, std::collections::VecDeque<Queued<T>>> {
        let mut queue = self.0.lock().unwrap_or_else(|err| err.into_inner());
        queue.retain(|entry| entry.created.elapsed().as_secs() < CLI_OPEN_REQUEST_MAX_AGE_SECS);
        queue
    }

    pub fn push(&self, target: &str, payload: T, latest_only: bool) -> Result<(), AppError> {
        let mut queue = self.active();
        if latest_only {
            queue.retain(|entry| entry.target != target);
        }
        if queue.len() >= 64 {
            return Err(AppError::message("Too many pending workspace requests"));
        }
        queue.push_back(Queued {
            target: target.to_owned(),
            created: std::time::Instant::now(),
            delivery: PendingDelivery {
                id: uuid::Uuid::new_v4().to_string(),
                payload,
            },
        });
        Ok(())
    }

    // Unacknowledged requests survive a reload of the same window until expiry.
    pub fn next(&self, target: &str, ack: Option<&str>) -> Option<PendingDelivery<T>> {
        let mut queue = self.active();
        if let Some(id) = ack {
            queue.retain(|entry| entry.target != target || entry.delivery.id != id);
        }
        queue
            .iter()
            .find(|entry| entry.target == target)
            .map(|entry| entry.delivery.clone())
    }
}

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultOpenPayload {
    pub path: String,
}

/// One workspace UI action for the desktop App, dispatched by `action`.
///
/// `vault_path` is the absolute Vault root and `path` is the Vault-relative
/// target (paper folder, note, file). `window` selects a native child window.
/// Together these address a Dockview panel or window without the Host needing
/// to know the frontend's tab registry.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRequestPayload {
    /// `open-paper` | `open-path` | `open-window` | `close-path` | `split`.
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    /// `split` direction (`left` | `right` | `above` | `below` | `within`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    /// `split` reference panel (Vault-relative path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
}

impl UiRequestPayload {
    pub fn open_paper(vault_path: String, path: String) -> Self {
        Self::with_path(UI_ACTION_OPEN_PAPER, vault_path, path)
    }

    pub fn open_path(vault_path: String, path: String) -> Self {
        Self::with_path(UI_ACTION_OPEN_PATH, vault_path, path)
    }

    pub fn close_path(vault_path: String, path: String) -> Self {
        Self::with_path(UI_ACTION_CLOSE_PATH, vault_path, path)
    }

    pub fn open_window(window: String, section: Option<String>) -> Self {
        Self {
            action: UI_ACTION_OPEN_WINDOW.into(),
            vault_path: None,
            path: None,
            window: Some(window),
            section,
            direction: None,
            reference: None,
        }
    }

    pub fn split(
        vault_path: String,
        path: Option<String>,
        reference: Option<String>,
        direction: Option<String>,
    ) -> Self {
        Self {
            action: UI_ACTION_SPLIT.into(),
            vault_path: Some(vault_path),
            path,
            window: None,
            section: None,
            direction,
            reference,
        }
    }

    fn with_path(action: &str, vault_path: String, path: String) -> Self {
        Self {
            action: action.into(),
            vault_path: Some(vault_path),
            path: Some(path),
            window: None,
            section: None,
            direction: None,
            reference: None,
        }
    }
}

/// Validate + canonicalize a UI request (absolute Vault dir, Vault-relative path).
pub fn validate_ui_request(mut req: UiRequestPayload) -> Result<UiRequestPayload, AppError> {
    match req.action.as_str() {
        UI_ACTION_OPEN_PAPER | UI_ACTION_OPEN_PATH | UI_ACTION_CLOSE_PATH => {
            let vault = req
                .vault_path
                .take()
                .ok_or_else(|| AppError::message("vault path is required"))?;
            let canonical = validate_open_dir(Path::new(&vault))?;
            let path = normalize_vault_rel(req.path.as_deref().unwrap_or(""))?;
            req.vault_path = Some(canonical.to_string_lossy().into_owned());
            req.path = Some(path);
            Ok(req)
        }
        UI_ACTION_OPEN_WINDOW => {
            let window = req
                .window
                .take()
                .map(|w| w.trim().to_string())
                .filter(|w| !w.is_empty())
                .ok_or_else(|| AppError::message("window is required"))?;
            req.window = Some(window);
            req.section = req
                .section
                .take()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Ok(req)
        }
        UI_ACTION_SPLIT => {
            let vault = req
                .vault_path
                .take()
                .ok_or_else(|| AppError::message("vault path is required"))?;
            let canonical = validate_open_dir(Path::new(&vault))?;
            req.vault_path = Some(canonical.to_string_lossy().into_owned());
            req.path = normalize_opt_rel(req.path.take())?;
            req.reference = normalize_opt_rel(req.reference.take())?;
            req.direction = Some(match req.direction.take() {
                Some(d) => {
                    let d = d.trim().to_ascii_lowercase();
                    // Accept Herdr-style `up`/`down` as aliases for dockview's
                    // `above`/`below`, then keep only canonical values.
                    let canonical = match d.as_str() {
                        "up" => "above",
                        "down" => "below",
                        other => other,
                    };
                    if !SPLIT_DIRECTIONS.contains(&canonical) {
                        return Err(AppError::message(format!(
                            "unsupported split direction: {d} (expected {})",
                            SPLIT_DIRECTIONS.join(", ")
                        )));
                    }
                    canonical.to_string()
                }
                None => "right".to_string(),
            });
            Ok(req)
        }
        other => Err(AppError::message(format!("unsupported ui action: {other}"))),
    }
}

/// Normalize an optional Vault-relative path (`None` when absent/blank).
fn normalize_opt_rel(value: Option<String>) -> Result<Option<String>, AppError> {
    match value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        Some(v) => Ok(Some(normalize_vault_rel(&v)?)),
        None => Ok(None),
    }
}

/// Build the `agentero://ui?action=…` deep link for a UI request.
pub fn ui_deep_link_url(req: &UiRequestPayload) -> String {
    let mut url = Url::parse("agentero://ui").expect("static ui url");
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("action", &req.action);
        if let Some(v) = req.vault_path.as_deref() {
            q.append_pair("vault", v);
        }
        if let Some(v) = req.path.as_deref() {
            q.append_pair("path", v);
        }
        if let Some(v) = req.window.as_deref() {
            q.append_pair("window", v);
        }
        if let Some(v) = req.section.as_deref() {
            q.append_pair("section", v);
        }
        if let Some(v) = req.direction.as_deref() {
            q.append_pair("direction", v);
        }
        if let Some(v) = req.reference.as_deref() {
            q.append_pair("reference", v);
        }
    }
    url.to_string()
}

/// Parse `agentero://ui?action=…` into a validated [`UiRequestPayload`].
pub fn parse_ui_url(raw: &str) -> Result<UiRequestPayload, AppError> {
    let url = Url::parse(raw).map_err(|e| AppError::message(format!("invalid ui URL: {e}")))?;
    if url.scheme() != "agentero" {
        return Err(AppError::message(format!(
            "unsupported URL scheme: {}",
            url.scheme()
        )));
    }
    let host = url.host_str().unwrap_or("");
    let path_seg = url.path().trim_matches('/');
    if !(host.eq_ignore_ascii_case("ui") || path_seg.eq_ignore_ascii_case("ui")) {
        return Err(AppError::message(format!(
            "unsupported agentero URL action: {}",
            if host.is_empty() { path_seg } else { host }
        )));
    }
    let param = |key: &str| {
        url.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .filter(|s| !s.trim().is_empty())
    };
    let action = param("action").ok_or_else(|| AppError::message("ui URL missing action query"))?;
    // Structural parse only; `handle_ui_request` validates (and surfaces errors).
    Ok(UiRequestPayload {
        action,
        vault_path: param("vault"),
        path: param("path"),
        window: param("window"),
        section: param("section"),
        direction: param("direction"),
        reference: param("reference"),
    })
}

/// Normalize a Vault-relative path, rejecting absolute paths and any `..`
/// escape. Returns `/`-separated segments joined without a leading slash.
pub fn normalize_vault_rel(rel: &str) -> Result<String, AppError> {
    let raw = rel.trim().replace('\\', "/");
    if raw.trim_matches('/').is_empty() {
        return Err(AppError::message("vault-relative path is required"));
    }
    if Path::new(&raw).is_absolute() {
        return Err(AppError::message(format!(
            "path must be vault-relative: {rel}"
        )));
    }
    let trimmed = raw.trim_matches('/');
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return Err(AppError::message("path must not escape the vault")),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Err(AppError::message("vault-relative path is required"));
    }
    Ok(parts.join("/"))
}

/// Parse `agentero://open?path=` (or `agentero:open?path=` variants).
pub fn parse_open_url(raw: &str) -> Result<PathBuf, AppError> {
    let url = Url::parse(raw).map_err(|e| AppError::message(format!("invalid open URL: {e}")))?;
    let scheme = url.scheme();
    if scheme != "agentero" {
        return Err(AppError::message(format!(
            "unsupported URL scheme: {scheme}"
        )));
    }
    // `agentero://open?path=` → host "open"
    let host = url.host_str().unwrap_or("");
    let path_seg = url.path().trim_matches('/');
    let is_open = host.eq_ignore_ascii_case("open") || path_seg.eq_ignore_ascii_case("open");
    if !is_open {
        return Err(AppError::message(format!(
            "unsupported agentero URL action: {}",
            if host.is_empty() { path_seg } else { host }
        )));
    }
    let path = url
        .query_pairs()
        .find(|(k, _)| k == "path")
        .map(|(_, v)| v.into_owned())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| AppError::message("open URL missing path query"))?;
    Ok(PathBuf::from(path))
}

/// Validate a local absolute directory for vault open (no AppHandle required).
///
/// Deep-link / second-instance paths must be absolute so resolution does not
/// depend on the App process CWD. Relative paths are rejected even if they
/// would resolve under the current working directory.
pub fn validate_open_dir(path: &Path) -> Result<PathBuf, AppError> {
    let trimmed = path.to_string_lossy();
    if trimmed.trim().is_empty() {
        return Err(AppError::message("path is required"));
    }
    if !path.is_absolute() {
        return Err(AppError::message(format!(
            "path must be absolute: {}",
            path.display()
        )));
    }
    if !path.exists() {
        return Err(AppError::message(format!(
            "path does not exist: {}",
            path.display()
        )));
    }
    if !path.is_dir() {
        return Err(AppError::message(format!(
            "path is not a directory: {}",
            path.display()
        )));
    }
    path.canonicalize()
        .map(|canonical| dunce::simplified(&canonical).to_path_buf())
        .map_err(|e| AppError::message(format!("failed to resolve path: {e}")))
}

/// Collect open requests from argv: `agentero://` URLs plus at most one bare
/// directory path. Skips argv[0] and flag-like args (`-` prefix, e.g. WebView2
/// switches); a directory candidate must be an absolute existing directory, so
/// stray args (e.g. the forwarded exe path on Windows) are ignored.
pub fn collect_open_args(argv: &[String]) -> (Vec<String>, Option<PathBuf>) {
    let mut urls = Vec::new();
    let mut dir = None;
    for (idx, arg) in argv.iter().enumerate() {
        if idx == 0 {
            continue;
        }
        if arg.starts_with("agentero://") || arg.starts_with("agentero:") {
            urls.push(arg.clone());
            continue;
        }
        if dir.is_none() && !arg.starts_with('-') {
            let candidate = PathBuf::from(arg);
            if candidate.is_absolute() && candidate.is_dir() {
                dir = Some(candidate);
            }
        }
    }
    (urls, dir)
}

// --- CLI ↔ Host request file (primary reliability path) --------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliOpenRequestFile {
    path: String,
    /// Unix epoch seconds when the CLI wrote the request.
    ts: u64,
}

/// Absolute path of the CLI open-request file.
pub fn cli_open_request_path() -> PathBuf {
    agentero_config_dir().join(CLI_OPEN_REQUEST_FILE)
}

/// CLI (and tests): ask any running desktop Host to open `absolute_path`.
pub fn write_cli_open_request(absolute_path: &Path) -> Result<PathBuf, AppError> {
    let canonical = validate_open_dir(absolute_path)?;
    let dir = agentero_config_dir();
    std::fs::create_dir_all(&dir)?;
    let file = cli_open_request_path();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let body = CliOpenRequestFile {
        path: canonical.to_string_lossy().into_owned(),
        ts,
    };
    let json = serde_json::to_string_pretty(&body)
        .map_err(|e| AppError::message(format!("serialize open request: {e}")))?;
    // Atomic replacement through the shared sibling-temp helper.
    crate::fs::atomic_write(&file, json.as_bytes())?;
    Ok(file)
}

// An atomic rename lets exactly one watcher consume a file, even if deletion
// fails or a second writer replaces the original path during the read.
fn claim_file(file: &Path) -> Option<String> {
    let claimed = file.with_extension(format!("{}.claimed", uuid::Uuid::new_v4()));
    std::fs::rename(file, &claimed).ok()?;
    let raw = std::fs::read_to_string(&claimed).ok();
    let _ = std::fs::remove_file(claimed);
    raw
}

/// Read + delete a fresh CLI open request, if any.
pub fn take_cli_open_request_file() -> Option<PathBuf> {
    let file = cli_open_request_path();
    let raw = claim_file(&file)?;
    let req: CliOpenRequestFile = serde_json::from_str(&raw).ok()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if now.saturating_sub(req.ts) > CLI_OPEN_REQUEST_MAX_AGE_SECS {
        log::info!(
            target: "agentero::op",
            "ignore stale cli open request age_s={}",
            now.saturating_sub(req.ts)
        );
        return None;
    }
    let path = PathBuf::from(req.path);
    if path.is_absolute() && path.is_dir() {
        Some(path)
    } else {
        None
    }
}

// --- CLI ↔ Host request file: UI actions -----------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliUiRequestFile {
    action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    direction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reference: Option<String>,
    /// Unix epoch seconds when the CLI wrote the request.
    ts: u64,
}

/// Absolute path of the CLI UI-action request file.
pub fn cli_ui_request_path() -> PathBuf {
    agentero_config_dir().join(CLI_UI_REQUEST_FILE)
}

/// CLI (and tests): ask any running desktop Host to run a workspace UI action.
pub fn write_cli_ui_request(req: &UiRequestPayload) -> Result<PathBuf, AppError> {
    let validated = validate_ui_request(req.clone())?;
    let dir = agentero_config_dir();
    std::fs::create_dir_all(&dir)?;
    // Explicit actions must not overwrite each other between watcher ticks.
    let spool = dir.join("cli-ui-requests");
    std::fs::create_dir_all(&spool)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let file = spool.join(format!(
        "{:032}-{}.json",
        now.as_nanos(),
        uuid::Uuid::new_v4()
    ));
    let ts = now.as_secs();
    let body = CliUiRequestFile {
        action: validated.action,
        vault_path: validated.vault_path,
        path: validated.path,
        window: validated.window,
        section: validated.section,
        direction: validated.direction,
        reference: validated.reference,
        ts,
    };
    let json = serde_json::to_string_pretty(&body)
        .map_err(|e| AppError::message(format!("serialize ui request: {e}")))?;
    crate::fs::atomic_write(&file, json.as_bytes())?;
    Ok(file)
}

fn claim_next_ui_request(spool: &Path) -> Option<String> {
    let next = std::fs::read_dir(spool)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .min()?;
    claim_file(&next)
}

/// Read + delete a fresh CLI UI action request, if any.
pub fn take_cli_ui_request_file() -> Option<UiRequestPayload> {
    let raw = claim_file(&cli_ui_request_path())
        .or_else(|| claim_next_ui_request(&agentero_config_dir().join("cli-ui-requests")))?;
    let req: CliUiRequestFile = serde_json::from_str(&raw).ok()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if now.saturating_sub(req.ts) > CLI_OPEN_REQUEST_MAX_AGE_SECS {
        log::info!(
            target: "agentero::op",
            "ignore stale cli ui request age_s={}",
            now.saturating_sub(req.ts)
        );
        return None;
    }
    validate_ui_request(UiRequestPayload {
        action: req.action,
        vault_path: req.vault_path,
        path: req.path,
        window: req.window,
        section: req.section,
        direction: req.direction,
        reference: req.reference,
    })
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn test_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentero-open-req-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_open_query() {
        let p = parse_open_url("agentero://open?path=%2Ftmp%2Fresearch").unwrap();
        assert_eq!(p, PathBuf::from("/tmp/research"));
    }

    #[test]
    fn parses_open_path_form() {
        let p = parse_open_url("agentero:open?path=%2Ftmp%2Fresearch").unwrap();
        assert_eq!(p, PathBuf::from("/tmp/research"));
    }

    #[test]
    fn rejects_missing_path() {
        assert!(parse_open_url("agentero://open").is_err());
    }

    #[test]
    fn rejects_other_scheme() {
        assert!(parse_open_url("https://example.com/open?path=/tmp").is_err());
    }

    #[test]
    fn ui_deep_link_roundtrips_open_paper() {
        let dir = test_dir("ui-paper");
        let req = UiRequestPayload::open_paper(
            dir.to_string_lossy().into_owned(),
            "papers/demo".to_string(),
        );
        let validated = validate_ui_request(req).unwrap();
        let url = ui_deep_link_url(&validated);
        assert!(url.starts_with("agentero://ui?action=open-paper"));
        assert_eq!(parse_ui_url(&url).unwrap(), validated);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ui_deep_link_roundtrips_open_window() {
        let req = UiRequestPayload::open_window("agent".to_string(), Some("translate".into()));
        let validated = validate_ui_request(req).unwrap();
        let url = ui_deep_link_url(&validated);
        let parsed = parse_ui_url(&url).unwrap();
        assert_eq!(parsed, validated);
        assert_eq!(parsed.window.as_deref(), Some("agent"));
        assert_eq!(parsed.section.as_deref(), Some("translate"));
    }

    #[test]
    fn ui_deep_link_roundtrips_split() {
        let dir = test_dir("ui-split");
        let req = UiRequestPayload::split(
            dir.to_string_lossy().into_owned(),
            Some("papers/demo".into()),
            Some("papers/other".into()),
            Some("down".into()),
        );
        let validated = validate_ui_request(req).unwrap();
        let url = ui_deep_link_url(&validated);
        let parsed = parse_ui_url(&url).unwrap();
        assert_eq!(parsed.action, UI_ACTION_SPLIT);
        assert_eq!(parsed.direction.as_deref(), Some("below"));
        assert_eq!(parsed.path.as_deref(), Some("papers/demo"));
        assert_eq!(parsed.reference.as_deref(), Some("papers/other"));
        assert_eq!(
            validate_ui_request(parse_ui_url(&url).unwrap()).unwrap(),
            validated
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ui_split_defaults_direction_right_and_rejects_bad() {
        let dir = test_dir("ui-split-dir");
        let validated = validate_ui_request(UiRequestPayload::split(
            dir.to_string_lossy().into_owned(),
            None,
            None,
            None,
        ))
        .unwrap();
        assert_eq!(validated.direction.as_deref(), Some("right"));
        assert!(validated.path.is_none());

        let bad = UiRequestPayload::split(
            dir.to_string_lossy().into_owned(),
            Some("papers/demo".into()),
            None,
            Some("sideways".into()),
        );
        assert!(validate_ui_request(bad).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ui_url_requires_action() {
        assert!(parse_ui_url("agentero://ui?vault=/tmp/vault&path=papers/demo").is_err());
    }

    #[test]
    fn ui_url_rejects_other_action() {
        assert!(parse_ui_url("agentero://open?path=%2Ftmp%2Fvault").is_err());
    }

    #[test]
    fn ui_open_path_requires_existing_absolute_vault() {
        assert!(validate_ui_request(UiRequestPayload::open_path(
            "relative".into(),
            "notes/a.md".into()
        ))
        .is_err());
        assert!(validate_ui_request(UiRequestPayload::open_path(
            "/no/such/agentero/vault".into(),
            "notes/a.md".into()
        ))
        .is_err());
    }

    #[test]
    fn normalize_vault_rel_rejects_escape_and_absolute() {
        assert!(normalize_vault_rel("../etc").is_err());
        assert!(normalize_vault_rel("papers/../../etc").is_err());
        // `/abs/paper` is not absolute on Windows, so it would be accepted as
        // `abs/paper`. Reject a path that is absolute on this platform.
        let absolute = if cfg!(windows) {
            r"C:\abs\paper"
        } else {
            "/abs/paper"
        };
        assert!(normalize_vault_rel(absolute).is_err());
        assert!(normalize_vault_rel("   ").is_err());
    }

    #[test]
    fn normalize_vault_rel_collapses_separators() {
        assert_eq!(
            normalize_vault_rel("papers\\\\demo\\").unwrap(),
            "papers/demo"
        );
        assert_eq!(normalize_vault_rel("./papers/demo").unwrap(), "papers/demo");
    }

    #[test]
    fn rejects_relative_open_dir() {
        let err = validate_open_dir(Path::new("relative/vault")).unwrap_err();
        assert!(err.to_string().contains("absolute"));
    }

    #[test]
    fn accepts_absolute_existing_dir() {
        let dir = test_dir("ok");
        let canonical = validate_open_dir(&dir).unwrap();
        let from_verbatim = validate_open_dir(&dir.canonicalize().unwrap()).unwrap();
        assert_eq!(from_verbatim, canonical);
        assert!(canonical.is_absolute());
        assert!(canonical.is_dir());
        #[cfg(windows)]
        assert!(!canonical.to_string_lossy().starts_with(r"\\?\"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_absolute_file() {
        let dir = test_dir("file");
        let file = dir.join("note.md");
        fs::write(&file, "x").unwrap();
        let err = validate_open_dir(&file).unwrap_err();
        assert!(err.to_string().contains("not a directory"));
        let _ = fs::remove_dir_all(&dir);
    }

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn collect_args_skips_argv0_even_if_dir() {
        let dir = test_dir("argv0");
        let (urls, picked) = collect_open_args(&argv(&[dir.to_str().unwrap()]));
        assert!(urls.is_empty());
        assert_eq!(picked, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_args_skips_flags_and_missing_paths() {
        let (urls, picked) = collect_open_args(&argv(&[
            "/path/to/agentero",
            "--some-flag",
            "/nonexistent/vault/dir",
        ]));
        assert!(urls.is_empty());
        assert_eq!(picked, None);
    }

    #[test]
    fn collect_args_skips_file_path() {
        let dir = test_dir("argfile");
        let file = dir.join("paper.pdf");
        fs::write(&file, "x").unwrap();
        let (urls, picked) = collect_open_args(&argv(&["/bin/agentero", file.to_str().unwrap()]));
        assert!(urls.is_empty());
        assert_eq!(picked, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_args_accepts_absolute_dir() {
        let dir = test_dir("argdir");
        let (urls, picked) = collect_open_args(&argv(&["/bin/agentero", dir.to_str().unwrap()]));
        assert!(urls.is_empty());
        assert_eq!(picked, Some(dir.clone()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_args_mixes_urls_and_dir_and_takes_first_dir() {
        let dir_a = test_dir("mixa");
        let dir_b = test_dir("mixb");
        let (urls, picked) = collect_open_args(&argv(&[
            "/bin/agentero",
            "agentero://open?path=%2Ftmp%2Fresearch",
            dir_a.to_str().unwrap(),
            dir_b.to_str().unwrap(),
        ]));
        assert_eq!(
            urls,
            vec!["agentero://open?path=%2Ftmp%2Fresearch".to_string()]
        );
        assert_eq!(picked, Some(dir_a.clone()));
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }
}

pub mod desktop;
