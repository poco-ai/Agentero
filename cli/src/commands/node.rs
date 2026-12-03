//! Serve the remote experiment node daemon and inspect a running one.
//!
//! `node serve` mirrors `commands::mcp`: the caller binds the socket (so the
//! actual address is printed before the server future resolves), then serves
//! until Ctrl-C / SIGTERM. `node status` reads `<vault>/.agentero/node.json`
//! and probes `/healthz` over a plain TCP HTTP request. `node token` is the
//! hidden internal helper that prints the bearer token file.

use crate::{
    error::{CliError, ExitCode},
    resolve::{resolve_vault, GlobalOpts},
};
use agentero_node::server::{self, node_info_path, node_token_path};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub async fn run(op: &str, globals: &GlobalOpts) -> Result<Value, CliError> {
    match op {
        "node serve" => serve(globals).await,
        "node status" => status(globals).await,
        "node token" => token(globals),
        "node probe" => probe(globals).await,
        _ => Err(CliError::usage(format!("unknown node command: {op}"))),
    }
}

/// Probe this machine's resources once (GPUs, load, interactive users) and
/// print the snapshot. The same code path gates task admission in the daemon.
async fn probe(globals: &GlobalOpts) -> Result<Value, CliError> {
    let vault = resolve_vault(globals)?;
    let snapshot = agentero_node::probe::probe_once(&vault).await;
    Ok(serde_json::to_value(&snapshot)
        .map_err(|e| CliError::message(format!("encode snapshot: {e}")))?)
}

async fn serve(globals: &GlobalOpts) -> Result<Value, CliError> {
    let vault = resolve_vault(globals)?;
    let state_dir = server::default_state_dir();
    let binding = server::prepare(&vault, &state_dir).await?;
    let url = format!("http://{}", binding.local_addr()?);
    if !globals.quiet {
        eprintln!("Node listening on {url}");
        eprintln!("Node token file: {}", node_token_path(&vault).display());
    }
    server::serve_until_signal(binding).await?;
    Ok(json!({"address": url}))
}

async fn status(globals: &GlobalOpts) -> Result<Value, CliError> {
    let vault = resolve_vault(globals)?;
    let path = node_info_path(&vault);
    let info: Value = serde_json::from_str(&std::fs::read_to_string(&path).map_err(|_| {
        CliError::new(
            "node_not_running",
            format!(
                "no node info at {}; run agentero node serve first",
                path.display()
            ),
            ExitCode::Unavailable,
        )
    })?)
    .map_err(|e| {
        CliError::new(
            "node_info_invalid",
            format!("invalid node info at {}: {e}", path.display()),
            ExitCode::Unavailable,
        )
    })?;
    let port = info["port"].as_u64().ok_or_else(|| {
        CliError::new(
            "node_info_invalid",
            "node info has no port",
            ExitCode::Unavailable,
        )
    })?;
    let health = healthz(port as u16).await?;
    Ok(json!({"node": info, "health": health}))
}

/// GET `/healthz` over a raw tokio TCP stream. The daemon is loopback-only,
/// so a full HTTP client dependency is not warranted.
async fn healthz(port: u16) -> Result<Value, CliError> {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| {
            CliError::new(
                "node_unreachable",
                format!("cannot reach node at 127.0.0.1:{port}: {e}"),
                ExitCode::Unavailable,
            )
        })?;
    let request = format!("GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| CliError::message(format!("healthz request failed: {e}")))?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .await
        .map_err(|e| CliError::message(format!("healthz response failed: {e}")))?;
    let (head, body) = response.split_once("\r\n\r\n").ok_or_else(|| {
        CliError::new(
            "node_unreachable",
            "malformed healthz response",
            ExitCode::Unavailable,
        )
    })?;
    let status = head.lines().next().unwrap_or_default();
    if !status.contains("200") {
        return Err(CliError::new(
            "node_unhealthy",
            format!("healthz returned {status}"),
            ExitCode::Unavailable,
        ));
    }
    serde_json::from_str(body.trim())
        .map_err(|e| CliError::message(format!("invalid healthz body: {e}")))
}

fn token(globals: &GlobalOpts) -> Result<Value, CliError> {
    let vault = resolve_vault(globals)?;
    let path = node_token_path(&vault);
    let token = std::fs::read_to_string(&path)
        .map_err(|_| {
            CliError::new(
                "node_token_missing",
                format!(
                    "no node token at {}; run agentero node serve first",
                    path.display()
                ),
                ExitCode::Vault,
            )
        })?
        .trim()
        .to_owned();
    if token.is_empty() {
        return Err(CliError::new(
            "node_token_missing",
            format!("node token at {} is empty", path.display()),
            ExitCode::Vault,
        ));
    }
    Ok(json!({"path": path.display().to_string(), "token": token}))
}
