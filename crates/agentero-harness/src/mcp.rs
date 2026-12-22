//! External Model Context Protocol (MCP) client (`stdio` and Streamable `http`).
//!
//! Connects to external MCP servers configured in `<config>/agent/settings.json`
//! or passed by an ACP client in `session/new` / `session/load` (`mcpServers`),
//! discovers their tools via `tools/list`, and exposes each tool as
//! `mcp__<server>__<tool>` in the session's [`ToolRegistry`].

use crate::llm::ContentPart;
use crate::tools::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const INIT_TIMEOUT: Duration = Duration::from_secs(15);
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// User-configured MCP server entry in `settings.json` (`mcpServers`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    /// Stdio executable path or command name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Streamable HTTP endpoint URL (used when `command` is absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub disabled: bool,
}

/// Normalized MCP server configuration ready to connect.
#[derive(Debug, Clone)]
pub enum McpServerSpec {
    Stdio {
        name: String,
        command: PathBuf,
        args: Vec<String>,
        env: Vec<(String, String)>,
    },
    Http {
        name: String,
        url: String,
        headers: Vec<(String, String)>,
    },
}

impl McpServerSpec {
    pub fn name(&self) -> &str {
        match self {
            Self::Stdio { name, .. } | Self::Http { name, .. } => name,
        }
    }

    pub fn from_settings(entries: &BTreeMap<String, McpServerEntry>) -> Vec<Self> {
        let mut out = Vec::new();
        for (name, entry) in entries {
            if entry.disabled {
                continue;
            }
            if let Some(cmd) = entry
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(Self::Stdio {
                    name: name.clone(),
                    command: PathBuf::from(cmd),
                    args: entry.args.clone(),
                    env: entry
                        .env
                        .iter()
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                });
            } else if let Some(url) = entry
                .url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(Self::Http {
                    name: name.clone(),
                    url: url.to_string(),
                    headers: entry
                        .headers
                        .iter()
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                });
            }
        }
        out
    }

    /// True if this entry points back to Agentero's own built-in research MCP
    /// server (which the harness already bridges in-process).
    pub fn is_self_agentero_mcp(&self) -> bool {
        if !self.name().eq_ignore_ascii_case("agentero") {
            return false;
        }
        match self {
            Self::Stdio { command, args, .. } => {
                let bin = command
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default();
                (bin.eq_ignore_ascii_case("agentero") || bin.eq_ignore_ascii_case("agentero-cli"))
                    && args.iter().any(|a| a == "mcp")
            }
            Self::Http { .. } => false,
        }
    }
}

/// Sanitize a server or tool name into `[A-Za-z0-9_-]` for provider tool-name schemas.
pub fn sanitize_ident(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "tool".into()
    } else {
        trimmed.to_string()
    }
}

fn qualified_tool_name(server: &str, tool: &str) -> String {
    let s = sanitize_ident(server);
    let t = sanitize_ident(tool);
    let full = format!("mcp__{s}__{t}");
    if full.len() <= 64 {
        return full;
    }
    let s_short: String = s.chars().take(18).collect();
    // Prefix `"mcp__"` (5 bytes) + separator `"__"` (2 bytes) = 7 bytes.
    let keep_t = 64usize.saturating_sub(7 + s_short.len()).max(8);
    let t_short: String = t.chars().take(keep_t).collect();
    format!("mcp__{s_short}__{t_short}")
}

enum Transport {
    Stdio(Box<tokio::sync::Mutex<StdioConn>>),
    Http(HttpConn),
}

struct StdioConn {
    _child: agentero_core::process::ProcessTree,
    pid: Option<u32>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    /// Set to `true` while a JSON-RPC frame is in flight so cancellation or
    /// timeout mid-read/mid-write triggers a clean transport reconnect on the
    /// next call rather than reading desynced half-lines.
    broken: bool,
}

impl Drop for StdioConn {
    fn drop(&mut self) {
        crate::tools::background::kill_process_tree(self.pid);
    }
}

struct HttpConn {
    client: reqwest::Client,
    url: String,
    headers: Vec<(String, String)>,
    session_id: Mutex<Option<String>>,
    next_id: AtomicU64,
}

pub struct McpConnection {
    server_name: String,
    spec: McpServerSpec,
    cwd: PathBuf,
    transport: tokio::sync::RwLock<Transport>,
    reconnect_lock: tokio::sync::Mutex<()>,
    generation: AtomicU64,
    supports_resources: AtomicBool,
    supports_prompts: AtomicBool,
    tools_stale: AtomicBool,
}

