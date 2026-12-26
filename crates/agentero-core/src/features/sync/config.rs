//! Sync credentials — XDG `agentero/sync.json`, keyed by vault root path.
//!
//! Secrets stay outside the vault (the vault itself is what gets synced).
//! The secret key is masked with `*` on the way to the WebView, mirroring the
//! translate API-key convention.

use crate::error::AppError;
use crate::features::sync::snapshot::SyncScope;
use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Which remote storage backend a vault syncs through. Legacy `sync.json`
/// entries without the field deserialize as [`SyncBackendKind::S3`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum SyncBackendKind {
    #[default]
    S3,
    Webdav,
    Git,
    /// Official Agentero cloud. The login token is attached at sync time and
    /// is never written to `sync.json`.
    Agentero,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncBackendConfig {
    /// Backend discriminator; S3 fields or WebDAV fields apply accordingly.
    #[serde(default)]
    pub backend: SyncBackendKind,
    /// S3-compatible endpoint, e.g. `https://<account>.r2.cloudflarestorage.com`.
    #[serde(default)]
    pub endpoint: String,
    #[serde(default = "default_region")]
    pub region: String,
    #[serde(default)]
    pub bucket: String,
    /// Optional key prefix inside the bucket (multiple vaults per bucket).
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub access_key: String,
    #[serde(default)]
    pub secret_key: String,
    /// Temporary S3 credential included in the SigV4 signed headers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
    /// `{endpoint}/{bucket}/key` instead of `{bucket}.{endpoint}/key`.
    /// Path style works with R2 / MinIO / AWS alike, so it is the default.
    #[serde(default = "default_true")]
    pub force_path_style: bool,
    /// Optional custom HTTP `User-Agent` header for S3-compatible gateways
    /// that enforce a client allowlist (for example `rclone/v1.70.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
    /// Optional minimum interval (in milliseconds) between S3 requests for
    /// rate-limited S3-compatible gateways. `None` (or `0`) keeps full
    /// concurrency with zero added delay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_request_interval_ms: Option<u32>,
    /// WebDAV server directory, e.g. `https://dav.jianguoyun.com/dav/agentero/`.
    #[serde(default)]
    pub webdav_url: String,
    #[serde(default)]
    pub webdav_username: String,
    /// Masked (`*`) on the way to the WebView, like the S3 secret key.
    #[serde(default)]
    pub webdav_password: String,
    /// Git remote URL or local path. Credentials are never stored here; the
    /// system credential helper / SSH agent is used. Non-loopback `http://`
    /// requires [`Self::git_allow_insecure_http`].
    #[serde(default)]
    pub git_remote: String,
    /// Branch to sync. Defaults to `main`; the vault's current branch must
    /// already match when it is an existing repository.
    #[serde(default = "default_git_branch")]
    pub git_branch: String,
    /// Allow a non-loopback `http://` Git remote. The credential travels in
    /// cleartext; leave this off unless the server is on a trusted intranet
    /// and has no HTTPS.
    #[serde(default)]
    pub git_allow_insecure_http: bool,
    /// Absolute path to a PEM CA bundle (`http.sslCAInfo`) for a self-signed
    /// HTTPS Git remote. Empty uses the system trust store.
    #[serde(default)]
    pub git_ssl_ca_info: String,
    /// `user` or `organization`. Official cloud only.
    #[serde(default = "default_agentero_subject")]
    pub agentero_subject: String,
    /// Organization id when [`Self::agentero_subject`] is `organization`.
    #[serde(default)]
    pub agentero_org_id: String,
    /// API origin, for example `https://api.agentero.app`. No trailing slash.
    #[serde(default)]
    pub agentero_api: String,
    /// Session bearer. Not serialized; the host fills it from the keychain.
    #[serde(skip)]
    #[specta(skip)]
    pub agentero_token: String,
    /// Automatic background sync: once on scheduler start (vault open), after
    /// 30s of vault quiet, and every `interval_minutes`.
    #[serde(default = "default_true")]
    pub auto_sync: bool,
    #[serde(default = "default_interval_minutes")]
    pub interval_minutes: u32,
    /// Last conditional-write probe result. Unsafe stores cannot publish.
    #[serde(default = "default_true")]
    pub conditional_writes: bool,
    /// Explicit per-device opt-in to the degraded protocol for stores that
    /// ignore conditional writes (publish lock + plain HEAD PUT + read-back
    /// verification). Off by default; the engine still hard-stops without it.
    /// Available for S3-compatible storage and WebDAV.
    #[serde(default)]
    pub allow_degraded_sync: bool,
    /// Which bulky paper assets take part in sync. Notes, sidecars and marks
    /// always sync. PDF, source, and attachments default on. Translations
    /// default off.
    #[serde(default)]
    pub scope: SyncScope,
}

fn default_region() -> String {
    "us-east-1".into()
}

fn default_true() -> bool {
    true
}

fn default_interval_minutes() -> u32 {
    30
}

fn default_git_branch() -> String {
    "main".into()
}

fn default_agentero_subject() -> String {
    "user".into()
}

/// Fill an official-cloud config from the environment when the host did not
/// attach a session. Empty values are left alone.
pub fn hydrate_agentero(cfg: &mut SyncBackendConfig) {
    if cfg.backend != SyncBackendKind::Agentero {
        return;
    }
    if cfg.agentero_token.trim().is_empty() {
        if let Ok(token) = std::env::var("AGENTERO_SYNC_TOKEN") {
            let token = token.trim().to_string();
            if !token.is_empty() {
                cfg.agentero_token = token;
            }
        }
    }
    if cfg.agentero_api.trim().is_empty() {
        if let Ok(api) = std::env::var("AGENTERO_SYNC_API") {
            let api = api.trim().trim_end_matches('/').to_string();
            if !api.is_empty() {
                cfg.agentero_api = api;
            }
        }
    }
}

