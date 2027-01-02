//! Process-wide HTTP plumbing shared by Host features and the headless CLI:
//! proxy configuration, client factories, the product User-Agent, and
//! error-body truncation.

use crate::error::AppError;
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

/// Product User-Agent sent by Host HTTP clients by default.
///
/// The repo + mailto contacts keep Crossref / Semantic Scholar requests in
/// their polite pools.
pub const USER_AGENT: &str = concat!(
    "Agentero/",
    env!("CARGO_PKG_VERSION"),
    " (+https://github.com/poco-ai/agentero; mailto:agentero@users.noreply.github.com)"
);

/// Browser-like UA for endpoints that reject non-browser agents with HTTP 403
/// (PLOS / IEEE / Springer publisher PDFs, free web-MT endpoints). Use only
/// where a browser is deliberately impersonated; prefer [`USER_AGENT`]
/// everywhere else.
pub const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

/// Redirect cap applied by [`client`] (reqwest's own default is 10).
pub const DEFAULT_REDIRECT_LIMIT: usize = 5;

/// How many chars of an HTTP error body [`http_err_snippet`] keeps.
const ERROR_SNIPPET_CHARS: usize = 180;

static PROXY_URL: OnceLock<RwLock<Option<String>>> = OnceLock::new();
static SHARED_CLIENT: OnceLock<RwLock<Option<CachedClient>>> = OnceLock::new();
/// Cached GitHub token discovered from environment variables or `gh auth token`.
/// The token is never logged and is only attached to direct `api.github.com`
/// requests.
static GITHUB_AUTH_TOKEN: OnceLock<RwLock<CachedGithubToken>> = OnceLock::new();
/// (last detected OS system proxy, when it was checked). `None` timestamp =
/// never checked.
static SYSTEM_PROXY: OnceLock<RwLock<(Option<String>, Option<Instant>)>> = OnceLock::new();

/// The OS-level proxy can be toggled at runtime (Clash / V2RayN "system
/// proxy" mode); re-read it at most this often.
const SYSTEM_PROXY_TTL: Duration = Duration::from_secs(30);
const GITHUB_AUTH_TOKEN_TTL: Duration = Duration::from_secs(300);

struct CachedClient {
    proxy: Option<String>,
    no_proxy: String,
    client: reqwest::Client,
}

#[derive(Default)]
struct CachedGithubToken {
    token: Option<String>,
    checked_at: Option<Instant>,
}

fn proxy_slot() -> &'static RwLock<Option<String>> {
    PROXY_URL.get_or_init(|| RwLock::new(None))
}

pub fn validate_proxy(enabled: bool, url: &str) -> Result<Option<String>, AppError> {
    let normalized = url.trim().to_string();
    let next = if enabled {
        if normalized.is_empty() {
            return Err(AppError::message("network proxy URL is required"));
        }
        reqwest::Proxy::all(&normalized)
            .map_err(|e| AppError::message(format!("invalid network proxy URL: {e}")))?;
        Some(normalized)
    } else {
        None
    };

    Ok(next)
}

/// Configure the proxy used by every Host-created reqwest client.
pub fn configure_proxy(enabled: bool, url: &str) -> Result<(), AppError> {
    let next = validate_proxy(enabled, url)?;
    let mut guard = proxy_slot()
        .write()
        .map_err(|_| AppError::message("network proxy lock poisoned"))?;
    if *guard == next {
        return Ok(());
    }
    *guard = next;
    drop(guard);
    if let Some(slot) = SHARED_CLIENT.get() {
        if let Ok(mut cached) = slot.write() {
            *cached = None;
        }
    }
    Ok(())
}

fn cached_slot() -> &'static RwLock<Option<CachedClient>> {
    SHARED_CLIENT.get_or_init(|| RwLock::new(None))
}

