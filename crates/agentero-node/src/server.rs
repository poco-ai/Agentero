//! Loopback HTTP server of the node daemon (bearer token guarded).
//!
//! Mirrors the MCP HTTP transport's shape: loopback-only bind, constant-time
//! bearer compare, temp-file-then-rename token generation, and graceful
//! shutdown on Ctrl-C / SIGTERM. Stage 1 serves `/healthz` unauthenticated
//! plus `/v1/info`, `/v1/tasks` and `/v1/tasks/{id}` from the journal.

use crate::journal::{TaskJournal, JOURNAL_FILE};
use agentero_core::error::AppError;
use axum::{
    extract::{Path as RouteParam, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

/// Default listen address. When the port is busy, the daemon falls back to
/// an ephemeral port and records the actual port in `node.json`.
pub const DEFAULT_LISTEN: &str = "127.0.0.1:8790";

/// Name of the daemon info file inside `vault/.agentero/`.
pub const NODE_INFO_FILE: &str = "node.json";

/// Name of the bearer token file inside `vault/.agentero/`.
pub const NODE_TOKEN_FILE: &str = "node.token";

/// `vault/.agentero/node.json` — port, version and pid of the running daemon.
pub fn node_info_path(vault: &Path) -> PathBuf {
    vault.join(".agentero").join(NODE_INFO_FILE)
}

/// `vault/.agentero/node.token` — persistent bearer token.
pub fn node_token_path(vault: &Path) -> PathBuf {
    vault.join(".agentero").join(NODE_TOKEN_FILE)
}

/// Daemon state dir: XDG `state_dir` on platforms that define one, otherwise
/// `~/.local/state/agentero-node`.
pub fn default_state_dir() -> PathBuf {
    match dirs::state_dir() {
        Some(dir) => dir.join("agentero-node"),
        None => match dirs::home_dir() {
            Some(home) => home.join(".local").join("state").join("agentero-node"),
            None => PathBuf::from(".local").join("state").join("agentero-node"),
        },
    }
}

/// Parse `127.0.0.1:8790` or `[::1]:8790`. Port zero requests an ephemeral
/// port. Non-loopback addresses are rejected.
pub fn parse_loopback_listen(raw: &str) -> Result<SocketAddr, AppError> {
    let addr: SocketAddr = raw.parse().map_err(|_| {
        AppError::message("listen must be a loopback socket such as 127.0.0.1:8790 or [::1]:8790")
    })?;
    if !addr.ip().is_loopback() {
        return Err(AppError::message(
            "the node listens on loopback only (127.0.0.1 or ::1)",
        ));
    }
    Ok(addr)
}

fn generate_token() -> String {
    // 32 random bytes as 64 lowercase hex characters.
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// Read the daemon's bearer token, creating the file on first use. Concurrent
/// creators race on `persist_noclobber`; the loser re-reads the winner's file.
fn ensure_token(path: &Path) -> Result<String, AppError> {
    let read = || -> Result<String, AppError> {
        let token = std::fs::read_to_string(path)?;
        let token = token.trim();
        if token.is_empty() {
            return Err(AppError::message("node token file is empty"));
        }
        Ok(token.to_owned())
    };
    if path.exists() {
        return read();
    }
    let dir = path.parent().expect("token directory");
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    let token = generate_token();
    writeln!(file, "{token}")?;
    match file.persist_noclobber(path) {
        Ok(_) => {
            restrict_permissions(path);
            Ok(token)
        }
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => read(),
        Err(err) => Err(err.error.into()),
    }
}

/// The token grants full task access; keep it owner-readable.
#[cfg(unix)]
fn restrict_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) {}

/// Write `vault/.agentero/node.json` (port, version, pid) atomically.
fn write_node_info(vault: &Path, port: u16) -> Result<(), AppError> {
    let dir = vault.join(".agentero");
    std::fs::create_dir_all(&dir)?;
    let body = json!({
        "port": port,
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
    });
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer_pretty(tmp.as_file_mut(), &body)?;
    tmp.persist(&dir.join(NODE_INFO_FILE))
        .map_err(|e| e.error)?;
    Ok(())
}

/// Shared handler state: the vault path and the journal behind a mutex
/// (rusqlite connections are `Send` but not `Sync`).
struct NodeState {
    vault: PathBuf,
    journal: Mutex<TaskJournal>,
}

impl NodeState {
    fn with_journal<T>(
        &self,
        run: impl FnOnce(&TaskJournal) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let journal = self.journal.lock().unwrap_or_else(|e| e.into_inner());
        run(&journal)
    }
}

/// A daemon ready to serve: bound listener, open journal and token.
pub struct NodeBinding {
    vault: PathBuf,
    listener: TcpListener,
    journal: TaskJournal,
    token: String,
}

impl NodeBinding {
    /// The address the listener actually bound.
    pub fn local_addr(&self) -> Result<SocketAddr, AppError> {
        self.listener
            .local_addr()
            .map_err(|e| AppError::message(format!("node listener address: {e}")))
    }
}

/// Bind the loopback listener, write `node.json`, ensure the token file and
/// open the journal at `<state_dir>/journal.db`. Everything [`serve`]-family
/// functions need is returned in the [`NodeBinding`].
pub async fn prepare(vault: &Path, state_dir: &Path) -> Result<NodeBinding, AppError> {
    std::fs::create_dir_all(state_dir)?;
    let journal = TaskJournal::open(&state_dir.join(JOURNAL_FILE))?;
    let listener = bind_listener().await?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::message(format!("node listener address: {e}")))?
        .port();
    write_node_info(vault, port)?;
    let token = ensure_token(&node_token_path(vault))?;
    if token.trim().is_empty() {
        return Err(AppError::message("node bearer token is empty"));
    }
    Ok(NodeBinding {
        vault: vault.to_path_buf(),
        listener,
        journal,
        token,
    })
}

/// Bind the default port; fall back to an ephemeral port when it is taken.
async fn bind_listener() -> Result<TcpListener, AppError> {
    let default = parse_loopback_listen(DEFAULT_LISTEN)?;
    match TcpListener::bind(default).await {
        Ok(listener) => Ok(listener),
        Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
            log::warn!(
                target: "agentero::node",
                "port {} is busy, picking an ephemeral port",
                default.port()
            );
            TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| AppError::message(format!("bind node listener: {e}")))
        }
        Err(err) => Err(AppError::message(format!("bind node listener: {err}"))),
    }
}