/// Interval choices offered by the settings UI; anything else snaps to 30.
pub const INTERVAL_CHOICES: &[u32] = &[15, 30, 60];

/// Upper bound on optional S3 request pacing (60 seconds).
pub const MAX_S3_MIN_REQUEST_INTERVAL_MS: u32 = 60_000;

/// Replace a non-empty secret with the same number of `*` characters (same
/// convention as the desktop translate API-key mask).
fn mask_secret(secret: &str) -> String {
    let n = secret.trim().chars().count();
    if n == 0 {
        String::new()
    } else {
        "*".repeat(n)
    }
}

/// True when a value came back from [`SyncBackendConfig::masked`] (all `*`).
fn is_masked_secret(value: &str) -> bool {
    let t = value.trim();
    !t.is_empty() && t.chars().all(|c| c == '*')
}

/// Trim leading/trailing HTTP optional whitespace (`SP` / `HTAB`), treating
/// empty or whitespace-only values as `None`. Control characters such as `\r`
/// and `\n` are kept intact so header validation rejects CR/LF instead of
/// silently stripping them.
pub(crate) fn trim_s3_user_agent(raw: &str) -> Option<&str> {
    let trimmed = raw.trim_matches([' ', '\t']);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Validate an optional S3 `User-Agent` as an HTTP [`reqwest::header::HeaderValue`].
pub(crate) fn validate_s3_user_agent(
    raw: Option<&str>,
) -> Result<Option<reqwest::header::HeaderValue>, AppError> {
    let Some(ua) = raw.and_then(trim_s3_user_agent) else {
        return Ok(None);
    };
    reqwest::header::HeaderValue::from_str(ua)
        .map(Some)
        .map_err(|_| {
            AppError::message(
                "invalid S3 User-Agent: must be a valid HTTP header value without control characters",
            )
        })
}

impl SyncBackendConfig {
    pub fn validate(&self) -> Result<(), AppError> {
        match self.backend {
            SyncBackendKind::S3 => {
                if self.endpoint.trim().is_empty()
                    || self.bucket.trim().is_empty()
                    || self.access_key.trim().is_empty()
                    || self.secret_key.trim().is_empty()
                {
                    return Err(AppError::message(
                        "endpoint, bucket, access key and secret key are required",
                    ));
                }
                validate_s3_user_agent(self.user_agent.as_deref())?;
                if let Some(ms) = self.min_request_interval_ms {
                    if ms > MAX_S3_MIN_REQUEST_INTERVAL_MS {
                        return Err(AppError::message(format!(
                            "S3 request interval cannot exceed {MAX_S3_MIN_REQUEST_INTERVAL_MS} ms (60s)"
                        )));
                    }
                }
                require_https("endpoint", &self.endpoint)
            }
            SyncBackendKind::Webdav => {
                if self.webdav_url.trim().is_empty()
                    || self.webdav_username.trim().is_empty()
                    || self.webdav_password.is_empty()
                {
                    return Err(AppError::message(
                        "server url, username and password are required",
                    ));
                }
                require_https("server url", &self.webdav_url)
            }
            SyncBackendKind::Git => {
                validate_git_remote(&self.git_remote, self.git_allow_insecure_http)?;
                validate_branch(&self.git_branch)?;
                validate_git_ssl_ca(&self.git_ssl_ca_info)
            }
            SyncBackendKind::Agentero => {
                if self.agentero_subject != "user" && self.agentero_subject != "organization" {
                    return Err(AppError::message(
                        "cloud sync target must be a personal or team space",
                    ));
                }
                if self.agentero_subject == "organization" && self.agentero_org_id.trim().is_empty()
                {
                    return Err(AppError::message("choose a team to sync to"));
                }
                if self.agentero_token.trim().is_empty() {
                    return Err(AppError::message("sign in to use Agentero cloud sync"));
                }
                require_https("api", &self.agentero_api)
            }
        }
    }

    pub fn normalized(mut self) -> Self {
        self.endpoint = self.endpoint.trim().trim_end_matches('/').to_string();
        self.region = self.region.trim().to_string();
        if self.region.is_empty() {
            self.region = default_region();
        }
        self.bucket = self.bucket.trim().to_string();
        self.prefix = self.prefix.trim().trim_matches('/').to_string();
        self.access_key = self.access_key.trim().to_string();
        self.secret_key = self.secret_key.trim().to_string();
        self.session_token = self
            .session_token
            .take()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        self.user_agent = self
            .user_agent
            .take()
            .and_then(|s| trim_s3_user_agent(&s).map(str::to_owned));
        self.min_request_interval_ms = self.min_request_interval_ms.filter(|&ms| ms > 0);
        self.webdav_url = normalize_webdav_url(&self.webdav_url);
        self.webdav_username = self.webdav_username.trim().to_string();
        self.webdav_password = self.webdav_password.trim().to_string();
        self.git_remote = self.git_remote.trim().to_string();
        self.git_branch = self.git_branch.trim().to_string();
        if self.git_branch.is_empty() {
            self.git_branch = default_git_branch();
        }
        self.git_ssl_ca_info = self.git_ssl_ca_info.trim().to_string();
        self.agentero_api = self.agentero_api.trim().trim_end_matches('/').to_string();
        self.agentero_subject = self.agentero_subject.trim().to_string();
        if self.agentero_subject.is_empty() {
            self.agentero_subject = default_agentero_subject();
        }
        self.agentero_org_id = self.agentero_org_id.trim().to_string();
        self.agentero_token = self.agentero_token.trim().to_string();
        if !INTERVAL_CHOICES.contains(&self.interval_minutes) {
            self.interval_minutes = default_interval_minutes();
        }
        self
    }

    /// Copy with the secrets replaced by a same-length `*` mask.
    pub fn masked(&self) -> Self {
        let mut out = self.clone();
        out.secret_key = mask_secret(&out.secret_key);
        out.session_token = out.session_token.as_deref().map(mask_secret);
        out.webdav_password = mask_secret(&out.webdav_password);
        out.agentero_token.clear();
        out
    }

    /// Restore the previous secret when the UI echoes the mask back.
    pub fn merge_mask(&mut self, previous: Option<&Self>) {
        if is_masked_secret(&self.secret_key) {
            self.secret_key = previous.map(|p| p.secret_key.clone()).unwrap_or_default();
        }
        if self.session_token.as_deref().is_some_and(is_masked_secret) {
            self.session_token = previous.and_then(|p| p.session_token.clone());
        }
        if is_masked_secret(&self.webdav_password) {
            self.webdav_password = previous
                .map(|p| p.webdav_password.clone())
                .unwrap_or_default();
        }
    }

    /// Which remote store this config points at, for local state that must not
    /// survive being repointed at a different one. Carries no secret: the value
    /// is only ever compared, and callers hash it before it reaches the vault.
    pub fn remote_identity(&self) -> String {
        match self.backend {
            SyncBackendKind::S3 => format!(
                "s3|{}|{}|{}|{}",
                self.endpoint, self.bucket, self.prefix, self.access_key
            ),
            SyncBackendKind::Webdav => format!(
                "webdav|{}|{}",
                normalize_webdav_url(&self.webdav_url),
                self.webdav_username
            ),
            SyncBackendKind::Git => {
                format!("git|{}|{}", self.git_remote.trim(), self.git_branch.trim())
            }
            SyncBackendKind::Agentero => format!(
                "agentero|{}|{}|{}",
                self.agentero_api, self.agentero_subject, self.agentero_org_id
            ),
        }
    }
}

/// Folder the app uses when the user points at Jianguoyun's WebDAV root.
const JIANGUOYUN_ROOT_FOLDER: &str = "agentero";

/// Normalize a user-entered WebDAV directory URL (trailing slashes trimmed).
///
/// Jianguoyun's WebDAV root (`https://dav.jianguoyun.com/dav/`) lists the
/// account tree but refuses file creation inside it — every PUT answers 404
/// ObjectNotFound — and that root address is exactly what the provider's
/// docs tell users to copy. Map it onto a dedicated folder under the root so
/// the paste-the-official-address path just works. Fixed name + pure
/// function: every device (and every app version) resolves the same
/// directory. Idempotent, so applying it on top of an already-expanded URL
/// is a no-op.
pub(crate) fn normalize_webdav_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let Ok(mut url) = url::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if url.host_str() == Some("dav.jianguoyun.com") && url.path() == "/dav" {
        url.set_path(&format!("/dav/{JIANGUOYUN_ROOT_FOLDER}"));
        return url.to_string();
    }
    trimmed.to_string()
}