/// The OS system proxy selected by Agentero's fallback policy.
///
/// - Windows: reads WinINET `ProxyEnable` / `ProxyServer` from HKCU.
/// - macOS: reads active HTTP / HTTPS / SOCKS proxy settings from `scutil --proxy`.
/// - Linux: reads `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (upper and lower case).
///
/// Reqwest 0.12 also offers native discovery through `system-proxy`, but its
/// matcher does not expose the selected URL for settings or child processes.
/// Keep this small adapter for those consumers and our dynamic TTL; delegate
/// URL validation and HTTP routing to `reqwest::Proxy::all`.
pub fn system_proxy_url() -> Option<String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = hkcu
            .open_subkey_with_flags(
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                KEY_READ,
            )
            .ok()?;
        let enabled: u32 = key.get_value("ProxyEnable").ok()?;
        if enabled == 0 {
            return None;
        }
        let server: String = key.get_value("ProxyServer").ok()?;
        parse_windows_proxy_server(&server)
    }
    #[cfg(target_os = "macos")]
    {
        let output = crate::process::ProcessSpec::new("/usr/sbin/scutil")
            .arg("--proxy")
            .timeout(Duration::from_secs(5))
            .run_output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8(output.stdout).ok()?;
        parse_macos_scutil_proxy(&text)
    }
    #[cfg(target_os = "linux")]
    {
        env_proxy_url()
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn format_proxy_host_port(scheme: &str, host: &str, port: &str) -> String {
    let host = host.trim();
    let port = port.trim();
    if host.contains("://") {
        if host.rsplit(':').next().is_some_and(|p| p == port) {
            return host.to_string();
        }
        return format!("{host}:{port}");
    }
    if host.contains(':') && !host.starts_with('[') {
        format!("{scheme}://[{host}]:{port}")
    } else {
        format!("{scheme}://{host}:{port}")
    }
}

/// Parse `scutil --proxy` output on macOS and select the highest-priority
/// enabled proxy (`http` > `https` > `socks`).
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_macos_scutil_proxy(text: &str) -> Option<String> {
    let mut http_enable = false;
    let mut http_host = None;
    let mut http_port = None;
    let mut https_enable = false;
    let mut https_host = None;
    let mut https_port = None;
    let mut socks_enable = false;
    let mut socks_host = None;
    let mut socks_port = None;
    let mut in_array = false;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if in_array {
            if line == "}" {
                in_array = false;
            }
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if value.starts_with("<array>") {
            in_array = true;
            continue;
        }
        if value.starts_with("<dictionary>") || value == "}" {
            continue;
        }
        match key {
            "HTTPEnable" => http_enable = value == "1",
            "HTTPProxy" if !value.is_empty() => http_host = Some(value),
            "HTTPPort" if !value.is_empty() && value != "0" => http_port = Some(value),
            "HTTPSEnable" => https_enable = value == "1",
            "HTTPSProxy" if !value.is_empty() => https_host = Some(value),
            "HTTPSPort" if !value.is_empty() && value != "0" => https_port = Some(value),
            "SOCKSEnable" => socks_enable = value == "1",
            "SOCKSProxy" if !value.is_empty() => socks_host = Some(value),
            "SOCKSPort" if !value.is_empty() && value != "0" => socks_port = Some(value),
            _ => {}
        }
    }

    if http_enable {
        if let (Some(host), Some(port)) = (http_host, http_port) {
            return Some(format_proxy_host_port("http", host, port));
        }
    }
    // Like Windows `https=`, macOS `HTTPSProxy` names an HTTP CONNECT proxy for
    // HTTPS targets, so the proxy itself is reached over `http://`.
    if https_enable {
        if let (Some(host), Some(port)) = (https_host, https_port) {
            return Some(format_proxy_host_port("http", host, port));
        }
    }
    if socks_enable {
        if let (Some(host), Some(port)) = (socks_host, socks_port) {
            return Some(format_proxy_host_port("socks5h", host, port));
        }
    }
    None
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn normalize_env_proxy(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = with_proxy_scheme(trimmed, "http");
    reqwest::Proxy::all(&candidate).ok().map(|_| candidate)
}

#[cfg(target_os = "linux")]
fn env_proxy_url() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(value) = std::env::var(key) {
            if let Some(proxy) = normalize_env_proxy(&value) {
                return Some(proxy);
            }
        }
    }
    None
}