/// Serve the vault's tasks from `state_dir` until Ctrl-C, or SIGTERM on Unix.
///
/// One-shot convenience: binds (default port, ephemeral fallback), writes
/// `node.json`, ensures the token, opens the journal, then serves.
pub async fn serve(vault: PathBuf, state_dir: PathBuf) -> Result<(), AppError> {
    let binding = prepare(&vault, &state_dir).await?;
    serve_until_signal(binding).await
}

/// Serve `binding` until Ctrl-C, or SIGTERM on Unix.
pub async fn serve_until_signal(binding: NodeBinding) -> Result<(), AppError> {
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = shutdown_tx.send(());
    });
    serve_binding(binding, shutdown_rx).await
}

/// Serve `binding` until the shutdown channel resolves.
async fn serve_binding(
    binding: NodeBinding,
    shutdown_rx: oneshot::Receiver<()>,
) -> Result<(), AppError> {
    let NodeBinding {
        vault,
        listener,
        journal,
        token,
    } = binding;
    let state = Arc::new(NodeState {
        vault,
        journal: Mutex::new(journal),
    });
    let app = router(state, token)?;
    let bound = listener
        .local_addr()
        .unwrap_or_else(|_| DEFAULT_LISTEN.parse().expect("default listen address"));
    log::info!(target: "agentero::node", "node listening on http://{bound}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = shutdown_rx.await;
        })
        .await
        .map_err(|e| AppError::message(format!("node server: {e}")))
}