/// https only, plain http reserved for loopback development servers.
fn require_https(label: &str, raw: &str) -> Result<(), AppError> {
    let url = url::Url::parse(raw.trim())
        .map_err(|_| AppError::message(format!("{label} is not a valid URL")))?;
    if url.scheme() != "https"
        && !(url.scheme() == "http" && is_loopback_host(url.host_str().unwrap_or_default()))
    {
        return Err(AppError::message(format!(
            "{label} must use https (plain http is only allowed for localhost)"
        )));
    }
    Ok(())
}

fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host == "127.0.0.1"
        || host.trim_start_matches('[').trim_end_matches(']') == "::1"
}

/// Git remotes cannot carry secrets in `sync.json`. Allow the transports the
/// system git binary understands without a custom remote helper.
///
/// Plain `http` to a non-loopback host is rejected unless
/// `allow_insecure_http` is set. The token then travels in cleartext, which
/// is only appropriate for a trusted intranet server.
fn validate_git_remote(raw: &str, allow_insecure_http: bool) -> Result<(), AppError> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(AppError::message("repository url is required"));
    }
    if value.starts_with('-') || value.chars().any(char::is_control) {
        return Err(AppError::message("repository url is invalid"));
    }
    if value.contains("://") {
        if value.chars().any(char::is_whitespace) {
            return Err(AppError::message("repository url is invalid"));
        }
        let url = url::Url::parse(value)
            .map_err(|_| AppError::message("repository url is not a valid URL"))?;
        match url.scheme() {
            "https" | "http" => {
                if url.host_str().is_none() {
                    return Err(AppError::message("repository url has no host"));
                }
                if url.scheme() == "http"
                    && !is_loopback_host(url.host_str().unwrap_or_default())
                    && !allow_insecure_http
                {
                    return Err(AppError::message(
                        "repository url must use https (plain http stays off unless explicitly allowed for a trusted intranet; localhost is always allowed)",
                    ));
                }
                if !url.username().is_empty() || url.password().is_some() {
                    return Err(AppError::message(
                        "repository url must not embed credentials; use the system Git credential helper or SSH",
                    ));
                }
            }
            "ssh" => {
                if url.host_str().is_none() {
                    return Err(AppError::message("repository url has no host"));
                }
                if url.password().is_some() {
                    return Err(AppError::message(
                        "repository url must not embed a password; use the SSH agent",
                    ));
                }
            }
            "file" => {
                url.to_file_path()
                    .map_err(|_| AppError::message("repository url is not a valid file URL"))?;
            }
            other => {
                return Err(AppError::message(format!(
                    "repository url scheme '{other}' is not supported (use https, ssh, file, or a local path)"
                )))
            }
        }
        return Ok(());
    }
    // A local bare repo / NAS mount is a valid Git remote and keeps the
    // headless tests offline. Absolute paths may contain spaces.
    if Path::new(value).is_absolute() {
        return Ok(());
    }
    if is_scp_like_git_remote(value) {
        return Ok(());
    }
    Err(AppError::message(
        "repository url must be an absolute path, file:// URL, https/ssh URL, or git@host:path",
    ))
}