fn build_transport(spec: &McpServerSpec, cwd: &Path) -> Result<Transport, String> {
    match spec {
        McpServerSpec::Stdio {
            name,
            command,
            args,
            env,
        } => {
            let mut cmd = Command::new(command);
            cmd.args(args)
                .current_dir(cwd)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            for secret_key in crate::tools::sandbox::SCRUBBED_ENV_VARS {
                cmd.env_remove(secret_key);
            }
            for (k, v) in env {
                cmd.env(k, v);
            }
            #[cfg(unix)]
            cmd.process_group(0);
            agentero_core::process::hide_console_window_tokio(&mut cmd);
            let mut child = agentero_core::process::ProcessTree::spawn(&mut cmd)
                .map_err(|e| format!("spawn MCP server `{name}` ({}): {e}", command.display()))?;
            let pid = child.id();
            let stdin = child
                .stdin()
                .take()
                .ok_or_else(|| format!("MCP server `{name}` has no stdin"))?;
            let stdout = child
                .stdout()
                .take()
                .ok_or_else(|| format!("MCP server `{name}` has no stdout"))?;
            Ok(Transport::Stdio(Box::new(tokio::sync::Mutex::new(
                StdioConn {
                    _child: child,
                    pid,
                    stdin,
                    stdout: BufReader::new(stdout),
                    next_id: 1,
                    broken: false,
                },
            ))))
        }
        McpServerSpec::Http { name, url, headers } => {
            let client = agentero_core::http::streaming_client(CALL_TIMEOUT)
                .map_err(|e| format!("HTTP client for MCP `{name}`: {e}"))?;
            Ok(Transport::Http(HttpConn {
                client,
                url: url.clone(),
                headers: headers.clone(),
                session_id: Mutex::new(None),
                next_id: AtomicU64::new(1),
            }))
        }
    }
}

/// True when an MCP request error indicates a transport-level drop (EOF, broken
/// pipe, I/O error, or HTTP connect/send/read failure) rather than a semantic
/// JSON-RPC application error or non-2xx HTTP response.
fn is_transport_error(err: &str) -> bool {
    if err.starts_with("MCP `") {
        return false;
    }
    err.contains("closed stdout")
        || err.contains("stdio stream corrupted")
        || err.starts_with("write to MCP ")
        || err.starts_with("flush MCP ")
        || err.starts_with("read from MCP ")
        || err.starts_with("read HTTP MCP ")
        || (err.starts_with("HTTP MCP ")
            && !err.contains(" returned ")
            && !err.contains(" SSE stream "))
        || err.to_ascii_lowercase().contains("broken pipe")
}

impl McpConnection {
    pub async fn connect(spec: &McpServerSpec, cwd: &Path) -> Result<Arc<Self>, String> {
        let transport = build_transport(spec, cwd)?;
        let conn = Self {
            server_name: spec.name().to_string(),
            spec: spec.clone(),
            cwd: cwd.to_path_buf(),
            transport: tokio::sync::RwLock::new(transport),
            reconnect_lock: tokio::sync::Mutex::new(()),
            generation: AtomicU64::new(0),
            supports_resources: AtomicBool::new(false),
            supports_prompts: AtomicBool::new(false),
            tools_stale: AtomicBool::new(false),
        };

        tokio::time::timeout(INIT_TIMEOUT, conn.initialize())
            .await
            .map_err(|_| {
                format!(
                    "MCP server `{}` timed out during initialize",
                    conn.server_name
                )
            })??;
        Ok(Arc::new(conn))
    }

    /// True if the server emitted `notifications/tools/list_changed` since the
    /// last `list_tools()` call.
    pub fn is_tools_stale(&self) -> bool {
        self.tools_stale.load(Ordering::Acquire)
    }

    /// Rebuild the underlying transport and re-run MCP `initialize`.
    pub async fn reconnect(&self) -> Result<(), String> {
        self.reconnect_inner(None).await
    }