/// Parse the Windows `ProxyServer` registry value: either a bare `host:port`
/// or `http=host:port;https=host:port;socks=host:port`.
// Only called from the Windows branch + unit tests; keep it compiled (and
// tested) on every platform.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_windows_proxy_server(server: &str) -> Option<String> {
    let trimmed = server.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return Some(with_proxy_scheme(trimmed, "http"));
    }
    let mut http = None;
    let mut https = None;
    let mut socks = None;
    for part in trimmed.split(';') {
        let Some((kind, value)) = part.split_once('=') else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match kind.trim().to_ascii_lowercase().as_str() {
            "http" => http = Some(value),
            "https" => https = Some(value),
            "socks" => socks = Some(value),
            _ => {}
        }
    }
    // The `http=`/`https=` keys name which traffic a proxy serves, not how the
    // proxy itself is reached — the proxy is contacted over plain HTTP (HTTPS
    // targets tunnel via CONNECT). So both map to an `http://` proxy URL;
    // returning `https://` would make reqwest TLS-handshake with a plain HTTP
    // proxy and fail. Prefer the `http=` entry, then `https=`.
    http.or(https)
        .map(|v| with_proxy_scheme(v, "http"))
        .or_else(|| socks.map(|v| with_proxy_scheme(v, "socks5h")))
}

#[cfg_attr(not(any(windows, target_os = "linux", test)), allow(dead_code))]
fn with_proxy_scheme(value: &str, default_scheme: &str) -> String {
    if value.contains("://") {
        value.to_string()
    } else {
        format!("{default_scheme}://{value}")
    }
}

/// TTL-cached [`system_proxy_url`] so request paths only touch the registry
/// every [`SYSTEM_PROXY_TTL`].
fn system_proxy_cached() -> Option<String> {
    let slot = SYSTEM_PROXY.get_or_init(|| RwLock::new((None, None)));
    if let Ok(guard) = slot.read() {
        if guard.1.is_some_and(|t| t.elapsed() < SYSTEM_PROXY_TTL) {
            return guard.0.clone();
        }
    }
    let detected = system_proxy_url();
    if let Ok(mut guard) = slot.write() {
        *guard = (detected.clone(), Some(Instant::now()));
    }
    detected
}

/// The proxy every Host-created client should use: the explicit setting when
/// enabled, otherwise the detected system proxy. Also the value forwarded to
/// Host-spawned subprocesses so in-app and CLI network behavior match.
pub fn effective_proxy_url() -> Option<String> {
    if let Ok(guard) = proxy_slot().read() {
        if guard.is_some() {
            return guard.clone();
        }
    }
    system_proxy_cached()
}

/// A process-wide reqwest client so TLS sessions and HTTP keep-alive survive
/// across plaza / Cool Papers requests. Rebuilt when the effective proxy
/// changes (explicit setting or detected system proxy).
pub fn shared_client() -> Result<reqwest::Client, AppError> {
    let proxy = effective_proxy_url();
    let no_proxy = effective_no_proxy_list();
    {
        let guard = cached_slot()
            .read()
            .map_err(|_| AppError::message("network client lock poisoned"))?;
        if let Some(cached) = guard.as_ref() {
            if cached.proxy == proxy && cached.no_proxy == no_proxy {
                return Ok(cached.client.clone());
            }
        }
    }
    // Build from the same snapshot used as the cache key. A settings change
    // between two effective_proxy_url calls must not label a new client with
    // the previous proxy.
    let client = client_builder_with_proxy_and_no_proxy(proxy.as_deref(), &no_proxy)
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(8)
        .redirect(reqwest::redirect::Policy::limited(DEFAULT_REDIRECT_LIMIT))
        .build()
        .map_err(|e| AppError::message(format!("http client: {e}")))?;
    let mut guard = cached_slot()
        .write()
        .map_err(|_| AppError::message("network client lock poisoned"))?;
    if let Some(cached) = guard.as_ref() {
        if cached.proxy == proxy && cached.no_proxy == no_proxy {
            return Ok(cached.client.clone());
        }
    }
    *guard = Some(CachedClient {
        proxy,
        no_proxy,
        client: client.clone(),
    });
    Ok(client)
}