/// An empty CA path uses the system trust store. A set path must be an
/// existing absolute file so `http.sslCAInfo` cannot become a git option or
/// a relative lookup that depends on the work tree.
fn validate_git_ssl_ca(raw: &str) -> Result<(), AppError> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(());
    }
    if value.starts_with('-') || value.chars().any(char::is_control) {
        return Err(AppError::message("CA certificate path is invalid"));
    }
    let path = Path::new(value);
    if !path.is_absolute() || !path.is_file() {
        return Err(AppError::message(
            "CA certificate path must be an existing absolute file",
        ));
    }
    Ok(())
}

fn is_scp_like_git_remote(value: &str) -> bool {
    if value.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((user_host, path)) = value.split_once(':') else {
        return false;
    };
    if path.is_empty() {
        return false;
    }
    let Some((user, host)) = user_host.rsplit_once('@') else {
        return false;
    };
    !user.is_empty() && !host.is_empty() && !host.contains(':')
}

fn validate_branch(raw: &str) -> Result<(), AppError> {
    let branch = raw.trim();
    let invalid = branch.is_empty()
        || branch == "HEAD"
        || branch == "@"
        || branch.starts_with('-')
        || branch.starts_with('/')
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch.ends_with(".lock")
        || branch.contains("..")
        || branch.contains("@{")
        || branch.contains("//")
        || branch
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c))
        || branch
            .split('/')
            .any(|component| component.is_empty() || component.starts_with('.'));
    if invalid {
        return Err(AppError::message(format!(
            "invalid Git branch name: {branch}"
        )));
    }
    Ok(())
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SyncConfigFile {
    #[serde(default)]
    vaults: HashMap<String, serde_json::Value>,
}

/// One vault's sync binding: exactly one authoritative backend plus optional
/// read-only mirrors.
///
/// Mirrors are publish-only: a pass pushes the vault's local state to them and
/// never merges their content back. Two bidirectional backends would each hold
/// their own merge base and fight over deletions, so the authority is singular
/// by construction.
#[derive(Debug, Clone, PartialEq)]
pub struct VaultSyncConfig {
    pub primary: SyncBackendConfig,
    pub mirrors: Vec<SyncBackendConfig>,
}

impl VaultSyncConfig {
    pub fn new(primary: SyncBackendConfig) -> Self {
        Self {
            primary,
            mirrors: Vec::new(),
        }
    }

    /// Validate the primary and every mirror. Mirrors may not be the official
    /// cloud: its login session is bound to the primary binding.
    pub fn validate(&self) -> Result<(), AppError> {
        self.primary.validate()?;
        for mirror in &self.mirrors {
            if mirror.backend == SyncBackendKind::Agentero {
                return Err(AppError::message(
                    "Agentero cloud cannot be a mirror backend",
                ));
            }
            mirror.validate()?;
        }
        Ok(())
    }

    pub fn auto_sync(&self) -> bool {
        self.primary.auto_sync
    }

    pub fn interval_minutes(&self) -> u32 {
        self.primary.interval_minutes
    }

    /// True when a mirror points at the same remote as the primary (or another
    /// mirror). Rejected on save: publishing one store twice would race itself.
    pub fn duplicate_remote(&self) -> Option<&SyncBackendConfig> {
        let mut seen = vec![backend_identity(&self.primary)];
        for mirror in &self.mirrors {
            let id = backend_identity(mirror);
            if seen.contains(&id) {
                return Some(mirror);
            }
            seen.push(id);
        }
        None
    }

    /// Masked copy for the WebView: primary plus each mirror.
    pub fn masked(&self) -> Self {
        Self {
            primary: self.primary.masked(),
            mirrors: self.mirrors.iter().map(SyncBackendConfig::masked).collect(),
        }
    }

    /// Restore masked secrets from the previous binding, position by position.
    pub fn merge_mask(&mut self, previous: Option<&Self>) {
        let Some(previous) = previous else {
            return;
        };
        self.primary.merge_mask(Some(&previous.primary));
        let previous_by_id: HashMap<String, &SyncBackendConfig> = previous
            .mirrors
            .iter()
            .map(|cfg| (backend_identity(cfg), cfg))
            .collect();
        for mirror in &mut self.mirrors {
            mirror.merge_mask(previous_by_id.get(&backend_identity(mirror)).copied());
        }
    }
}

/// Stable id of one backend binding: derived from [`SyncBackendConfig::remote_identity`],
/// which carries no secret. Doubles as the mirror state-directory name.
pub fn backend_identity(cfg: &SyncBackendConfig) -> String {
    crate::features::sync::snapshot::hash_bytes(cfg.remote_identity().as_bytes())
}