    async fn reconnect_inner(&self, expected_gen: Option<u64>) -> Result<(), String> {
        let _reconnect_guard = self.reconnect_lock.lock().await;
        if let Some(conn_gen) = expected_gen {
            if self.generation.load(Ordering::Acquire) != conn_gen {
                // Another caller already reconnected while we waited.
                return Ok(());
            }
        }
        let fresh = build_transport(&self.spec, &self.cwd)?;
        tokio::time::timeout(INIT_TIMEOUT, self.initialize_transport(&fresh))
            .await
            .map_err(|_| {
                format!(
                    "MCP server `{}` timed out during reconnect initialize",
                    self.server_name
                )
            })??;
        {
            let mut guard = self.transport.write().await;
            *guard = fresh;
        }
        self.generation.fetch_add(1, Ordering::Release);
        log::info!(
            target: "agentero::agent",
            "Reconnected to MCP server `{}`",
            self.server_name
        );
        Ok(())
    }

    async fn initialize(&self) -> Result<(), String> {
        let guard = self.transport.read().await;
        self.initialize_transport(&guard).await
    }

    async fn initialize_transport(&self, transport: &Transport) -> Result<(), String> {
        let init_result = self
            .request_on_transport(
                transport,
                "initialize",
                &json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {
                        "name": crate::AGENT_NAME,
                        "version": crate::AGENT_VERSION,
                    }
                }),
            )
            .await?;
        if let Some(caps) = init_result.get("capabilities").and_then(Value::as_object) {
            self.supports_resources
                .store(caps.contains_key("resources"), Ordering::Relaxed);
            self.supports_prompts
                .store(caps.contains_key("prompts"), Ordering::Relaxed);
        }
        let _ = self
            .notify_on_transport(transport, "notifications/initialized", json!({}))
            .await;
        Ok(())
    }

    pub async fn list_tools(self: &Arc<Self>) -> Result<Vec<Arc<dyn Tool>>, String> {
        let mut out: Vec<Arc<dyn Tool>> = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..8 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let res = tokio::time::timeout(INIT_TIMEOUT, self.request("tools/list", params))
                .await
                .map_err(|_| {
                    format!(
                        "MCP server `{}` timed out during tools/list",
                        self.server_name
                    )
                })??;
            for item in res["tools"].as_array().into_iter().flatten() {
                let Some(orig_name) = item["name"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let exposed = qualified_tool_name(&self.server_name, orig_name);
                let desc = item["description"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(|d| format!("[MCP: {}] {}", self.server_name, d.trim()))
                    .unwrap_or_else(|| {
                        format!("Tool `{orig_name}` from MCP server `{}`", self.server_name)
                    });
                let mut schema = item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                if !schema.is_object() {
                    schema = json!({ "type": "object", "properties": {} });
                } else if schema.get("type").is_none() {
                    schema["type"] = json!("object");
                }
                let read_only = item
                    .pointer("/annotations/readOnlyHint")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                out.push(Arc::new(McpTool {
                    conn: self.clone(),
                    exposed_name: exposed,
                    remote_name: orig_name.to_string(),
                    description: desc,
                    parameters: schema,
                    read_only,
                }));
            }
            cursor = res["nextCursor"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        self.tools_stale.store(false, Ordering::Release);
        Ok(out)
    }

    async fn call_tool(&self, remote_name: &str, arguments: Value) -> Result<Value, String> {
        let args = if arguments.is_null() {
            json!({})
        } else {
            arguments
        };
        tokio::time::timeout(
            CALL_TIMEOUT,
            self.request(
                "tools/call",
                json!({
                    "name": remote_name,
                    "arguments": args,
                }),
            ),
        )
        .await
        .map_err(|_| {
            format!(
                "MCP tool `{}` on `{}` timed out after {}s",
                remote_name,
                self.server_name,
                CALL_TIMEOUT.as_secs()
            )
        })?
    }

    async fn notify_on_transport(
        &self,
        transport: &Transport,
        method: &str,
        params: Value,
    ) -> Result<(), String> {
        let packet = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        match transport {
            Transport::Stdio(lock) => {
                let mut conn = lock.lock().await;
                let mut line = serde_json::to_vec(&packet).map_err(|e| e.to_string())?;
                line.push(b'\n');
                conn.stdin
                    .write_all(&line)
                    .await
                    .map_err(|e| e.to_string())?;
                conn.stdin.flush().await.map_err(|e| e.to_string())
            }
            Transport::Http(http) => {
                let mut req = http
                    .client
                    .post(&http.url)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&packet);
                if let Some(sid) = http.session_id.lock().ok().and_then(|g| g.clone()) {
                    req = req.header("Mcp-Session-Id", sid);
                }
                for (k, v) in &http.headers {
                    req = req.header(k, v);
                }
                let _ = req.send().await;
                Ok(())
            }
        }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let conn_gen = self.generation.load(Ordering::Acquire);
        match self.request_once(method, &params).await {
            Ok(v) => Ok(v),
            Err(err) if is_transport_error(&err) => {
                log::warn!(
                    target: "agentero::agent",
                    "MCP server `{}` transport error during `{method}` ({err}); reconnecting once…",
                    self.server_name
                );
                self.reconnect_inner(Some(conn_gen)).await.map_err(|re| {
                    format!(
                        "{err} (reconnect to MCP `{}` also failed: {re})",
                        self.server_name
                    )
                })?;
                self.request_once(method, &params).await
            }
            Err(err) => Err(err),
        }
    }

    async fn request_once(&self, method: &str, params: &Value) -> Result<Value, String> {
        let guard = self.transport.read().await;
        self.request_on_transport(&guard, method, params).await
    }

    async fn request_on_transport(
        &self,
        transport: &Transport,
        method: &str,
        params: &Value,
    ) -> Result<Value, String> {
        match transport {
            Transport::Stdio(lock) => {
                let mut conn = lock.lock().await;
                if conn.broken {
                    return Err(format!(
                        "MCP server `{}` stdio stream corrupted by previous cancel/timeout",
                        self.server_name
                    ));
                }
                let id = conn.next_id;
                conn.next_id += 1;
                let packet = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                });
                let mut line = serde_json::to_vec(&packet).map_err(|e| e.to_string())?;
                line.push(b'\n');
                // Mark in-flight before I/O so dropping this future mid-frame on
                // cancel or timeout triggers a clean reconnect on the next call.
                conn.broken = true;
                conn.stdin
                    .write_all(&line)
                    .await
                    .map_err(|e| format!("write to MCP `{}`: {e}", self.server_name))?;
                conn.stdin
                    .flush()
                    .await
                    .map_err(|e| format!("flush MCP `{}`: {e}", self.server_name))?;

                let mut buf = String::new();
                loop {
                    buf.clear();
                    let n = conn
                        .stdout
                        .read_line(&mut buf)
                        .await
                        .map_err(|e| format!("read from MCP `{}`: {e}", self.server_name))?;
                    if n == 0 {
                        return Err(format!("MCP server `{}` closed stdout", self.server_name));
                    }
                    let trimmed = buf.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if msg.get("method").and_then(Value::as_str)
                        == Some("notifications/tools/list_changed")
                    {
                        log::info!(
                            target: "agentero::agent",
                            "MCP server `{}` emitted notifications/tools/list_changed",
                            self.server_name
                        );
                        self.tools_stale.store(true, Ordering::Release);
                        continue;
                    }
                    if msg.get("id").and_then(Value::as_u64) != Some(id) {
                        continue;
                    }
                    conn.broken = false;
                    return extract_rpc_result(&self.server_name, msg);
                }
            }
            Transport::Http(http) => {
                let id = http.next_id.fetch_add(1, Ordering::Relaxed);
                let packet = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                });
                let mut req = http
                    .client
                    .post(&http.url)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&packet);
                if let Some(sid) = http.session_id.lock().ok().and_then(|g| g.clone()) {
                    req = req.header("Mcp-Session-Id", sid);
                }
                for (k, v) in &http.headers {
                    req = req.header(k, v);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|e| format!("HTTP MCP `{}`: {e}", self.server_name))?;
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                    .filter(|s| !s.is_empty())
                {
                    if let Ok(mut guard) = http.session_id.lock() {
                        *guard = Some(sid.to_string());
                    }
                }
                let status = resp.status();
                let content_type = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let text = resp
                    .text()
                    .await
                    .map_err(|e| format!("read HTTP MCP `{}` body: {e}", self.server_name))?;
                if !status.is_success() {
                    return Err(format!(
                        "HTTP MCP `{}` returned {}: {}",
                        self.server_name,
                        status.as_u16(),
                        agentero_core::http::http_err_snippet(&text)
                    ));
                }
                let msg = if content_type.contains("text/event-stream") {
                    let (parsed, list_changed) = parse_sse_rpc_response(&text, id);
                    if list_changed {
                        self.tools_stale.store(true, Ordering::Release);
                    }
                    parsed.ok_or_else(|| {
                        format!(
                            "HTTP MCP `{}` SSE stream contained no JSON-RPC reply",
                            self.server_name
                        )
                    })?
                } else {
                    serde_json::from_str::<Value>(&text).map_err(|e| {
                        format!("invalid JSON from HTTP MCP `{}`: {e}", self.server_name)
                    })?
                };
                extract_rpc_result(&self.server_name, msg)
            }
        }
    }
}

