//! Node daemon transport: SSH local-forward tunnel + loopback HTTP client.
//!
//! The daemon on the remote host listens on loopback only, so the desktop
//! reaches it through `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<node_port>`
//! spawned per remote session (the same separate-`ssh`-process shape as
//! `agent_exec`, honoring `~/.ssh/config`, agent and ProxyJump). The port
//! and bearer token are read from the remote vault's `.agentero/node.json`
//! / `node.token` over the session's SFTP filesystem. Local-sim sessions
//! skip the tunnel and hit the loopback port directly. Raw-TCP HTTP keeps
//! the client free of proxy and dependency concerns (the daemon is
//! loopback-only by design).

use crate::core::error::AppError;
use crate::features::experiments::{
    NodeClient, NodeClientFactory, NodeInfo, NodeSnapshot, NodeTarget,
};
use crate::integration::remote::{RemoteRegistry, RemoteSession, LOCAL_SIM_HOST};
use agentero_core::features::tasks::{TaskEvent, TaskRecord, TaskSpec};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

/// Request budget for one node API call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Time `ssh -L` gets to bind the local forward and reach the daemon. A cold
/// spawn takes ~150–400 ms, so the first TCP connect must not race it.
const TUNNEL_READY_TIMEOUT: Duration = Duration::from_secs(10);
/// Poll interval while waiting for the forward to accept connections.
const TUNNEL_READY_POLL: Duration = Duration::from_millis(50);

struct TunnelState {
    /// Local port of the forward (or the node's own port for local-sim).
    port: u16,
    token: String,
    child: Option<tokio::process::Child>,
}

/// Loopback API client for one remote session's node daemon.
pub struct RemoteNodeClient {
    session: Arc<RemoteSession>,
    state: Mutex<TunnelState>,
}

impl RemoteNodeClient {
    async fn ensure(&self) -> Result<(), AppError> {
        let mut state = self.state.lock().await;
        let needs_child =
            !self.session.destination.is_empty() && self.session.destination != LOCAL_SIM_HOST;
        // Read node.json + token fresh: the daemon may have restarted on a
        // different port since the last call.
        let info = read_remote_json(&self.session, ".agentero/node.json").await?;
        let node_port = info["port"].as_u64().ok_or_else(|| {
            AppError::message("node daemon info has no port; run agentero node serve")
        })? as u16;
        let token = String::from_utf8(self.session.fs.read(".agentero/node.token").await.map_err(
            |_| AppError::message("no node token in the remote vault; run agentero node serve"),
        )?)
        .map_err(|e| AppError::message(format!("node token encoding: {e}")))?
        .trim()
        .to_string();
        if token.is_empty() {
            return Err(AppError::message("node token is empty"));
        }

        if !needs_child {
            state.port = node_port;
            state.token = token;
            state.child = None;
            return Ok(());
        }

        // Restart the forward when the previous child died.
        let child_alive = match state.child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        } && state.port != 0;
        if child_alive && state.token == token {
            return Ok(());
        }
        if let Some(mut child) = state.child.take() {
            let _ = child.kill().await;
        }
        let local_port = pick_local_port().await?;
        let mut command = tokio::process::Command::new("ssh");
        for arg in self.session.options.ssh_args() {
            command.arg(arg);
        }
        command
            .arg("-N")
            .arg("-L")
            .arg(format!("127.0.0.1:{local_port}:127.0.0.1:{node_port}"))
            .arg("-o")
            .arg("BatchMode=yes")
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-o")
            .arg("ConnectTimeout=15")
            .arg("-o")
            .arg("ServerAliveInterval=15")
            .arg("-o")
            .arg("ServerAliveCountMax=3")
            .arg(&self.session.destination)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|e| AppError::message(format!("spawn ssh tunnel: {e}")))?;
        // `ssh` binds the forward asynchronously; hitting the local port first
        // reads as ECONNREFUSED and used to make every first call fail.
        if let Err(err) = wait_for_tunnel(&mut child, local_port).await {
            state.port = 0;
            return Err(err);
        }
        if let Some(mut stderr) = child.stderr.take() {
            // Keep the pipe drained so a chatty `ssh` never blocks on it.
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while matches!(stderr.read(&mut buf).await, Ok(n) if n > 0) {}
            });
        }
        state.child = Some(child);
        state.port = local_port;
        state.token = token;
        Ok(())
    }

    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        self.ensure().await?;
        let first = {
            let state = self.state.lock().await;
            http_json(state.port, method, path, Some(&state.token), body).await
        };
        match first {
            Ok(value) => Ok(value),
            Err(err) => {
                // Tunnel may have died between calls: force a re-ensure and
                // retry exactly once.
                {
                    let mut state = self.state.lock().await;
                    if let Some(mut child) = state.child.take() {
                        let _ = child.kill().await;
                    }
                    state.port = 0;
                }
                let _ = err;
                self.ensure().await?;
                let state = self.state.lock().await;
                http_json(state.port, method, path, Some(&state.token), body).await
            }
        }
    }
}