/// Build a reqwest client builder with the current process-wide proxy.
///
/// Prefer [`client`] / [`client_with`]; reach for this directly only when a
/// flow must deviate from their defaults (e.g. no timeout at all).
pub fn client_builder() -> reqwest::ClientBuilder {
    let proxy = effective_proxy_url();
    client_builder_with_proxy(proxy.as_deref())
}

const LOOPBACK_NO_PROXY_ENTRIES: [&str; 3] = ["localhost", "127.0.0.0/8", "::1"];

fn client_builder_with_proxy(proxy: Option<&str>) -> reqwest::ClientBuilder {
    let no_proxy = effective_no_proxy_list();
    client_builder_with_proxy_and_no_proxy(proxy, &no_proxy)
}

fn client_builder_with_proxy_and_no_proxy(
    proxy: Option<&str>,
    no_proxy_list: &str,
) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    // `hyper-util`'s `NoProxy` only handles `*` in its domain matcher, not its
    // IP matcher, so literal IPs (e.g. `[::ffff:127.0.0.1]` or IP-addressed
    // MinIO endpoints) would still route through the proxy unless we disable
    // proxying directly.
    if no_proxy_list.split(',').any(|entry| entry.trim() == "*") {
        return builder.no_proxy();
    }
    match proxy {
        Some(url) => match reqwest::Proxy::all(url) {
            Ok(proxy) => {
                builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy_list)))
            }
            Err(error) => {
                log::error!(target: "agentero::network", "invalid configured proxy: {error}");
                builder
            }
        },
        None => builder,
    }
}

/// Loopback destinations never go through the proxy: a self-hosted service on
/// this machine (MinerU behind an SSH tunnel, Ollama) is unreachable through a
/// proxy in global mode, and the OS system proxy bypasses them too. Any
/// `NO_PROXY` / `no_proxy` environment entries are merged in so explicit host
/// or domain bypasses (e.g. direct S3 endpoints) are respected too.
fn effective_no_proxy_list() -> String {
    let upper = std::env::var("NO_PROXY").ok();
    let lower = std::env::var("no_proxy").ok();
    merge_no_proxy_entries(upper.as_deref(), lower.as_deref())
}

fn merge_no_proxy_entries(upper: Option<&str>, lower: Option<&str>) -> String {
    let mut entries: Vec<&str> = LOOPBACK_NO_PROXY_ENTRIES.to_vec();
    for raw in [upper, lower].into_iter().flatten() {
        for item in raw.split(',') {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !entries
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(trimmed))
            {
                entries.push(trimmed);
            }
        }
    }
    entries.join(",")
}

/// Standard Host HTTP client: [`USER_AGENT`], the configured proxy, `timeout`,
/// and at most [`DEFAULT_REDIRECT_LIMIT`] redirects.
///
/// `timeout` is a total deadline from connect until the body finishes. A
/// response that keeps producing bytes past that deadline is cut off. Streaming
/// callers use [`streaming_client`] instead.
pub fn client(timeout: Duration) -> Result<reqwest::Client, AppError> {
    client_with(timeout, DEFAULT_REDIRECT_LIMIT, USER_AGENT)
}

/// Client for a body that may outlive a one-shot deadline.
///
/// `idle` bounds connect and each read. The read budget resets after every
/// successful read, so a stream that keeps producing output is not cut off
/// just because the whole request has been open for a while. Silence longer
/// than `idle` still fails.
pub fn streaming_client(idle: Duration) -> Result<reqwest::Client, AppError> {
    client_builder()
        .connect_timeout(idle)
        .read_timeout(idle)
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(DEFAULT_REDIRECT_LIMIT))
        .build()
        .map_err(|e| AppError::message(format!("http client: {e}")))
}