fn parse_sse_rpc_response(body: &str, expected_id: u64) -> (Option<Value>, bool) {
    let mut data_lines = Vec::new();
    let mut fallback = None;
    let mut list_changed = false;
    for line in body.lines().chain(std::iter::once("")) {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if !data_lines.is_empty() {
                let joined = data_lines.join("\n");
                data_lines.clear();
                if let Ok(v) = serde_json::from_str::<Value>(&joined) {
                    if v.get("method").and_then(Value::as_str)
                        == Some("notifications/tools/list_changed")
                    {
                        list_changed = true;
                        continue;
                    }
                    if v.get("id").and_then(Value::as_u64) == Some(expected_id) {
                        return (Some(v), list_changed);
                    }
                    if v.get("result").is_some() || v.get("error").is_some() {
                        fallback = Some(v);
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start().to_string());
        }
    }
    (fallback, list_changed)
}

fn extract_rpc_result(server: &str, msg: Value) -> Result<Value, String> {
    if let Some(err) = msg.get("error") {
        let detail = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP error");
        return Err(format!("MCP `{server}`: {detail}"));
    }
    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
}

/// Connect to multiple MCP servers concurrently and return all discovered tools.
/// Unreachable servers are logged and skipped so a broken third-party server
/// never blocks opening a session.
pub async fn connect_tools(specs: &[McpServerSpec], cwd: &Path) -> Vec<Arc<dyn Tool>> {
    let filtered: Vec<&McpServerSpec> =
        specs.iter().filter(|s| !s.is_self_agentero_mcp()).collect();
    if filtered.is_empty() {
        return Vec::new();
    }
    let futures = filtered.into_iter().map(|spec| async move {
        match McpConnection::connect(spec, cwd).await {
            Ok(conn) => {
                let mut tools = match conn.list_tools().await {
                    Ok(t) => t,
                    Err(e) => {
                        log::warn!(target: "agentero::agent", "{e}");
                        Vec::new()
                    }
                };
                // Discover MCP Resources & Prompts only when advertised in server capabilities.
                if conn.supports_resources.load(Ordering::Relaxed) {
                    if let Ok(res_list) = tokio::time::timeout(
                        Duration::from_secs(5),
                        conn.request("resources/list", json!({})),
                    )
                    .await
                    .unwrap_or(Err(String::new()))
                    {
                        let resources = res_list
                            .get("resources")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if !resources.is_empty() {
                            tools.push(Arc::new(McpResourceTool {
                                conn: conn.clone(),
                                exposed_name: qualified_tool_name(
                                    &conn.server_name,
                                    "read_resource",
                                ),
                                resources_preview: resources
                                    .iter()
                                    .take(12)
                                    .filter_map(|r| r.get("uri").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join(", "),
                            }));
                        }
                    }
                }
                if conn.supports_prompts.load(Ordering::Relaxed) {
                    if let Ok(prompt_list) = tokio::time::timeout(
                        Duration::from_secs(5),
                        conn.request("prompts/list", json!({})),
                    )
                    .await
                    .unwrap_or(Err(String::new()))
                    {
                        let prompts = prompt_list
                            .get("prompts")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if !prompts.is_empty() {
                            tools.push(Arc::new(McpPromptTool {
                                conn: conn.clone(),
                                exposed_name: qualified_tool_name(&conn.server_name, "get_prompt"),
                                prompts_preview: prompts
                                    .iter()
                                    .take(12)
                                    .filter_map(|p| p.get("name").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join(", "),
                            }));
                        }
                    }
                }
                tools
            }
            Err(e) => {
                log::warn!(target: "agentero::agent", "{e}");
                Vec::new()
            }
        }
    });
    futures_util::future::join_all(futures)
        .await
        .into_iter()
        .flatten()
        .collect()
}

struct McpResourceTool {
    conn: Arc<McpConnection>,
    exposed_name: String,
    resources_preview: String,
}

#[async_trait]
impl Tool for McpResourceTool {
    fn name(&self) -> &str {
        &self.exposed_name
    }
    fn description(&self) -> String {
        format!(
            "[MCP `{}`] Read a resource by URI (or omit `uri` to list resources). Examples: {}",
            self.conn.server_name, self.resources_preview
        )
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "uri": {"type": "string", "description": "Resource URI to read; omit to list all resources."}
            },
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        match args.get("uri").and_then(Value::as_str) {
            Some(uri) => format!("{} · read {uri}", self.conn.server_name),
            None => format!("{} · list resources", self.conn.server_name),
        }
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let uri = args
            .get("uri")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let fut = async {
            if let Some(u) = uri {
                self.conn.request("resources/read", json!({"uri": u})).await
            } else {
                self.conn.request("resources/list", json!({})).await
            }
        };
        let res = tokio::select! {
            r = fut => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };
        match res {
            Ok(v) => {
                let text = serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string());
                ToolOutput::ok(ctx.cap_tool_output(
                    &self.exposed_name,
                    &text,
                    MAX_TOOL_OUTPUT_CHARS,
                ))
            }
            Err(e) => ToolOutput::error(e),
        }
    }
}

struct McpPromptTool {
    conn: Arc<McpConnection>,
    exposed_name: String,
    prompts_preview: String,
}

#[async_trait]
impl Tool for McpPromptTool {
    fn name(&self) -> &str {
        &self.exposed_name
    }
    fn description(&self) -> String {
        format!(
            "[MCP `{}`] Fetch a prompt template by name (available: {}).",
            self.conn.server_name, self.prompts_preview
        )
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Prompt name."},
                "arguments": {"type": "object", "description": "Prompt template arguments."}
            },
            "required": ["name"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let n = args.get("name").and_then(Value::as_str).unwrap_or("prompt");
        format!("{} · prompt {n}", self.conn.server_name)
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(name) = args.get("name").and_then(Value::as_str) else {
            return ToolOutput::error("missing required argument `name`");
        };
        let prompt_args = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
        let fut = self.conn.request(
            "prompts/get",
            json!({"name": name, "arguments": prompt_args}),
        );
        let res = tokio::select! {
            r = fut => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };
        match res {
            Ok(v) => {
                let text = serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string());
                ToolOutput::ok(ctx.cap_tool_output(
                    &self.exposed_name,
                    &text,
                    MAX_TOOL_OUTPUT_CHARS,
                ))
            }
            Err(e) => ToolOutput::error(e),
        }
    }
}

