//! Desktop workspace tools: open papers / notes / citations, split views,
//! list views, open feature windows.
//!
//! These talk to a running Agentero desktop through its workspace mailbox
//! (the same request/reply channel `agentero app …` uses). They are only
//! registered when a desktop endpoint is live, so headless and cloud sessions
//! never see them. UI navigation changes no data, so the tools are `Read`.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput};
use agentero_core::features::open_request::desktop::{
    active_endpoint, private_dir, write_packet, WorkspaceReply, WorkspaceRequest,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long to wait for the desktop to acknowledge a request.
const REPLY_TIMEOUT: Duration = Duration::from_secs(50);

/// True when a desktop workspace endpoint or hosted turn grant is reachable.
pub fn desktop_available() -> bool {
    active_endpoint().is_some()
        || std::env::var_os("AGENTERO_CLI_GRANT").is_some()
        || std::env::var_os("AGENTERO_TURN").is_some()
}

pub struct DesktopTool {
    name: &'static str,
    route: &'static str,
    description: &'static str,
    parameters: fn() -> Value,
    /// Whether the request must name the session's Vault.
    needs_vault: bool,
    /// Whether the request requires an active desktop turn token (`app_present`).
    requires_turn: bool,
}

pub fn desktop_tools() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(DesktopTool {
            name: "app_open",
            route: "app open",
            description: "Open or focus a resource in the Agentero desktop for the user: a Vault-relative \
                path, a paper ID, or an `agentero://cite/…` citation (opens the source at the cited \
                passage). Use it to show the user the evidence you are discussing.",
            parameters: || {
                json!({
                    "type": "object",
                    "properties": {
                        "target": {"type": "string", "description": "Vault-relative path, paper ID or citation URI. Omit to focus the Vault."}
                    },
                    "additionalProperties": false
                })
            },
            needs_vault: true,
            requires_turn: false,
        }),
        Arc::new(DesktopTool {
            name: "app_split",
            route: "app split",
            description: "Open a resource beside another desktop view (side-by-side reading, e.g. two \
                papers). `beside` is a view ID from `app_views`; defaults to the active view.",
            parameters: || {
                json!({
                    "type": "object",
                    "properties": {
                        "target": {"type": "string", "description": "Vault-relative path, paper ID or citation URI."},
                        "beside": {"type": "string", "description": "View ID to split from."},
                        "direction": {"type": "string", "enum": ["right", "left", "above", "below", "within"]},
                        "window": {"type": "string", "description": "Desktop window label."}
                    },
                    "additionalProperties": false
                })
            },
            needs_vault: true,
            requires_turn: false,
        }),
        Arc::new(DesktopTool {
            name: "app_views",
            route: "app views",
            description: "List the desktop windows and open views (IDs, paths, which is active). Use it to \
                see what the user is looking at.",
            parameters: || {
                json!({
                    "type": "object",
                    "properties": {
                        "window": {"type": "string", "description": "Desktop window label."}
                    },
                    "additionalProperties": false
                })
            },
            needs_vault: false,
            requires_turn: false,
        }),
        Arc::new(DesktopTool {
            name: "app_window",
            route: "app window",
            description: "Open a desktop feature window: `settings` (optionally a `section`), `agent` or \
                `annotations`.",
            parameters: || {
                json!({
                    "type": "object",
                    "properties": {
                        "feature": {"type": "string", "enum": ["settings", "agent", "annotations"]},
                        "section": {"type": "string", "description": "Settings section (settings only)."}
                    },
                    "required": ["feature"],
                    "additionalProperties": false
                })
            },
            needs_vault: false,
            requires_turn: false,
        }),
        Arc::new(DesktopTool {
            name: "app_present",
            route: "app present",
            description: "Present one or more Vault-relative deliverable files (notes, reports, tables, \
                figures, scripts) as interactive cards in the user's chat turn. Call this after creating \
                or updating files you want to hand off as deliverables.",
            parameters: || {
                json!({
                    "type": "object",
                    "properties": {
                        "paths": {
                            "type": "array",
                            "items": {"type": "string"},
                            "minItems": 1,
                            "description": "Vault-relative paths of files to present."
                        },
                        "title": {
                            "type": "string",
                            "description": "Optional card title (single-file deliverables only)."
                        }
                    },
                    "required": ["paths"],
                    "additionalProperties": false
                })
            },
            needs_vault: true,
            requires_turn: true,
        }),
    ]
}