/// [`client`] with an explicit redirect cap and User-Agent — for deeper
/// redirect chains (model / asset downloads) or browser impersonation
/// ([`BROWSER_USER_AGENT`]).
pub fn client_with(
    timeout: Duration,
    redirect_limit: usize,
    user_agent: &str,
) -> Result<reqwest::Client, AppError> {
    client_builder()
        .timeout(timeout)
        .user_agent(user_agent)
        .redirect(reqwest::redirect::Policy::limited(redirect_limit))
        .build()
        .map_err(|e| AppError::message(format!("http client: {e}")))
}

/// [`client_with`] impersonating a browser with a cookie jar.
///
/// Article origins (and the WAFs in front of them) answer bot User-Agents with
/// 403 + `Set-Cookie` + a JS reload stub; keeping the jar lets the retried
/// request pass, so callers that fetch a reader-facing page use this client.
pub fn browser_client(timeout: Duration) -> Result<reqwest::Client, AppError> {
    client_builder()
        .timeout(timeout)
        .user_agent(BROWSER_USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(DEFAULT_REDIRECT_LIMIT))
        .cookie_store(true)
        .build()
        .map_err(|e| AppError::message(format!("http client: {e}")))
}

/// True when a 403 body is a tiny JS-reload challenge stub rather than a real
/// error page (e.g. `<script>window.location.href="/"</script>` plus an empty
/// shell, with the challenge cookie delivered via `Set-Cookie`).
pub fn looks_like_js_challenge(body: &[u8]) -> bool {
    if body.len() > 8 * 1024 {
        return false;
    }
    String::from_utf8_lossy(body).contains("window.location")
}

/// First [`ERROR_SNIPPET_CHARS`] chars of an HTTP response body, for embedding
/// in error messages.
pub fn http_err_snippet(text: &str) -> String {
    text.chars().take(ERROR_SNIPPET_CHARS).collect()
}

/// Add the local GitHub CLI / env token to direct GitHub REST API requests.
pub fn with_github_api_auth(
    request: reqwest::RequestBuilder,
    url: &str,
) -> reqwest::RequestBuilder {
    if !is_direct_github_api_url(url) {
        return request;
    }
    match github_auth_token() {
        Some(token) => request.bearer_auth(token),
        None => request,
    }
}

fn is_direct_github_api_url(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .as_deref()
        == Some("api.github.com")
}

fn github_auth_token() -> Option<String> {
    let slot = GITHUB_AUTH_TOKEN.get_or_init(|| RwLock::new(CachedGithubToken::default()));
    if let Ok(guard) = slot.read() {
        if guard
            .checked_at
            .is_some_and(|t| t.elapsed() < GITHUB_AUTH_TOKEN_TTL)
        {
            return guard.token.clone();
        }
    }

    let token = discover_github_auth_token();
    if let Ok(mut guard) = slot.write() {
        *guard = CachedGithubToken {
            token: token.clone(),
            checked_at: Some(Instant::now()),
        };
    }
    token
}