struct McpTool {
    conn: Arc<McpConnection>,
    exposed_name: String,
    remote_name: String,
    description: String,
    parameters: Value,
    read_only: bool,
}

#[async_trait]
impl Tool for McpTool {
    fn name(&self) -> &str {
        &self.exposed_name
    }

    fn description(&self) -> String {
        self.description.clone()
    }

    fn parameters(&self) -> Value {
        self.parameters.clone()
    }

    fn kind(&self) -> ToolKind {
        if self.read_only {
            ToolKind::Fetch
        } else {
            ToolKind::Execute
        }
    }

    fn effect(&self) -> ToolEffect {
        if self.read_only {
            ToolEffect::Read
        } else {
            ToolEffect::Exec
        }
    }

    fn title(&self, _ctx: &ToolContext, _args: &Value) -> String {
        format!("{} · {}", self.conn.server_name, self.remote_name)
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let fut = self.conn.call_tool(&self.remote_name, args);
        let res = tokio::select! {
            r = fut => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };
        match res {
            Ok(result) => format_call_result(ctx, &self.exposed_name, result),
            Err(e) => ToolOutput::error(e),
        }
    }
}

fn format_call_result(ctx: &ToolContext, label: &str, result: Value) -> ToolOutput {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut texts = Vec::new();
    let mut images = Vec::new();
    if let Some(items) = result.get("content").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        texts.push(t.to_string());
                    }
                }
                Some("image") => {
                    if let (Some(data), Some(mime)) = (
                        item.get("data").and_then(Value::as_str),
                        item.get("mimeType")
                            .or_else(|| item.get("media_type"))
                            .and_then(Value::as_str),
                    ) {
                        images.push(ContentPart::Image {
                            media_type: mime.to_string(),
                            data: data.to_string(),
                        });
                    }
                }
                Some("resource") => {
                    let uri = item
                        .pointer("/resource/uri")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if let Some(t) = item.pointer("/resource/text").and_then(Value::as_str) {
                        texts.push(format!("<resource uri=\"{uri}\">\n{t}\n</resource>"));
                    } else {
                        texts.push(format!("[MCP resource: {uri}]"));
                    }
                }
                _ => texts.push(item.to_string()),
            }
        }
    } else if !result.is_null() {
        texts.push(serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string()));
    }
    let joined = texts.join("\n");
    let body = ctx.cap_tool_output(label, &joined, MAX_TOOL_OUTPUT_CHARS);
    ToolOutput {
        content: body,
        is_error,
        diffs: Vec::new(),
        plan: None,
        images,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn connects_http_mcp_discovers_and_calls_tool() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let body = raw.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let req: Value = serde_json::from_str(body).unwrap_or_default();
                let id = req.get("id").cloned().unwrap_or(Value::Null);
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                let reply = match method {
                    "initialize" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "zotero", "version": "1.0" }
                        }
                    }),
                    "notifications/initialized" => {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                            )
                            .await;
                        continue;
                    }
                    "tools/list" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "lookup_doi",
                                "description": "Look up a DOI in Zotero",
                                "inputSchema": {
                                    "type": "object",
                                    "properties": { "doi": { "type": "string" } },
                                    "required": ["doi"]
                                },
                                "annotations": { "readOnlyHint": true }
                            }]
                        }
                    }),
                    "tools/call" => {
                        let doi = req
                            .pointer("/params/arguments/doi")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": format!("Found DOI {doi}") }],
                                "isError": false
                            }
                        })
                    }
                    _ => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
                };
                let bytes = serde_json::to_vec(&reply).unwrap();
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let specs = vec![McpServerSpec::Http {
            name: "zotero".into(),
            url: format!("http://{addr}/mcp"),
            headers: vec![],
        }];
        let tools = connect_tools(&specs, dir.path()).await;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name(), "mcp__zotero__lookup_doi");
        assert_eq!(tools[0].effect(), ToolEffect::Read);

        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let out = tools[0]
            .call(&ctx, json!({ "doi": "10.1109/CVPR52688.2022.01553" }))
            .await;
        assert!(!out.is_error);
        assert_eq!(out.content, "Found DOI 10.1109/CVPR52688.2022.01553");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn connects_stdio_mcp_and_skips_self_agentero_server() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mock-mcp.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}}}}'
      ;;
    *'"tools/list"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"ping","description":"Ping server","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}'
      ;;
    *'"tools/call"'*)
      echo '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"pong"}],"isError":false}}'
      ;;
  esac