#[async_trait]
impl NodeClient for RemoteNodeClient {
    async fn info(&self) -> Result<NodeInfo, AppError> {
        let value = self.call("GET", "/v1/info", None).await?;
        Ok(NodeInfo {
            name: value["name"].as_str().unwrap_or_default().to_string(),
            version: value["version"].as_str().unwrap_or_default().to_string(),
            vault: value["vault"].as_str().unwrap_or_default().to_string(),
        })
    }

    async fn snapshot(&self) -> Result<NodeSnapshot, AppError> {
        let value = self.call("GET", "/v1/snapshot", None).await?;
        serde_json::from_value(value)
            .map_err(|e| AppError::message(format!("node snapshot decode: {e}")))
    }

    async fn submit(
        &self,
        spec: &TaskSpec,
        agent_label: &str,
        destination: &str,
        idempotency_key: Option<&str>,
    ) -> Result<TaskRecord, AppError> {
        let body = json!({
            "spec": spec,
            "agentLabel": agent_label,
            "destination": destination,
        });
        let key = idempotency_key.map(str::to_string);
        let value = self
            .call_with_key("POST", "/v1/tasks", &body, key.as_deref())
            .await?;
        parse_task(&value["task"])
    }

    async fn list(&self) -> Result<Vec<TaskRecord>, AppError> {
        let value = self.call("GET", "/v1/tasks", None).await?;
        let tasks = value["tasks"].as_array().cloned().unwrap_or_default();
        let mut records = Vec::with_capacity(tasks.len());
        for task in tasks {
            records.push(parse_task(&task)?);
        }
        Ok(records)
    }

    async fn events(&self, id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, AppError> {
        let path = format!("/v1/tasks/{id}/events?after={after_seq}");
        let value = self.call("GET", &path, None).await?;
        let events = value["events"].as_array().cloned().unwrap_or_default();
        let mut out = Vec::with_capacity(events.len());
        for event in events {
            out.push(
                serde_json::from_value(event)
                    .map_err(|e| AppError::message(format!("event decode: {e}")))?,
            );
        }
        Ok(out)
    }

    async fn cancel(&self, id: &str) -> Result<TaskRecord, AppError> {
        let value = self
            .call("POST", &format!("/v1/tasks/{id}/cancel"), None)
            .await?;
        parse_task(&value["task"])
    }
}

impl RemoteNodeClient {
    /// POST with an `Idempotency-Key` header (submit path).
    async fn call_with_key(
        &self,
        method: &str,
        path: &str,
        body: &Value,
        key: Option<&str>,
    ) -> Result<Value, AppError> {
        self.ensure().await?;
        let attempt = {
            let state = self.state.lock().await;
            http_json_key(
                state.port,
                method,
                path,
                Some(&state.token),
                Some(body),
                key,
            )
            .await
        };
        match attempt {
            Ok(value) => Ok(value),
            Err(_) => {
                {
                    let mut state = self.state.lock().await;
                    if let Some(mut child) = state.child.take() {
                        let _ = child.kill().await;
                    }
                    state.port = 0;
                }
                self.ensure().await?;
                let state = self.state.lock().await;
                http_json_key(
                    state.port,
                    method,
                    path,
                    Some(&state.token),
                    Some(body),
                    key,
                )
                .await
            }
        }
    }
}

#[async_trait]
impl NodeClientFactory for RemoteRegistry {
    async fn list_nodes(&self) -> Result<Vec<NodeTarget>, AppError> {
        Ok(self
            .list()
            .await
            .into_iter()
            .map(|session| NodeTarget {
                session_id: session.id.clone(),
                destination: session.destination.clone(),
                remote_path: session.remote_path.clone(),
                local_sim: session.destination == LOCAL_SIM_HOST,
            })
            .collect())
    }

    async fn client_for(&self, session_id: &str) -> Result<Arc<dyn NodeClient>, AppError> {
        let session = self.get(session_id).await?;
        Ok(Arc::new(RemoteNodeClient {
            session,
            state: Mutex::new(TunnelState {
                port: 0,
                token: String::new(),
                child: None,
            }),
        }))
    }
}

/// Read and decode a JSON file from the remote vault.
async fn read_remote_json(session: &RemoteSession, rel: &str) -> Result<Value, AppError> {
    let bytes = session.fs.read(rel).await.map_err(|_| {
        AppError::message("no node daemon info in the remote vault; run agentero node serve")
    })?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::message(format!("node info decode: {e}")))
}