/// Send one workspace request and wait for the reply.
pub async fn send(
    route: &str,
    args: Value,
    vault: Option<PathBuf>,
    token: Option<String>,
) -> Result<Value, String> {
    let endpoint = active_endpoint()
        .or_else(|| {
            if token.is_some() {
                vault.as_ref().and_then(|v| {
                    let ipc = v.join(".agentero").join("ipc");
                    std::fs::create_dir_all(&ipc).ok()?;
                    Some(ipc)
                })
            } else {
                None
            }
        })
        .ok_or("the Agentero desktop is not running")?;
    send_to(&endpoint, route, args, vault, token, REPLY_TIMEOUT).await
}

/// Send one workspace request to a specific mailbox directory (exposed for tests).
pub async fn send_to(
    endpoint: &Path,
    route: &str,
    args: Value,
    vault: Option<PathBuf>,
    token: Option<String>,
    timeout: Duration,
) -> Result<Value, String> {
    let dir = private_dir(Some(endpoint), "request-").map_err(|e| e.to_string())?;
    let id = dir
        .path()
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let request = WorkspaceRequest {
        id: id.clone(),
        route: route.to_string(),
        vault: vault.map(|v| v.display().to_string()),
        token,
        args,
    };
    write_packet(dir.path(), "request", &request).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    let reply_path = dir.path().join("reply");
    while Instant::now() < deadline {
        match std::fs::File::open(&reply_path) {
            Ok(file) => {
                let reply: WorkspaceReply =
                    serde_json::from_reader(file).map_err(|e| e.to_string())?;
                if reply.id != id {
                    return Err("unexpected desktop response".into());
                }
                if let Some(error) = reply.error {
                    return Err(error);
                }
                if let Some(code) = reply.value["error_code"].as_str() {
                    return Err(format!(
                        "{code}: {}",
                        reply.value["message"].as_str().unwrap_or(code)
                    ));
                }
                return Ok(reply.value);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Err("the desktop did not acknowledge the request in time".into())
}

#[async_trait]
impl Tool for DesktopTool {
    fn name(&self) -> &str {
        self.name
    }
    fn description(&self) -> String {
        self.description
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }
    fn parameters(&self) -> Value {
        (self.parameters)()
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Other
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let target = args
            .get("target")
            .or_else(|| args.get("feature"))
            .and_then(Value::as_str)
            .map(|t| {
                if t.starts_with("agentero://cite/") {
                    " citation".to_string()
                } else {
                    format!(" {}", t.chars().take(60).collect::<String>())
                }
            })
            .unwrap_or_default();
        match self.name {
            "app_open" => format!("Open{target}"),
            "app_split" => format!("Open beside{target}"),
            "app_views" => "List desktop views".into(),
            "app_present" => {
                let first = args
                    .get("paths")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .unwrap_or("deliverable");
                format!("Present {first}")
            }
            _ => format!("Open window{target}"),
        }
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let mut args = if args.is_null() { json!({}) } else { args };
        let vault = if self.needs_vault {
            match &ctx.vault {
                Some(v) => Some(v.clone()),
                None => return ToolOutput::error("this session is not bound to a Vault"),
            }
        } else {
            None
        };
        let token = ctx.current_turn_token();
        if self.requires_turn && token.is_none() {
            return ToolOutput::error(
                "`app_present` is only available during an active Agentero desktop chat turn",
            );
        }
        if self.name == "app_present" {
            normalize_present_args(&mut args, vault.as_deref());
        }
        let request = send(self.route, args, vault, token);
        let result = tokio::select! {
            r = request => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };
        match result {
            Ok(value) => ToolOutput::ok(serde_json::to_string_pretty(&value).unwrap_or_default()),
            Err(e) => ToolOutput::error(e),
        }
    }
}

fn normalize_present_args(args: &mut Value, vault: Option<&Path>) {
    let Some(obj) = args.as_object_mut() else {
        return;
    };
    let mut count = 0usize;
    if let Some(paths) = obj.get_mut("paths").and_then(Value::as_array_mut) {
        count = paths.len();
        if let Some(vault) = vault {
            for item in paths.iter_mut() {
                if let Some(raw) = item.as_str() {
                    if let Ok(rel) = Path::new(raw).strip_prefix(vault) {
                        *item = json!(rel.to_string_lossy().replace('\\', "/"));
                    }
                }
            }
        }
    }
    let drop_title = match obj.get("title").and_then(Value::as_str) {
        Some(t) => t.trim().is_empty() || count != 1,
        None => obj.contains_key("title"),
    };
    if drop_title {
        obj.remove("title");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_are_read_only_with_object_schemas() {
        for tool in desktop_tools() {
            assert_eq!(tool.effect(), ToolEffect::Read);
            assert_eq!(tool.parameters()["type"], "object");
            assert!(!tool.description().contains("  "));
        }
    }

    #[tokio::test]
    async fn mailbox_round_trip_and_domain_error() {
        let endpoint = tempfile::tempdir().unwrap();
        let ep = endpoint.path().to_path_buf();
        let responder = tokio::spawn(async move {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Ok(entries) = std::fs::read_dir(&ep) {
                    for entry in entries.flatten() {
                        let req_file = entry.path().join("request");
                        if let Ok(bytes) = std::fs::read(&req_file) {
                            let req: WorkspaceRequest = serde_json::from_slice(&bytes).unwrap();
                            let reply = if req.route == "app views" {
                                WorkspaceReply {
                                    id: req.id,
                                    value: json!({"items": [{"id": "view-1", "path": "notes/a.md"}]}),
                                    error: None,
                                }
                            } else {
                                WorkspaceReply {
                                    id: req.id,
                                    value: json!({"error_code": "not_found", "message": "missing target"}),
                                    error: None,
                                }
                            };
                            write_packet(&entry.path(), "reply", &reply).unwrap();
                            return;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        });

        let ok = send_to(
            endpoint.path(),
            "app views",
            json!({}),
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(ok["items"][0]["id"], "view-1");
        responder.await.unwrap();

        // Second call: domain error formatting.
        let ep2 = endpoint.path().to_path_buf();
        tokio::spawn(async move {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Ok(entries) = std::fs::read_dir(&ep2) {
                    for entry in entries.flatten() {
                        let req_file = entry.path().join("request");
                        let reply_file = entry.path().join("reply");
                        if req_file.exists() && !reply_file.exists() {
                            let req: WorkspaceRequest =
                                serde_json::from_slice(&std::fs::read(&req_file).unwrap()).unwrap();
                            let reply = WorkspaceReply {
                                id: req.id,
                                value: json!({"error_code": "not_found", "message": "missing target"}),
                                error: None,
                            };
                            write_packet(&entry.path(), "reply", &reply).unwrap();
                            return;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        });
        let err = send_to(
            endpoint.path(),
            "app open",
            json!({"target": "nope.pdf"}),
            Some(PathBuf::from("/vault")),
            Some("turn-tok-1".into()),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "not_found: missing target");
    }

    #[test]
    fn normalizes_present_paths_and_multi_file_title() {
        let vault = Path::new("/tmp/my-vault");
        let mut args = json!({
            "paths": ["/tmp/my-vault/notes/a.md", "notes/b.md"],
            "title": "Ignored for multi-file"
        });
        normalize_present_args(&mut args, Some(vault));
        assert_eq!(args["paths"], json!(["notes/a.md", "notes/b.md"]));
        assert!(args.get("title").is_none());
    }
}