done
"#,
        )
        .unwrap();
        let specs = vec![
            McpServerSpec::Stdio {
                name: "agentero".into(),
                command: PathBuf::from("/usr/local/bin/agentero-cli"),
                args: vec!["mcp".into()],
                env: vec![],
            },
            McpServerSpec::Stdio {
                name: "local-helper".into(),
                command: PathBuf::from("/bin/sh"),
                args: vec![script.display().to_string()],
                env: vec![],
            },
        ];
        let tools = connect_tools(&specs, dir.path()).await;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name(), "mcp__local-helper__ping");
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let out = tools[0].call(&ctx, json!({})).await;
        assert!(!out.is_error);
        assert_eq!(out.content, "pong");
    }

    #[tokio::test]
    async fn discovers_mcp_resources_and_prompts_when_advertised() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let body = raw.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let req: Value = serde_json::from_str(body).unwrap_or_default();
                let id = req.get("id").cloned().unwrap_or(Value::Null);
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                let reply = match method {
                    "initialize" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": { "tools": {}, "resources": {}, "prompts": {} }
                        }
                    }),
                    "notifications/initialized" => {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                            )
                            .await;
                        continue;
                    }
                    "tools/list" => json!({"jsonrpc": "2.0", "id": id, "result": {"tools": []}}),
                    "resources/list" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"resources": [{"uri": "lab://metrics/latest"}]}
                    }),
                    "resources/read" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"contents": [{"uri": "lab://metrics/latest", "text": "loss=0.12"}]}
                    }),
                    "prompts/list" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"prompts": [{"name": "review-checklist"}]}
                    }),
                    "prompts/get" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"messages": [{"role": "user", "content": {"type": "text", "text": "Check equations"}}]}
                    }),
                    _ => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
                };
                let bytes = serde_json::to_vec(&reply).unwrap();
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let specs = vec![McpServerSpec::Http {
            name: "lab".into(),
            url: format!("http://{addr}/mcp"),
            headers: vec![],
        }];
        let tools = connect_tools(&specs, dir.path()).await;
        let names: Vec<&str> = tools.iter().map(|t| t.name()).collect();
        assert!(names.contains(&"mcp__lab__read_resource"));
        assert!(names.contains(&"mcp__lab__get_prompt"));

        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let res_tool = tools
            .iter()
            .find(|t| t.name() == "mcp__lab__read_resource")
            .unwrap();
        let res = res_tool
            .call(&ctx, json!({"uri": "lab://metrics/latest"}))
            .await;
        assert!(!res.is_error);
        assert!(res.content.contains("loss=0.12"));

        let prompt_tool = tools
            .iter()
            .find(|t| t.name() == "mcp__lab__get_prompt")
            .unwrap();
        let pr = prompt_tool
            .call(&ctx, json!({"name": "review-checklist"}))
            .await;
        assert!(!pr.is_error);
        assert!(pr.content.contains("Check equations"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reconnects_stdio_mcp_after_server_crash() {
        assert!(is_transport_error("MCP server `demo` closed stdout"));
        assert!(is_transport_error("write to MCP `demo`: Broken pipe"));
        assert!(is_transport_error("flush MCP `demo`: Broken pipe"));
        assert!(is_transport_error("HTTP MCP `demo`: error sending request"));
        assert!(!is_transport_error("MCP server: invalid params"));
        assert!(!is_transport_error("MCP `demo`: invalid params"));
        assert!(!is_transport_error("MCP `demo`: closed stdout"));
        assert!(!is_transport_error(
            "HTTP MCP `demo` returned 400: bad request"
        ));

        let dir = tempfile::tempdir().unwrap();
        let boot_log = dir.path().join("boots.log");
        let script = dir.path().join("flaky-mcp.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
echo "boot" >> "$BOOT_LOG"
boot_num=$(wc -l < "$BOOT_LOG" | tr -d ' \t\r\n')
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}}}}\n' "$id"
      ;;
    *'"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"ping","description":"Ping","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}\n' "$id"
      ;;
    *'"trigger_err"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32602,"message":"invalid params"}}\n' "$id"
      ;;
    *'"tools/call"'*)
      if [ "$boot_num" -eq 1 ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"boot-1"}],"isError":false}}\n' "$id"
        exit 0
      else
        printf '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"boot-2"}],"isError":false}}\n' "$id"
      fi
      ;;
  esac