fn router(state: Arc<NodeState>, token: String) -> Result<Router, AppError> {
    if token.trim().is_empty() {
        return Err(AppError::message("node bearer token is empty"));
    }
    let token = Arc::new(token);
    let protected = Router::new()
        .route("/v1/info", get(info))
        .route("/v1/tasks", get(list_tasks))
        .route("/v1/tasks/{id}", get(get_task))
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let token = Arc::clone(&token);
            async move {
                let supplied = req
                    .headers()
                    .get(header::AUTHORIZATION)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.split_once(' '))
                    .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
                    .map(|(_, token)| token);
                if !supplied
                    .is_some_and(|value| bool::from(value.as_bytes().ct_eq(token.as_bytes())))
                {
                    return (
                        StatusCode::UNAUTHORIZED,
                        [(header::WWW_AUTHENTICATE, "Bearer")],
                        Json(json!({"error": "unauthorized"})),
                    )
                        .into_response();
                }
                next.run(req).await
            }
        }));
    Ok(Router::new()
        .route("/healthz", get(healthz))
        .merge(protected)
        .fallback(not_found)
        .with_state(state))
}

async fn healthz() -> Json<Value> {
    Json(json!({"ok": true}))
}

async fn info(State(state): State<Arc<NodeState>>) -> Json<Value> {
    Json(json!({
        "name": "agentero-node",
        "version": env!("CARGO_PKG_VERSION"),
        "vault": state.vault.display().to_string(),
    }))
}

async fn list_tasks(State(state): State<Arc<NodeState>>) -> Response {
    match state.with_journal(|journal| journal.list_tasks()) {
        Ok(tasks) => Json(json!({"tasks": tasks})).into_response(),
        Err(err) => internal_error(err),
    }
}

async fn get_task(
    State(state): State<Arc<NodeState>>,
    RouteParam(id): RouteParam<String>,
) -> Response {
    match state.with_journal(|journal| journal.get_task(&id)) {
        Ok(Some(record)) => Json(record).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "task_not_found"})),
        )
            .into_response(),
        Err(err) => internal_error(err),
    }
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({"error": "not_found"}))).into_response()
}

fn internal_error(err: AppError) -> Response {
    log::error!(target: "agentero::node", "request failed: {err}");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"error": "internal"})),
    )
        .into_response()
}