/// Grab a free loopback port (bind :0, read it, drop). The ssh child binds
/// the forward right after; [`wait_for_tunnel`] covers the gap.
async fn pick_local_port() -> Result<u16, AppError> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| AppError::message(format!("pick tunnel port: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::message(format!("tunnel port: {e}")))?
        .port();
    drop(listener);
    Ok(port)
}

/// Wait until the local forward accepts TCP connections. `ssh -L` binds it a
/// few hundred ms after spawn; connecting earlier reads as ECONNREFUSED.
/// Fails fast when `ssh` exits (bad key, refused forward) and includes its
/// stderr tail.
async fn wait_for_tunnel(child: &mut tokio::process::Child, port: u16) -> Result<(), AppError> {
    let deadline = tokio::time::Instant::now() + TUNNEL_READY_TIMEOUT;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let mut detail = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let mut text = String::new();
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    stderr.read_to_string(&mut text),
                )
                .await;
                let text = text.trim();
                if !text.is_empty() {
                    detail = format!(": {text}");
                }
            }
            return Err(AppError::message(format!(
                "ssh tunnel exited before it was ready ({status}){detail}"
            )));
        }
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(AppError::message(format!(
                "ssh tunnel did not open 127.0.0.1:{port} within {}s; check the host, key and remote port",
                TUNNEL_READY_TIMEOUT.as_secs()
            )));
        }
        tokio::time::sleep(TUNNEL_READY_POLL).await;
    }
}

/// Minimal HTTP/1.1 JSON request over loopback (same approach as the CLI's
/// `node status` and the node crate's own tests).
async fn http_json(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
) -> Result<Value, AppError> {
    http_json_key(port, method, path, token, body, None).await
}

async fn http_json_key(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
    idempotency_key: Option<&str>,
) -> Result<Value, AppError> {
    let payload = body.map(|value| value.to_string());
    let work = exchange(port, method, path, token, &payload, idempotency_key);
    let (status, value) = tokio::time::timeout(REQUEST_TIMEOUT, work)
        .await
        .map_err(|_| AppError::message("node request timed out"))??;
    match status {
        200..=202 => Ok(value),
        401 => Err(AppError::message("node rejected the bearer token")),
        404 => Err(AppError::domain(
            "task_not_found",
            value["message"]
                .as_str()
                .unwrap_or("task not found")
                .to_string(),
        )),
        409 => Err(AppError::domain(
            "task_already_finished",
            value["message"]
                .as_str()
                .unwrap_or("task already finished")
                .to_string(),
        )),
        400 => Err(AppError::domain(
            "invalid_task",
            value["message"]
                .as_str()
                .unwrap_or("invalid task")
                .to_string(),
        )),
        other => Err(AppError::message(format!(
            "node returned {other}: {}",
            value["message"].as_str().unwrap_or_default()
        ))),
    }
}

/// One HTTP/1.1 exchange over a loopback TCP stream.
async fn exchange(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    payload: &Option<String>,
    idempotency_key: Option<&str>,
) -> Result<(u16, Value), AppError> {
    {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|e| AppError::message(format!("node tunnel unreachable: {e}")))?;
        let auth = token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        let key = idempotency_key
            .map(|key| format!("Idempotency-Key: {key}\r\n"))
            .unwrap_or_default();
        let extra = payload
            .as_ref()
            .map(|body| {
                format!(
                    "Content-Type: application/json\r\nContent-Length: {}\r\n",
                    body.len()
                )
            })
            .unwrap_or_default();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\n{auth}{key}{extra}Connection: close\r\n\r\n{}",
            payload.as_deref().unwrap_or_default()
        );
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|e| AppError::message(format!("node request write: {e}")))?;
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .await
            .map_err(|e| AppError::message(format!("node response read: {e}")))?;
        let (head, body) = response
            .split_once("\r\n\r\n")
            .ok_or_else(|| AppError::message("malformed node response"))?;
        let status: u16 = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse().ok())
            .ok_or_else(|| AppError::message("malformed node status line"))?;
        let value: Value = if body.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body.trim())
                .map_err(|e| AppError::message(format!("node body decode: {e}")))?
        };
        Ok((status, value))
    }
}

fn parse_task(value: &Value) -> Result<TaskRecord, AppError> {
    serde_json::from_value(value.clone())
        .map_err(|e| AppError::message(format!("task decode: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn picks_a_free_loopback_port() {
        let port = pick_local_port().await.unwrap();
        assert!(port > 0);
        // The port is free again after dropping the probe listener.
        let second = pick_local_port().await.unwrap();
        assert!(second > 0);
    }
}