done
"#,
        )
        .unwrap();

        let spec = McpServerSpec::Stdio {
            name: "flaky".into(),
            command: PathBuf::from("/bin/sh"),
            args: vec![script.display().to_string()],
            env: vec![("BOOT_LOG".into(), boot_log.display().to_string())],
        };

        let conn = McpConnection::connect(&spec, dir.path()).await.unwrap();
        let tools = conn.list_tools().await.unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name(), "mcp__flaky__ping");
        assert!(!conn.is_tools_stale());

        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        // First call succeeds on boot 1, after which the server crashes/exits.
        let out1 = tools[0].call(&ctx, json!({})).await;
        assert!(!out1.is_error, "{}", out1.content);
        assert_eq!(out1.content, "boot-1");

        // Second call hits EOF/broken pipe, transparently respawns & re-initializes,
        // observes `notifications/tools/list_changed`, and succeeds on boot 2.
        let out2 = tools[0].call(&ctx, json!({})).await;
        assert!(!out2.is_error, "{}", out2.content);
        assert_eq!(out2.content, "boot-2");
        assert!(conn.is_tools_stale());
        assert_eq!(
            std::fs::read_to_string(&boot_log).unwrap().lines().count(),
            2
        );

        // Semantic JSON-RPC error must NOT trigger a reconnect.
        let out3 = tools[0].call(&ctx, json!({"trigger_err": true})).await;
        assert!(out3.is_error);
        assert!(out3.content.contains("invalid params"), "{}", out3.content);
        assert_eq!(
            std::fs::read_to_string(&boot_log).unwrap().lines().count(),
            2
        );
    }

    #[test]
    fn qualified_tool_name_never_exceeds_64_bytes() {
        let server = "very_long_academic_mcp_server_name_exceeding_limits";
        let tool = "extremely_verbose_scientific_literature_retrieval_and_citation_tool_name";
        let q = qualified_tool_name(server, tool);
        assert!(q.len() <= 64, "qualified name `{q}` len={} > 64", q.len());
        assert!(q.starts_with("mcp__"));
    }
}