fn discover_github_auth_token() -> Option<String> {
    for key in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(token) = std::env::var(key) {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }

    let gh = crate::process::resolve_command("gh")?;
    let output = crate::process::ProcessSpec::new(gh)
        .args(["auth", "token", "--hostname", "github.com"])
        .in_agent_scratch_dir()
        .timeout(Duration::from_secs(10))
        .run_output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let token = String::from_utf8(output.stdout).ok()?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static NO_PROXY_ENV_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();

    struct NoProxyEnvGuard {
        upper: Option<String>,
        #[cfg(not(windows))]
        lower: Option<String>,
    }

    impl NoProxyEnvGuard {
        fn set(upper: Option<&str>, lower: Option<&str>) -> Self {
            let prev = Self {
                upper: std::env::var("NO_PROXY").ok(),
                #[cfg(not(windows))]
                lower: std::env::var("no_proxy").ok(),
            };
            #[cfg(windows)]
            {
                // Windows environment variable names are case-insensitive, so
                // `NO_PROXY` and `no_proxy` refer to the same entry.
                match (upper, lower) {
                    (Some(v), _) => std::env::set_var("NO_PROXY", v),
                    (None, Some(v)) => std::env::set_var("no_proxy", v),
                    (None, None) => std::env::remove_var("NO_PROXY"),
                }
            }
            #[cfg(not(windows))]
            {
                match upper {
                    Some(v) => std::env::set_var("NO_PROXY", v),
                    None => std::env::remove_var("NO_PROXY"),
                }
                match lower {
                    Some(v) => std::env::set_var("no_proxy", v),
                    None => std::env::remove_var("no_proxy"),
                }
            }
            prev
        }
    }

    impl Drop for NoProxyEnvGuard {
        fn drop(&mut self) {
            #[cfg(windows)]
            {
                match &self.upper {
                    Some(v) => std::env::set_var("NO_PROXY", v),
                    None => std::env::remove_var("NO_PROXY"),
                }
            }
            #[cfg(not(windows))]
            {
                match &self.upper {
                    Some(v) => std::env::set_var("NO_PROXY", v),
                    None => std::env::remove_var("NO_PROXY"),
                }
                match &self.lower {
                    Some(v) => std::env::set_var("no_proxy", v),
                    None => std::env::remove_var("no_proxy"),
                }
            }
        }
    }

    #[test]
    fn merges_no_proxy_entries_with_loopback_defaults() {
        assert_eq!(
            merge_no_proxy_entries(None, None),
            "localhost,127.0.0.0/8,::1"
        );
        assert_eq!(
            merge_no_proxy_entries(Some(""), Some(" ,  , ")),
            "localhost,127.0.0.0/8,::1"
        );
        assert_eq!(
            merge_no_proxy_entries(Some(".internal.example"), None),
            "localhost,127.0.0.0/8,::1,.internal.example"
        );
        assert_eq!(
            merge_no_proxy_entries(
                Some(" s3.internal.example , , .internal.example "),
                Some("LOCALHOST, example.org, .internal.example"),
            ),
            "localhost,127.0.0.0/8,::1,s3.internal.example,.internal.example,example.org"
        );
    }

    #[tokio::test]
    async fn no_proxy_env_bypasses_matching_host_and_keeps_loopback() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = origin.accept() {
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ndirect",
                    );
                }
            }
        });

        let proxy_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", proxy_listener.local_addr().unwrap());
        let proxy_hits = Arc::new(AtomicUsize::new(0));
        let proxy_hits_thread = proxy_hits.clone();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = proxy_listener.accept() {
                proxy_hits_thread.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 7\r\nconnection: close\r\n\r\nproxied",
                );
            }
        });

        let client = {
            let _lock = NO_PROXY_ENV_LOCK
                .get_or_init(|| std::sync::Mutex::new(()))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _env = NoProxyEnvGuard::set(Some(".internal.example"), None);
            client_builder_with_proxy(Some(&proxy_url))
                .resolve("s3.internal.example", origin_addr)
                .resolve("other.example.test", origin_addr)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
        };

        let s3_body = client
            .get(format!(
                "http://s3.internal.example:{}/bucket",
                origin_addr.port()
            ))
            .send()
            .await
            .expect("host matching NO_PROXY should bypass the proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(s3_body, "direct");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

        let loopback_body = client
            .get(format!("http://127.0.0.1:{}/v1/health", origin_addr.port()))
            .send()
            .await
            .expect("loopback request should still bypass the proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(loopback_body, "direct");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

        let proxied_body = client
            .get(format!(
                "http://other.example.test:{}/external",
                origin_addr.port()
            ))
            .send()
            .await
            .expect("host outside NO_PROXY should still use the proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(proxied_body, "proxied");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn lowercase_no_proxy_env_bypasses_matching_host() {
        use std::io::{Read, Write};

        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = origin.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ndirect",
                );
            }
        });

        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", dead.local_addr().unwrap());
        drop(dead);

        let client = {
            let _lock = NO_PROXY_ENV_LOCK
                .get_or_init(|| std::sync::Mutex::new(()))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _env = NoProxyEnvGuard::set(None, Some(" , s3.internal.example , "));
            client_builder_with_proxy(Some(&proxy_url))
                .resolve("s3.internal.example", origin_addr)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
        };

        let body = client
            .get(format!(
                "http://s3.internal.example:{}/direct",
                origin_addr.port()
            ))
            .send()
            .await
            .expect("host matching lowercase no_proxy should bypass the proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(body, "direct");
    }

    #[tokio::test]
    async fn wildcard_no_proxy_bypasses_domains_and_ip_literals() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let can_connect_v4_mapped_v6 = std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::new(
                std::net::IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()),
                origin_addr.port(),
            ),
            Duration::from_millis(200),
        )
        .is_ok();
        if can_connect_v4_mapped_v6 {
            let _ = origin.accept();
        }
        let expected_accepts = if can_connect_v4_mapped_v6 { 3 } else { 2 };
        std::thread::spawn(move || {
            for _ in 0..expected_accepts {
                if let Ok((mut stream, _)) = origin.accept() {
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ndirect",
                    );
                }
            }
        });

        let proxy_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", proxy_listener.local_addr().unwrap());
        let proxy_hits = Arc::new(AtomicUsize::new(0));
        let proxy_hits_thread = proxy_hits.clone();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = proxy_listener.accept() {
                proxy_hits_thread.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 7\r\nconnection: close\r\n\r\nproxied",
                );
            }
        });

        let client = {
            let _lock = NO_PROXY_ENV_LOCK
                .get_or_init(|| std::sync::Mutex::new(()))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _env = NoProxyEnvGuard::set(Some(" , * , "), None);
            client_builder_with_proxy(Some(&proxy_url))
                .resolve("other.example.test", origin_addr)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
        };

        let domain_body = client
            .get(format!(
                "http://other.example.test:{}/wildcard-domain",
                origin_addr.port()
            ))
            .send()
            .await
            .expect("domain should bypass proxy under NO_PROXY=*")
            .text()
            .await
            .unwrap();
        assert_eq!(domain_body, "direct");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

        let ipv4_body = client
            .get(format!(
                "http://127.0.0.1:{}/wildcard-ipv4",
                origin_addr.port()
            ))
            .send()
            .await
            .expect("IPv4 literal should bypass proxy under NO_PROXY=*")
            .text()
            .await
            .unwrap();
        assert_eq!(ipv4_body, "direct");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

        // Always issue the `[::ffff:127.0.0.1]` request so it proves the proxy
        // is not contacted even if the OS forbids IPv4-mapped IPv6 connects.
        let v4_mapped_v6_res = client
            .get(format!(
                "http://[::ffff:127.0.0.1]:{}/wildcard-v4-mapped-v6",
                origin_addr.port()
            ))
            .send()
            .await;
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);
        if can_connect_v4_mapped_v6 {
            let body = v4_mapped_v6_res
                .expect("IPv4-mapped IPv6 literal should bypass proxy under NO_PROXY=*")
                .text()
                .await
                .unwrap();
            assert_eq!(body, "direct");
        }
    }

    /// #866: a loopback service answers even when the proxy is unreachable.
    #[tokio::test]
    async fn loopback_requests_bypass_the_proxy() {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = server.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            }
        });
        // A proxy port nothing listens on: any proxied request fails.
        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy = format!("http://{}", dead.local_addr().unwrap());
        drop(dead);
        let client = client_builder_with_proxy(Some(&proxy))
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let body = client
            .get(format!("http://127.0.0.1:{port}/v1/health"))
            .send()
            .await
            .expect("loopback request should not use the proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");
    }

    #[test]
    fn accepts_supported_proxy_urls() {
        for url in [
            "http://127.0.0.1:7890",
            "https://proxy.example.test:8443",
            "socks5h://127.0.0.1:1080",
        ] {
            configure_proxy(true, url).expect("proxy URL should be accepted");
        }
        configure_proxy(false, "").expect("proxy should be disabled");
    }

    #[test]
    fn rejects_enabled_empty_proxy() {
        let error = configure_proxy(true, " ").expect_err("empty proxy should fail");
        assert!(error.to_string().contains("proxy URL is required"));
    }

    #[test]
    fn parses_windows_proxy_server_forms() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            parse_windows_proxy_server(
                "http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808"
            )
            .as_deref(),
            Some("http://127.0.0.1:10809")
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:10808").as_deref(),
            Some("socks5h://127.0.0.1:10808")
        );
        assert_eq!(
            parse_windows_proxy_server("https=proxy.local:8443").as_deref(),
            // https= still yields an http:// proxy URL (see fn comment).
            Some("http://proxy.local:8443")
        );
        assert_eq!(parse_windows_proxy_server("  ").as_deref(), None);
    }

    #[test]
    fn parses_macos_scutil_proxy_forms() {
        let clash = "\
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}";
        assert_eq!(
            parse_macos_scutil_proxy(clash).as_deref(),
            Some("http://127.0.0.1:7890")
        );

        let https_only = "\
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : proxy.local
}";
        assert_eq!(
            parse_macos_scutil_proxy(https_only).as_deref(),
            Some("http://proxy.local:8443")
        );

        let socks_only = "\
<dictionary> {
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : ::1
}";
        assert_eq!(
            parse_macos_scutil_proxy(socks_only).as_deref(),
            Some("socks5h://[::1]:1080")
        );

        let disabled = "\
<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
}";
        assert_eq!(parse_macos_scutil_proxy(disabled), None);
        assert_eq!(parse_macos_scutil_proxy(""), None);
    }

    #[test]
    fn normalizes_env_proxy_values() {
        assert_eq!(
            normalize_env_proxy("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            normalize_env_proxy(" http://127.0.0.1:7890 ").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            normalize_env_proxy("socks5h://127.0.0.1:1080").as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert_eq!(normalize_env_proxy("   "), None);
    }

    #[test]
    fn snippet_truncates_long_bodies() {
        let body = "x".repeat(ERROR_SNIPPET_CHARS + 40);
        assert_eq!(http_err_snippet(&body).len(), ERROR_SNIPPET_CHARS);
        assert_eq!(http_err_snippet("short body"), "short body");
    }

    #[test]
    fn github_api_auth_only_targets_direct_api_host() {
        assert!(is_direct_github_api_url("https://api.github.com/repos/o/r"));
        assert!(!is_direct_github_api_url(
            "https://codeload.github.com/o/r/tar.gz/main"
        ));
    }

    fn chunked_headers(stream: &mut std::net::TcpStream) {
        use std::io::Write;
        stream
            .write_all(b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n")
            .unwrap();
        stream.flush().unwrap();
    }

    fn write_chunk(stream: &mut std::net::TcpStream, data: &[u8]) {
        use std::io::Write;
        write!(stream, "{:x}\r\n", data.len()).unwrap();
        stream.write_all(data).unwrap();
        stream.write_all(b"\r\n").unwrap();
        stream.flush().unwrap();
    }

    fn read_request(stream: &mut std::net::TcpStream) {
        use std::io::Read;
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
    }

    /// A quiet body dies on the read budget. A body that keeps arriving may
    /// outlive that same budget.
    #[tokio::test]
    async fn streaming_client_bounds_silence_not_total_duration() {
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let silent_port = silent.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = silent.accept() {
                read_request(&mut stream);
                chunked_headers(&mut stream);
                std::thread::sleep(Duration::from_millis(900));
            }
        });
        let idle = Duration::from_millis(300);
        let client = streaming_client(idle).unwrap();
        let err = client
            .get(format!("http://127.0.0.1:{silent_port}/quiet"))
            .send()
            .await
            .expect("headers arrive before the body goes quiet")
            .bytes()
            .await
            .unwrap_err();
        assert!(err.is_timeout(), "{err}");

        let live = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let live_port = live.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = live.accept() {
                read_request(&mut stream);
                chunked_headers(&mut stream);
                for _ in 0..6 {
                    std::thread::sleep(Duration::from_millis(120));
                    write_chunk(&mut stream, b"x");
                }
                write_chunk(&mut stream, b"");
            }
        });
        let started = Instant::now();
        let body = client
            .get(format!("http://127.0.0.1:{live_port}/dribble"))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .expect("bytes that keep arriving must outlive one idle window");
        assert_eq!(&body[..], b"xxxxxx");
        assert!(started.elapsed() > idle);
    }
}