fn parse_vault(value: serde_json::Value) -> Result<VaultSyncConfig, AppError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Multi {
        primary: SyncBackendConfig,
        #[serde(default)]
        mirrors: Vec<SyncBackendConfig>,
    }
    if value.get("primary").is_some() {
        let multi: Multi = serde_json::from_value(value)
            .map_err(|e| AppError::message(format!("invalid sync binding: {e}")))?;
        Ok(VaultSyncConfig {
            primary: multi.primary,
            mirrors: multi.mirrors,
        })
    } else {
        let primary: SyncBackendConfig = serde_json::from_value(value)
            .map_err(|e| AppError::message(format!("invalid sync binding: {e}")))?;
        Ok(VaultSyncConfig::new(primary))
    }
}

/// Serialize one binding: the legacy single-backend shape while there are no
/// mirrors, so an older build can still read the file.
fn vault_to_value(cfg: &VaultSyncConfig) -> Result<serde_json::Value, AppError> {
    if cfg.mirrors.is_empty() {
        return Ok(serde_json::to_value(&cfg.primary)?);
    }
    Ok(serde_json::json!({
        "primary": cfg.primary,
        "mirrors": cfg.mirrors,
    }))
}

fn config_path() -> PathBuf {
    paths::agentero_config_dir().join("sync.json")
}

fn read_all() -> Result<HashMap<String, VaultSyncConfig>, AppError> {
    let path = config_path();
    match fs::read(path) {
        Ok(raw) => {
            let file: SyncConfigFile = serde_json::from_slice(&raw)?;
            file.vaults
                .into_iter()
                .map(|(key, value)| parse_vault(value).map(|cfg| (key, cfg)))
                .collect()
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(e.into()),
    }
}

/// All configured vaults (used at app start / exit to drive auto sync).
pub fn list_all() -> HashMap<String, VaultSyncConfig> {
    read_all().unwrap_or_else(|e| {
        log::warn!(target: "agentero::sync", "read sync.json: {e}");
        HashMap::new()
    })
}

fn write_all(vaults: HashMap<String, VaultSyncConfig>) -> Result<(), AppError> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let vaults = vaults
        .into_iter()
        .map(|(key, cfg)| vault_to_value(&cfg).map(|value| (key, value)))
        .collect::<Result<HashMap<_, _>, AppError>>()?;
    // Owner-only (0o600 on Unix): this file holds S3 credentials.
    crate::fs::json_store_with(
        &path,
        &SyncConfigFile { vaults },
        &crate::fs::AtomicOpts::OWNER_ONLY,
    )
}

pub fn get(vault_path: &str) -> Option<VaultSyncConfig> {
    list_all().remove(vault_path)
}

fn config_lock() -> Result<fs::File, AppError> {
    let dir = paths::agentero_config_dir();
    fs::create_dir_all(&dir)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("sync.lock"))?;
    file.lock()?;
    Ok(file)
}

pub fn set(vault_path: &str, config: VaultSyncConfig) -> Result<(), AppError> {
    let _lock = config_lock()?;
    let mut all = read_all()?;
    all.insert(vault_path.to_string(), config);
    write_all(all)
}

fn remove(vault_path: &str) -> Result<(), AppError> {
    let _lock = config_lock()?;
    let mut all = read_all()?;
    if all.remove(vault_path).is_some() {
        write_all(all)?;
    }
    Ok(())
}