async fn shutdown_signal() {
    #[cfg(all(unix, not(any(target_os = "ios", target_os = "android"))))]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(term) => term,
            Err(err) => {
                log::warn!(target: "agentero::node", "SIGTERM handler unavailable: {err}");
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(any(not(unix), target_os = "ios", target_os = "android"))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn temp_roots() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let state = dir.path().join("state");
        (dir, vault, state)
    }

    #[test]
    fn parse_loopback_listen_rejects_non_loopback() {
        assert!(parse_loopback_listen("127.0.0.1:8790").is_ok());
        assert!(parse_loopback_listen("[::1]:8790").is_ok());
        assert!(parse_loopback_listen("127.0.0.1:0").is_ok());
        for raw in ["0.0.0.0:8790", "192.168.1.5:8790", "localhost:8790", "8790"] {
            assert!(parse_loopback_listen(raw).is_err(), "{raw}");
        }
    }

    #[tokio::test]
    async fn prepare_writes_info_and_persists_token() {
        let (_dir, vault, state) = temp_roots();
        let binding = prepare(&vault, &state).await.unwrap();
        let port = binding.local_addr().unwrap().port();

        let info: Value =
            serde_json::from_str(&std::fs::read_to_string(node_info_path(&vault)).unwrap())
                .unwrap();
        assert_eq!(info["port"], port);
        assert_eq!(info["version"], env!("CARGO_PKG_VERSION"));
        assert!(info["pid"].is_number());
        assert!(state.join(JOURNAL_FILE).is_file());

        let token = binding.token;
        assert_eq!(token.len(), 64);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));

        // A second prepare reuses the persisted token instead of rotating it.
        let second = prepare(&vault, &state).await.unwrap();
        assert_eq!(second.token, token);
    }

    /// Minimal HTTP/1.1 GET over a raw TCP stream; the node serves loopback
    /// only, so the CLI's status check needs no full HTTP client.
    async fn http_get(addr: SocketAddr, target: &str, token: Option<&str>) -> (u16, Value) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let auth = match token {
            Some(token) => format!("Authorization: Bearer {token}\r\n"),
            None => String::new(),
        };
        let request =
            format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n{auth}Connection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let (head, body) = response.split_once("\r\n\r\n").expect("header separator");
        let status: u16 = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse().ok())
            .expect("status line");
        let body = body.trim();
        let value = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).expect("JSON body")
        };
        (status, value)
    }

    #[tokio::test]
    async fn routes_require_bearer_token_and_serve_journal_data() {
        let (_dir, vault, state) = temp_roots();
        let binding = prepare(&vault, &state).await.unwrap();
        let addr = binding.local_addr().unwrap();
        let token = binding.token.clone();
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let server = tokio::spawn(serve_binding(binding, shutdown_rx));

        // Unauthenticated health check works; protected routes need the token.
        let (status, body) = http_get(addr, "/healthz", None).await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);

        let (status, body) = http_get(addr, "/v1/info", None).await;
        assert_eq!(status, 401);
        assert_eq!(body["error"], "unauthorized");

        let (status, body) = http_get(addr, "/v1/info", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["name"], "agentero-node");
        assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(body["vault"], vault.display().to_string());

        let (status, body) = http_get(addr, "/v1/tasks", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["tasks"].as_array().map(Vec::len), Some(0));

        let (status, body) = http_get(addr, "/v1/tasks/exp-000000000001", Some(&token)).await;
        assert_eq!(status, 404);
        assert_eq!(body["error"], "task_not_found");

        // Wrong token is still 401, unknown paths 404.
        let (status, _) = http_get(addr, "/v1/info", Some("wrong-token")).await;
        assert_eq!(status, 401);
        let (status, body) = http_get(addr, "/v1/nothing", Some(&token)).await;
        assert_eq!(status, 404);
        assert_eq!(body["error"], "not_found");

        // A journaled task shows up in the listing and by id.
        let journal = TaskJournal::open(&state.join(JOURNAL_FILE)).unwrap();
        let record = record_fixture("exp-000000000001");
        journal.upsert_task(&record, None).unwrap();
        drop(journal);
        let (status, body) = http_get(addr, "/v1/tasks", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["tasks"].as_array().map(Vec::len), Some(1));
        let (status, body) = http_get(addr, "/v1/tasks/exp-000000000001", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["id"], "exp-000000000001");
        assert_eq!(body["spec"]["launch"]["program"], "python");

        drop(shutdown_tx);
        server.await.unwrap().unwrap();
    }

    fn record_fixture(id: &str) -> agentero_core::features::tasks::TaskRecord {
        use agentero_core::features::tasks::{
            ExperimentId, LaunchSpec, NodeRef, ResourceReqs, TaskSpec, TaskStatus, TaskTimes,
        };
        agentero_core::features::tasks::TaskRecord {
            id: ExperimentId::new(id),
            title: None,
            created_at: "2026-12-03T00:00:00.000Z".to_string(),
            spec: TaskSpec {
                prompt: "sweep".to_string(),
                title: None,
                launch: LaunchSpec {
                    program: "python".to_string(),
                    args: vec!["main.py".to_string()],
                    env: Default::default(),
                },
                resources: ResourceReqs::default(),
                max_duration_secs: 3600,
            },
            status: TaskStatus::Running,
            status_reason: None,
            node: NodeRef {
                destination: "gpu-box".to_string(),
                vault_path: "/srv/vault".to_string(),
            },
            agent_label: "lab-agent".to_string(),
            artifacts: Vec::new(),
            result: None,
            timestamps: TaskTimes::default(),
        }
    }
}