pub fn disconnect(vault_key: &str, lock: &super::lock::SyncLock) -> Result<(), AppError> {
    remove(vault_key)?;
    super::local::clear(lock)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_config_without_auto_sync_fields_gets_defaults() {
        let cfg: SyncBackendConfig = serde_json::from_str(
            r#"{"endpoint":"http://x","region":"r","bucket":"b","prefix":"",
                "accessKey":"a","secretKey":"s","forcePathStyle":true}"#,
        )
        .unwrap();
        assert!(cfg.auto_sync);
        assert_eq!(cfg.interval_minutes, 30);
        assert!(cfg.scope.is_all());
    }

    #[test]
    fn legacy_config_without_backend_field_stays_s3() {
        let cfg: SyncBackendConfig = serde_json::from_str(
            r#"{"endpoint":"https://x","bucket":"b","accessKey":"a","secretKey":"s"}"#,
        )
        .unwrap();
        assert_eq!(cfg.backend, SyncBackendKind::S3);
    }

    #[test]
    fn webdav_config_roundtrips() {
        let cfg = SyncBackendConfig {
            backend: SyncBackendKind::Webdav,
            webdav_url: "https://dav.jianguoyun.com/dav/agentero/".into(),
            webdav_username: "u@example.com".into(),
            webdav_password: "secret".into(),
            ..SyncBackendConfig::default()
        };
        let raw = serde_json::to_string(&cfg).unwrap();
        assert!(raw.contains(r#""backend":"webdav""#));
        let back: SyncBackendConfig = serde_json::from_str(&raw).unwrap();
        assert_eq!(back, cfg);
    }

    #[test]
    fn webdav_secrets_are_masked_and_merged_back() {
        let mut cfg = SyncBackendConfig {
            backend: SyncBackendKind::Webdav,
            webdav_url: "https://dav.example.com/dav/".into(),
            webdav_username: "u".into(),
            webdav_password: "hunter2".into(),
            ..SyncBackendConfig::default()
        };
        let masked = cfg.masked();
        assert_eq!(masked.webdav_password, "*******");
        assert_eq!(cfg.webdav_password, "hunter2");
        let previous = cfg.clone();
        cfg.webdav_password = masked.webdav_password;
        cfg.merge_mask(Some(&previous));
        assert_eq!(cfg.webdav_password, "hunter2");
    }

    #[test]
    fn validate_branches_by_backend() {
        let webdav = SyncBackendConfig {
            backend: SyncBackendKind::Webdav,
            webdav_url: "https://dav.example.com/dav/".into(),
            webdav_username: "u".into(),
            webdav_password: "p".into(),
            ..SyncBackendConfig::default()
        };
        assert!(webdav.validate().is_ok());
        // S3 fields stay empty: the S3 rules must not apply to a WebDAV config.
        assert!(webdav.normalized().validate().is_ok());
        let mut webdav = SyncBackendConfig {
            backend: SyncBackendKind::Webdav,
            webdav_url: "https://dav.example.com/dav/".into(),
            webdav_username: "u".into(),
            webdav_password: "p".into(),
            ..SyncBackendConfig::default()
        };
        webdav.webdav_url = "http://dav.example.com/dav/".into();
        assert!(webdav.validate().is_err());
        webdav.webdav_url = "http://127.0.0.1:5005/agentero".into();
        assert!(webdav.validate().is_ok());
        webdav.webdav_username = String::new();
        assert!(webdav.validate().is_err());

        let mut s3 = SyncBackendConfig {
            endpoint: "https://example.r2.cloudflarestorage.com".into(),
            bucket: "b".into(),
            access_key: "a".into(),
            secret_key: "s".into(),
            ..SyncBackendConfig::default()
        };
        assert!(s3.validate().is_ok());
        // WebDAV fields stay empty: WebDAV rules must not apply to an S3 config.
        s3.endpoint = "http://example.com".into();
        assert!(s3.validate().is_err());
        s3.endpoint = "not a url".into();
        assert!(s3.validate().is_err());
    }

    #[test]
    fn normalized_snaps_unknown_interval_to_default() {
        let mut cfg = SyncBackendConfig {
            endpoint: "http://x/".into(),
            interval_minutes: 7,
            ..SyncBackendConfig::default()
        };
        cfg = cfg.normalized();
        assert_eq!(cfg.interval_minutes, 30);
        assert_eq!(cfg.endpoint, "http://x");
        cfg.interval_minutes = 60;
        assert_eq!(cfg.normalized().interval_minutes, 60);
    }

    #[test]
    fn jianguoyun_webdav_root_maps_to_the_reserved_folder() {
        for raw in [
            "https://dav.jianguoyun.com/dav",
            "https://dav.jianguoyun.com/dav/",
            "  https://dav.jianguoyun.com/dav///  ",
        ] {
            let effective = normalize_webdav_url(raw);
            assert_eq!(effective, "https://dav.jianguoyun.com/dav/agentero");
            // Idempotent: re-saving the expanded address must not move data.
            assert_eq!(normalize_webdav_url(&effective), effective);
        }
        let cfg = SyncBackendConfig {
            backend: SyncBackendKind::Webdav,
            webdav_url: "https://dav.jianguoyun.com/dav/".into(),
            ..SyncBackendConfig::default()
        };
        assert_eq!(
            cfg.normalized().webdav_url,
            "https://dav.jianguoyun.com/dav/agentero"
        );
    }

    #[test]
    fn webdav_url_normalization_touches_nothing_else() {
        for (raw, expected) in [
            (
                "https://dav.jianguoyun.com/dav/agentero/",
                "https://dav.jianguoyun.com/dav/agentero",
            ),
            (
                "https://dav.jianguoyun.com/dav/%E8%B5%84%E6%96%99",
                "https://dav.jianguoyun.com/dav/%E8%B5%84%E6%96%99",
            ),
            (
                "https://cloud.example.com/dav/",
                "https://cloud.example.com/dav",
            ),
            ("https://dav.jianguoyun.com/", "https://dav.jianguoyun.com"),
            (
                "http://127.0.0.1:5005/agentero/",
                "http://127.0.0.1:5005/agentero",
            ),
        ] {
            assert_eq!(normalize_webdav_url(raw), expected, "raw: {raw}");
        }
    }

    #[test]
    fn validate_requires_https_except_loopback() {
        let mut cfg = SyncBackendConfig {
            endpoint: "https://example.r2.cloudflarestorage.com".into(),
            bucket: "b".into(),
            access_key: "a".into(),
            secret_key: "s".into(),
            ..SyncBackendConfig::default()
        };
        assert!(cfg.validate().is_ok());
        cfg.endpoint = "http://example.com".into();
        assert!(cfg.validate().is_err());
        cfg.endpoint = "http://127.0.0.1:9000".into();
        assert!(cfg.validate().is_ok());
        cfg.endpoint = "http://localhost:9000".into();
        assert!(cfg.validate().is_ok());
        cfg.endpoint = "not a url".into();
        assert!(cfg.validate().is_err());
    }

    fn git_config(remote: &str, branch: &str) -> SyncBackendConfig {
        SyncBackendConfig {
            backend: SyncBackendKind::Git,
            git_remote: remote.into(),
            git_branch: branch.into(),
            ..SyncBackendConfig::default()
        }
    }

    #[test]
    fn git_config_roundtrips_defaults_and_normalizes() {
        let cfg: SyncBackendConfig = serde_json::from_str(r#"{"backend":"git"}"#).unwrap();
        assert_eq!(cfg.backend, SyncBackendKind::Git);
        assert_eq!(cfg.git_branch, "main");
        assert!(cfg.git_remote.is_empty());

        let cfg = git_config("  https://github.com/u/papers.git  ", "").normalized();
        assert_eq!(cfg.git_remote, "https://github.com/u/papers.git");
        assert_eq!(cfg.git_branch, "main");
        assert!(!cfg.git_allow_insecure_http);
        assert!(cfg.git_ssl_ca_info.is_empty());
        assert!(cfg.scope.is_all());
        assert_eq!(
            cfg.remote_identity(),
            "git|https://github.com/u/papers.git|main"
        );
    }

    #[test]
    fn agentero_token_is_not_persisted_and_requires_sign_in() {
        let cfg = SyncBackendConfig {
            backend: SyncBackendKind::Agentero,
            agentero_api: "https://api.agentero.app".into(),
            agentero_token: "secret-token".into(),
            ..SyncBackendConfig::default()
        }
        .normalized();
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(!json.contains("secret-token"));
        assert!(json.contains("agentero"));
        assert!(cfg.validate().is_ok());
        let mut signed_out = cfg.clone();
        signed_out.agentero_token.clear();
        assert!(signed_out.validate().is_err());
        assert_eq!(
            cfg.remote_identity(),
            "agentero|https://api.agentero.app|user|"
        );
    }

    #[test]
    fn git_remote_validation_accepts_supported_transports() {
        let local = std::env::temp_dir().join("papers.git");
        let local_slash = local.to_string_lossy().replace('\\', "/");
        let file_url = if local_slash.starts_with('/') {
            format!("file://{local_slash}")
        } else {
            format!("file:///{local_slash}")
        };
        let remotes = [
            "https://github.com/u/papers.git".to_string(),
            "ssh://git@example.com/u/papers.git".to_string(),
            "git@github.com:u/papers.git".to_string(),
            file_url,
            local.to_string_lossy().into_owned(),
            "http://127.0.0.1:9000/papers.git".to_string(),
        ];
        for remote in &remotes {
            assert!(
                git_config(remote, "main").validate().is_ok(),
                "remote {remote:?} should be accepted"
            );
        }
    }

    #[test]
    fn git_remote_validation_rejects_secrets_and_helpers() {
        for remote in [
            "https://user:secret@github.com/u/papers.git",
            "https://user@github.com/u/papers.git",
            "ssh://git:secret@example.com/u/papers.git",
            "ext::sh -c echo",
            "git://github.com/u/papers.git",
            "http://example.com/papers.git",
            "relative/path",
            "-uhttps://github.com/u/papers.git",
            "",
        ] {
            assert!(
                git_config(remote, "main").validate().is_err(),
                "remote {remote:?} must be rejected"
            );
        }
    }

    #[test]
    fn git_branch_validation_rejects_invalid_refs() {
        for branch in [
            "",
            "HEAD",
            "@",
            "-main",
            "/main",
            "main/",
            "main.",
            "main.lock",
            "a..b",
            "a@{b",
            "a//b",
            "a b",
            ".main",
            "a/.b",
            "a\\b",
            "a~b",
        ] {
            assert!(
                git_config("https://example.com/r.git", branch)
                    .validate()
                    .is_err(),
                "branch {branch:?} must be rejected"
            );
        }
        for branch in ["main", "feature/sync", "release-2026.10"] {
            assert!(
                git_config("https://example.com/r.git", branch)
                    .validate()
                    .is_ok(),
                "branch {branch:?} should be accepted"
            );
        }
    }

    #[test]
    fn git_plain_http_requires_explicit_opt_in() {
        let mut cfg = git_config("http://git.example.com/papers.git", "main");
        let err = cfg.validate().unwrap_err().to_string();
        assert!(
            err.contains("explicitly allowed"),
            "expected the intranet opt-in to be named, got {err}"
        );
        cfg.git_allow_insecure_http = true;
        assert!(cfg.validate().is_ok());
        cfg.git_remote = "http://user:secret@git.example.com/papers.git".into();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn git_ssl_ca_must_be_an_existing_absolute_file() {
        let mut cfg = git_config("https://git.example.com/papers.git", "main");
        cfg.git_ssl_ca_info = "certs/ca.pem".into();
        assert!(cfg.validate().is_err());
        cfg.git_ssl_ca_info = "-ca.pem".into();
        assert!(cfg.validate().is_err());

        let ca = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        cfg.git_ssl_ca_info = format!("  {}  ", ca.display());
        let cfg = cfg.normalized();
        assert_eq!(cfg.git_ssl_ca_info, ca.display().to_string());
        assert!(cfg.validate().is_ok());

        let mut missing = cfg.clone();
        missing.git_ssl_ca_info = ca
            .parent()
            .expect("manifest dir")
            .join("missing-agentero-ca.pem")
            .display()
            .to_string();
        assert!(missing.validate().is_err());
    }

    #[test]
    fn git_config_preserves_partial_scope() {
        let mut cfg = git_config("https://example.com/r.git", "main");
        cfg.scope = SyncScope {
            pdf: false,
            source: true,
            attachments: false,
            translation: false,
            images: false,
        };
        let scope = cfg.scope;
        assert_eq!(cfg.normalized().scope, scope);
    }

    #[test]
    fn s3_user_agent_serde_backward_compatibility_and_trimming() {
        let legacy: SyncBackendConfig = serde_json::from_str(
            r#"{"endpoint":"https://s3.example.com","bucket":"b","accessKey":"a","secretKey":"s"}"#,
        )
        .unwrap();
        assert_eq!(legacy.user_agent, None);
        let legacy_json = serde_json::to_string(&legacy).unwrap();
        assert!(!legacy_json.contains("userAgent"), "{legacy_json}");

        for blank in ["", "   ", "\t  \t"] {
            let cfg = SyncBackendConfig {
                endpoint: "https://s3.example.com".into(),
                bucket: "b".into(),
                access_key: "a".into(),
                secret_key: "s".into(),
                user_agent: Some(blank.into()),
                ..SyncBackendConfig::default()
            }
            .normalized();
            assert_eq!(
                cfg.user_agent, None,
                "blank {blank:?} must normalize to None"
            );
            assert!(cfg.validate().is_ok());
            let raw = serde_json::to_string(&cfg).unwrap();
            assert!(!raw.contains("userAgent"), "{raw}");
        }

        let configured = SyncBackendConfig {
            endpoint: "https://s3.example.com".into(),
            bucket: "b".into(),
            access_key: "a".into(),
            secret_key: "s".into(),
            user_agent: Some("  rclone/v1.70.0 \t".into()),
            ..SyncBackendConfig::default()
        }
        .normalized();
        assert_eq!(configured.user_agent.as_deref(), Some("rclone/v1.70.0"));
        assert!(configured.validate().is_ok());
        // Not a secret: masked() must leave user_agent intact in plain text.
        assert_eq!(
            configured.masked().user_agent.as_deref(),
            Some("rclone/v1.70.0")
        );
        let raw = serde_json::to_string(&configured).unwrap();
        assert!(raw.contains(r#""userAgent":"rclone/v1.70.0""#), "{raw}");
        let roundtrip: SyncBackendConfig = serde_json::from_str(&raw).unwrap();
        assert_eq!(roundtrip.user_agent.as_deref(), Some("rclone/v1.70.0"));
    }

    #[test]
    fn s3_user_agent_rejects_invalid_http_header_values() {
        for bad in [
            "rclone/v1.70.0\r\nX-Injected: 1",
            "rclone/v1.70.0\n",
            "rclone/v1.70.0\r",
            "\r\n",
            "bad\0ua",
            "bad\x07ua",
            "bad\x7fua",
        ] {
            let raw_cfg = SyncBackendConfig {
                endpoint: "https://s3.example.com".into(),
                bucket: "b".into(),
                access_key: "a".into(),
                secret_key: "s".into(),
                user_agent: Some(bad.into()),
                ..SyncBackendConfig::default()
            };
            let err = raw_cfg.validate().unwrap_err().to_string();
            assert!(
                err.contains("User-Agent"),
                "expected clear User-Agent error for {bad:?}, got {err}"
            );
            let norm_err = raw_cfg.normalized().validate().unwrap_err().to_string();
            assert!(
                norm_err.contains("User-Agent"),
                "normalized() must not strip control chars for {bad:?}, got {norm_err}"
            );
        }
    }

    #[test]
    fn s3_remote_identity_is_invariant_with_or_without_user_agent() {
        let base = SyncBackendConfig {
            endpoint: "https://s3.example.com".into(),
            bucket: "vault".into(),
            prefix: "lab".into(),
            access_key: "AKIA123".into(),
            secret_key: "secret".into(),
            user_agent: None,
            ..SyncBackendConfig::default()
        }
        .normalized();
        let mut with_rclone = base.clone();
        with_rclone.user_agent = Some("rclone/v1.70.0".into());
        let mut with_other = base.clone();
        with_other.user_agent = Some("aws-cli/2.15.0".into());

        assert_eq!(base.remote_identity(), with_rclone.remote_identity());
        assert_eq!(base.remote_identity(), with_other.remote_identity());
        assert_eq!(backend_identity(&base), backend_identity(&with_rclone));
    }

    #[test]
    fn s3_min_request_interval_ms_serde_normalization_validation_and_identity() {
        // Legacy config without minRequestIntervalMs deserializes as None and omits the key on write.
        let legacy: SyncBackendConfig = serde_json::from_str(
            r#"{"endpoint":"https://s3.example.com","bucket":"b","accessKey":"a","secretKey":"secret"}"#,
        )
        .unwrap();
        assert_eq!(legacy.min_request_interval_ms, None);
        let legacy_json = serde_json::to_string(&legacy).unwrap();
        assert!(!legacy_json.contains("minRequestIntervalMs"));

        // Some(0) normalizes to None.
        let zero = SyncBackendConfig {
            min_request_interval_ms: Some(0),
            ..legacy.clone()
        }
        .normalized();
        assert_eq!(zero.min_request_interval_ms, None);
        assert!(zero.validate().is_ok());

        // Positive value roundtrips in camelCase and remains unmasked.
        let paced = SyncBackendConfig {
            min_request_interval_ms: Some(1200),
            ..legacy.clone()
        }
        .normalized();
        assert_eq!(paced.min_request_interval_ms, Some(1200));
        assert!(paced.validate().is_ok());
        let paced_json = serde_json::to_string(&paced).unwrap();
        assert!(paced_json.contains(r#""minRequestIntervalMs":1200"#));
        let decoded: SyncBackendConfig = serde_json::from_str(&paced_json).unwrap();
        assert_eq!(decoded.min_request_interval_ms, Some(1200));

        let masked = paced.masked();
        assert_eq!(masked.min_request_interval_ms, Some(1200));
        assert_eq!(masked.secret_key, "******");

        // Boundary validation: 60_000 is allowed, 60_001 is rejected.
        let at_limit = SyncBackendConfig {
            min_request_interval_ms: Some(MAX_S3_MIN_REQUEST_INTERVAL_MS),
            ..legacy.clone()
        };
        assert!(at_limit.validate().is_ok());

        let over_limit = SyncBackendConfig {
            min_request_interval_ms: Some(MAX_S3_MIN_REQUEST_INTERVAL_MS + 1),
            ..legacy.clone()
        };
        let err = over_limit.validate().unwrap_err().to_string();
        assert!(
            err.contains("60000"),
            "expected max interval in error message, got: {err}"
        );

        // Tuning pacing must not look like switching remotes.
        assert_eq!(
            legacy.clone().normalized().remote_identity(),
            paced.remote_identity()
        );
        assert_eq!(
            backend_identity(&legacy.normalized()),
            backend_identity(&paced)
        );
    }
}
