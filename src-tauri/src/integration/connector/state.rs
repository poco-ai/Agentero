//! Process-wide connector server state and lifecycle.

use super::server;
use crate::core::error::AppError;
use agentero_core::features::paper::with_paper_target;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

/// Default Zotero Connector port (must match official extension default).
/// Canonical value lives in `features::system::settings` (persisted `connectorPort`
/// default); the connector re-exports it for its bind default.
pub use crate::features::system::settings::DEFAULT_CONNECTOR_PORT;

const CONNECTOR_API_VERSION: &str = "2";
const AGENTERO_CONNECTOR_VERSION: &str = "0.1.0-agentero";
const RETRY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorErrorCode {
    PortInUse,
    BindFailed,
    ServerStopped,
    InvalidPort,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    pub enabled: bool,
    pub listening: bool,
    pub port: u16,
    pub bound_address: Option<String>,
    pub last_error: Option<String>,
    pub last_error_code: Option<ConnectorErrorCode>,
    pub vault_path: Option<String>,
    pub parent_dir: String,
    pub active_attachments: Vec<ConnectorProgress>,
}

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorItemSaved {
    pub vault_path: String,
    pub window_label: String,
    pub path: String,
    pub id: String,
    pub title: String,
    pub deduped: bool,
    pub session_id: String,
}

#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorProgress {
    pub vault_path: String,
    pub window_label: String,
    pub key: String,
    pub session_id: String,
    pub path: String,
    pub title: String,
    pub status: ConnectorAttachmentStatus,
    pub progress: Option<i32>,
    pub detail: Option<String>,
    pub error: Option<String>,
}

#[derive(specta::Type, Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorAttachmentStatus {
    Running,
    Completed,
    Failed,
}

#[derive(Debug, Clone)]
pub struct ProgressAttachment {
    pub id: String,
    pub title: String,
    pub content_type: String,
    pub progress: i32,
}

#[derive(Debug, Clone)]
pub struct ProgressItem {
    pub id: serde_json::Value,
    pub title: String,
    pub item_type: String,
    pub attachments: Vec<ProgressAttachment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentPhase {
    AwaitingBrowserOrResolver,
    WritingBrowser,
    WritingFallback,
    TerminalSuccess,
    TerminalFailure,
}

impl AttachmentPhase {
    fn is_terminal(self) -> bool {
        matches!(self, Self::TerminalSuccess | Self::TerminalFailure)
    }
}

/// Fixed at the same time as the initial metadata import. Keep the original
/// spelling for window routing, but use the resolved root for all local IO.
#[derive(Clone, Debug)]
pub struct SessionTarget {
    pub handle: String,
    pub vault_path: String,
    pub window_label: String,
    pub parent_dir: String,
    /// Held by all operations using this session, including during finalization.
    pub io_gate: Arc<AsyncMutex<()>>,
}

#[derive(Debug)]
pub struct SaveSession {
    pub target: SessionTarget,
    pub created: std::time::Instant,
    pub items: Vec<ProgressItem>,
    pub done: bool,
    /// Latest collection-picker target waiting to be applied after attachment IO.
    pub desired_parent: Option<String>,
    /// Paper folders created in this session (vault-relative), for updateSession moves.
    pub paper_paths: Vec<String>,
    /// Connector item id (stringified) → paper folder path; resolves `saveAttachment` `parentItemID`.
    pub item_map: HashMap<String, String>,
    /// Stable across a collection move; a new folder at the old path has a different identity.
    local_identities: HashMap<String, String>,
    /// Per-item primary attachment acquisition state. Deduped items are excluded.
    pub attachment_phase: HashMap<String, AttachmentPhase>,
    /// Attachment handlers currently writing into session-owned paper folders.
    pub active_writers: usize,
    /// Completion events held until every new item has a stable final path.
    pub pending_saved: Vec<ConnectorItemSaved>,
    /// Paper folders whose `RecognizeMetadata` job owns the layout follow-up;
    /// the connector finalizer must not queue one for the placeholder path.
    pub pending_recognition: std::collections::HashSet<String>,
    pub initial_finalized: bool,
}

impl SaveSession {
    fn paper_for(&self, item_id: Option<&str>) -> Option<&str> {
        if let Some(path) = item_id.and_then(|id| self.item_map.get(id)) {
            return Some(path);
        }
        // Legacy callers may omit a parent or supply a snapshot URL. Only an
        // unambiguous session permits fallback.
        let mut paths = self.item_map.values();
        let path = paths.next()?;
        paths.all(|other| other == path).then_some(path.as_str())
    }
}

struct Inner {
    enabled: bool,
    listening: bool,
    port: u16,
    last_error: Option<String>,
    last_error_code: Option<ConnectorErrorCode>,
    /// Invalidates status updates from an older server or bind attempt.
    generation: u64,
    /// Local absolute path or `remote:<sessionId>` handle.
    vault_handle: Option<String>,
    parent_dir: String,
    /// Cancels both the listener and pending retries when the server should stop.
    shutdown_tx: Option<oneshot::Sender<()>>,
    sessions: HashMap<String, SaveSession>,
    window_label: String,
    active_attachments: HashMap<String, ConnectorProgress>,
    app: Option<AppHandle>,
}

/// Callback registered by the app shell to dispatch Word macro HTTP commands
/// without coupling `integration::connector` directly to `integration::word`.
pub type WordCommandHandler = Arc<dyn Fn(AppHandle, String) -> Result<(), String> + Send + Sync>;

/// Shared controller managed by Tauri (`app.manage`).
pub struct ConnectorController {
    inner: Mutex<Inner>,
    /// Serializes settings commands, including the first bind attempt.
    lifecycle: AsyncMutex<()>,
    /// Fast path for handlers without locking the full struct for vault checks.
    running: AtomicBool,
    /// Remote vault registry (injected at app start) for `remote:…` saves.
    remote_registry: Mutex<Option<Arc<crate::integration::remote::RemoteRegistry>>>,
    /// Word macro HTTP command dispatcher (injected at app start).
    word_handler: Mutex<Option<WordCommandHandler>>,
}

impl Default for ConnectorController {
    fn default() -> Self {
        Self::new()
    }
}

impl ConnectorController {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                enabled: false,
                listening: false,
                port: DEFAULT_CONNECTOR_PORT,
                last_error: None,
                last_error_code: None,
                generation: 0,
                vault_handle: None,
                parent_dir: "papers".into(),
                shutdown_tx: None,
                sessions: HashMap::new(),
                window_label: "main".into(),
                active_attachments: HashMap::new(),
                app: None,
            }),
            lifecycle: AsyncMutex::new(()),
            running: AtomicBool::new(false),
            remote_registry: Mutex::new(None),
            word_handler: Mutex::new(None),
        }
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        if let Ok(mut g) = self.inner.lock() {
            g.app = Some(app);
        }
    }

    pub fn app_handle(&self) -> Option<AppHandle> {
        self.inner.lock().ok().and_then(|g| g.app.clone())
    }

    pub fn set_remote_registry(&self, registry: Arc<crate::integration::remote::RemoteRegistry>) {
        if let Ok(mut g) = self.remote_registry.lock() {
            *g = Some(registry);
        }
    }

    pub fn remote_registry(&self) -> Option<Arc<crate::integration::remote::RemoteRegistry>> {
        self.remote_registry.lock().ok().and_then(|g| g.clone())
    }

    pub fn set_word_handler(&self, handler: WordCommandHandler) {
        if let Ok(mut g) = self.word_handler.lock() {
            *g = Some(handler);
        }
    }

    pub fn dispatch_word_command(
        &self,
        app: AppHandle,
        command: String,
    ) -> Option<Result<(), String>> {
        let handler = self.word_handler.lock().ok().and_then(|g| g.clone())?;
        Some(handler(app, command))
    }

    pub fn status(&self) -> ConnectorStatus {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.status_from(&g)
    }

    /// Update the Vault handle used by `saveItems` (None when no vault open).
    /// Accepts local absolute paths and `remote:<sessionId>` handles.
    #[cfg(test)]
    pub fn set_vault(&self, vault_path: Option<String>) {
        self.set_target(vault_path, None, "main");
    }

    pub fn set_target(
        &self,
        vault_path: Option<String>,
        parent_dir: Option<String>,
        window_label: &str,
    ) {
        if let Ok(mut g) = self.inner.lock() {
            let raw = vault_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            if let Some(parent) = parent_dir {
                g.parent_dir = parent;
            } else if g.vault_handle != raw {
                g.parent_dir = "papers".into();
            }
            g.window_label = window_label.to_owned();
            g.vault_handle = raw.clone();
            // Clear stale remote-only error / previous bind errors when rebinding.
            if g.last_error.as_deref().is_some_and(|e| {
                e.contains("remote vault is not supported")
                    || e.contains("No vault open")
                    || e.contains("remote session not found")
            }) {
                g.last_error = None;
                g.last_error_code = None;
            }
            log::debug!(
                target: "agentero::connector",
                "set_vault handle={}",
                raw.as_deref().unwrap_or("(none)")
            );
        }
        self.emit_status();
    }

    /// A slow remote disconnect must not unbind a newer workspace.
    pub fn clear_target_if_bound(&self, handle: &str) {
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.vault_handle.as_deref() != Some(handle) {
                return;
            }
            g.vault_handle = None;
            g.parent_dir = "papers".into();
        }
        self.emit_status();
    }

    pub fn set_parent_dir(&self, parent_dir: String) {
        if let Ok(mut g) = self.inner.lock() {
            let trimmed = crate::core::fs::normalize_rel_separators(parent_dir.trim());
            if !trimmed.is_empty() {
                g.parent_dir = trimmed;
            }
        }
    }

    /// Change the loopback port. If the server is enabled, restart it so the
    /// status cannot claim a port that is not actually bound.
    pub async fn set_port(self: &Arc<Self>, port: u16) -> ConnectorStatus {
        let _lifecycle = self.lifecycle.lock().await;
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if port == 0 {
                g.last_error = Some("Connector port must be between 1 and 65535".into());
                g.last_error_code = Some(ConnectorErrorCode::InvalidPort);
            } else if g.port == port {
                return self.status_from(&g);
            } else {
                self.stop_server_locked(&mut g);
                g.port = port;
            }
        }
        if port != 0 {
            self.start_server().await;
        }
        self.emit_status();
        self.status()
    }

    #[cfg(test)]
    pub fn vault_handle_and_parent(&self) -> Result<(String, String), AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let handle = g.vault_handle.clone().ok_or_else(|| {
            AppError::message(
                "No vault open — open a local or remote vault in Agentero first (Connector needs an active vault)",
            )
        })?;
        Ok((handle, g.parent_dir.clone()))
    }

    #[cfg(test)]
    pub fn is_remote_vault(&self) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.vault_handle.clone())
            .is_some_and(|h| h.starts_with("remote:"))
    }

    /// Enable or disable the HTTP server. Idempotent.
    ///
    /// Async: binding the listener is awaited on the runtime instead of
    /// `block_on`, so command handlers never stall their calling thread.
    pub async fn set_enabled(self: &Arc<Self>, enabled: bool) -> ConnectorStatus {
        let _lifecycle = self.lifecycle.lock().await;
        if !enabled {
            self.stop();
            return self.status();
        }

        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.enabled = true;
            if g.listening {
                return self.status_from(&g);
            }
        }

        // An explicit enable while waiting for recovery is also an immediate retry.
        self.start_server().await;
        self.status()
    }

    fn status_from(&self, g: &Inner) -> ConnectorStatus {
        ConnectorStatus {
            enabled: g.enabled,
            listening: g.listening,
            port: g.port,
            bound_address: if g.listening {
                Some(format!("127.0.0.1:{}", g.port))
            } else {
                None
            },
            last_error: g.last_error.clone(),
            last_error_code: g.last_error_code,
            vault_path: g.vault_handle.clone(),
            parent_dir: g.parent_dir.clone(),
            active_attachments: g.active_attachments.values().cloned().collect(),
        }
    }

    async fn start_server(self: &Arc<Self>) {
        let (ready_tx, ready_rx) = oneshot::channel();
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !g.enabled {
                return;
            }
            self.stop_server_locked(&mut g);
            let (shutdown_tx, shutdown_rx) = oneshot::channel();
            g.shutdown_tx = Some(shutdown_tx);
            let ctrl = Arc::clone(self);
            let generation = g.generation;
            let port = g.port;
            tokio::spawn(async move {
                ctrl.run_server(generation, port, shutdown_rx, ready_tx)
                    .await;
            });
        }
        // Return the first bind result to the command; later attempts belong to
        // the controller, independently of any mounted frontend window.
        let _ = ready_rx.await;
    }

    async fn run_server(
        self: Arc<Self>,
        generation: u64,
        port: u16,
        mut shutdown_rx: oneshot::Receiver<()>,
        ready_tx: oneshot::Sender<()>,
    ) {
        let mut ready_tx = Some(ready_tx);
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        loop {
            let listener = tokio::select! {
                biased;
                _ = &mut shutdown_rx => return,
                result = tokio::net::TcpListener::bind(address) => result,
            };
            {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.generation != generation || !g.enabled {
                    return;
                }
                match &listener {
                    Ok(_) => {
                        g.listening = true;
                        g.last_error = None;
                        g.last_error_code = None;
                        log::info!(target: "agentero::connector", "listening on {address}");
                    }
                    Err(e) => {
                        g.listening = false;
                        g.last_error = Some(format!("Failed to bind {address}: {e}"));
                        g.last_error_code = Some(if e.kind() == std::io::ErrorKind::AddrInUse {
                            ConnectorErrorCode::PortInUse
                        } else {
                            ConnectorErrorCode::BindFailed
                        });
                        log::warn!(target: "agentero::connector", "bind {address} failed: {e}; retrying in 5s");
                    }
                }
                self.running.store(g.listening, Ordering::SeqCst);
            }
            self.emit_status();
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(());
            }

            if let Ok(listener) = listener {
                let (serve_shutdown_tx, serve_shutdown_rx) = oneshot::channel();
                let serve = server::serve(listener, serve_shutdown_rx, Arc::clone(&self));
                tokio::pin!(serve);
                let result = tokio::select! {
                    biased;
                    _ = &mut shutdown_rx => {
                        let _ = serve_shutdown_tx.send(());
                        // Drain in-flight saves without allowing this generation
                        // to publish state or bind again after shutdown.
                        let _ = serve.await;
                        return;
                    }
                    result = &mut serve => result,
                };
                {
                    let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.generation != generation || !g.enabled {
                        return;
                    }
                    g.listening = false;
                    g.last_error = Some(match result {
                        Ok(()) => "Connector server stopped unexpectedly".into(),
                        Err(e) => e.to_string(),
                    });
                    g.last_error_code = Some(ConnectorErrorCode::ServerStopped);
                    self.running.store(false, Ordering::SeqCst);
                    log::warn!(target: "agentero::connector", "server stopped: {:?}; retrying in 5s", g.last_error);
                }
                self.emit_status();
            }

            tokio::select! {
                biased;
                _ = &mut shutdown_rx => return,
                _ = tokio::time::sleep(RETRY_INTERVAL) => {}
            }
        }
    }

    pub fn stop(&self) {
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.enabled = false;
            self.stop_server_locked(&mut g);
        }
        self.emit_status();
    }

    fn stop_server_locked(&self, g: &mut Inner) {
        g.generation += 1;
        if let Some(tx) = g.shutdown_tx.take() {
            let _ = tx.send(());
        }
        g.listening = false;
        g.last_error = None;
        g.last_error_code = None;
        self.running.store(false, Ordering::SeqCst);
    }

    pub fn create_session(
        &self,
        session_id: &str,
        items: Vec<ProgressItem>,
    ) -> Result<SessionTarget, AppError> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.gc_sessions_locked(&mut g);
        if g.sessions.contains_key(session_id) {
            return Err(AppError::message("SESSION_EXISTS"));
        }
        let vault_path = g.vault_handle.clone().ok_or_else(|| {
            AppError::message("No vault open — open a local or remote vault in Agentero first")
        })?;
        let handle = if crate::integration::remote::parse_remote_handle(&vault_path).is_some() {
            vault_path.clone()
        } else {
            crate::core::fs::canonicalize_best_effort(Path::new(&vault_path))
                .to_string_lossy()
                .into_owned()
        };
        let target = SessionTarget {
            handle,
            vault_path,
            window_label: g.window_label.clone(),
            parent_dir: g.parent_dir.clone(),
            io_gate: Arc::new(AsyncMutex::new(())),
        };
        g.sessions.insert(
            session_id.to_string(),
            SaveSession {
                created: std::time::Instant::now(),
                items,
                done: false,
                target: target.clone(),
                desired_parent: Some(target.parent_dir.clone()),
                paper_paths: Vec::new(),
                item_map: HashMap::new(),
                local_identities: HashMap::new(),
                attachment_phase: HashMap::new(),
                active_writers: 0,
                pending_saved: Vec::new(),
                pending_recognition: std::collections::HashSet::new(),
                initial_finalized: false,
            },
        );
        Ok(target)
    }

    pub fn session_target(&self, session_id: &str) -> Result<SessionTarget, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .map(|s| s.target.clone())
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))
    }

    /// Record one imported item. New papers remain pending until their primary
    /// attachment path is terminal; deduped papers are mapped but never moved.
    pub fn record_session_import(
        &self,
        session_id: &str,
        connector_item_id: &str,
        mut payload: ConnectorItemSaved,
        waits_for_attachment: bool,
    ) -> Result<(), AppError> {
        payload.path = payload.path.replace('\\', "/");
        // Capture outside the controller lock: a concurrent publisher may hold the guard.
        let target = self.session_target(session_id)?;
        let local_identity =
            if crate::integration::remote::parse_remote_handle(&target.handle).is_none() {
                Some(with_paper_target(
                    &Path::new(&target.handle).join(&payload.path),
                    None,
                    Ok,
                )?)
            } else {
                None
            };
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        if let Some(identity) = local_identity {
            session
                .local_identities
                .entry(payload.path.clone())
                .or_insert(identity);
        }
        let item_key = if connector_item_id.is_empty() {
            payload.id.clone()
        } else {
            connector_item_id.to_string()
        };
        if !item_key.is_empty() {
            session
                .item_map
                .insert(item_key.clone(), payload.path.clone());
        }
        if payload.deduped {
            return Ok(());
        }
        if !session.paper_paths.contains(&payload.path) {
            session.paper_paths.push(payload.path.clone());
        }
        session.attachment_phase.insert(
            item_key,
            if waits_for_attachment {
                AttachmentPhase::AwaitingBrowserOrResolver
            } else {
                AttachmentPhase::TerminalSuccess
            },
        );
        session.pending_saved.push(payload);
        Ok(())
    }

    /// Map a Connector item id (stringified) to its paper folder, so a later
    /// `saveAttachment` can resolve `parentItemID` → paper.
    pub fn record_session_item_paper(
        &self,
        session_id: &str,
        connector_item_id: &str,
        paper_path: &str,
    ) {
        if connector_item_id.is_empty() {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            if let Some(s) = g.sessions.get_mut(session_id) {
                s.item_map
                    .insert(connector_item_id.to_string(), paper_path.replace('\\', "/"));
            }
        }
    }

    /// Paper folders that still need the layout follow-up: everything in the
    /// session except papers whose recognition job owns it.
    pub fn session_layout_paths(&self, session_id: &str) -> Option<Vec<String>> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions.get(session_id).map(|session| {
            session
                .paper_paths
                .iter()
                .filter(|path| !session.pending_recognition.contains(*path))
                .cloned()
                .collect()
        })
    }

    /// Mark a paper as recognition-owned so the finalizer leaves its layout
    /// follow-up to the recognize runner (which runs against the final path).
    pub fn record_pending_recognition(&self, session_id: &str, paper_path: &str) {
        if let Ok(mut g) = self.inner.lock() {
            if let Some(session) = g.sessions.get_mut(session_id) {
                session
                    .pending_recognition
                    .insert(paper_path.replace('\\', "/"));
            }
        }
    }

    /// Resolve a saved paper by Connector item id, falling back to the only
    /// paper in the session for older saveSingleFile callers.
    pub fn session_item_paper(&self, session_id: &str, item_id: Option<&str>) -> Option<String> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g.sessions.get(session_id)?;
        session.paper_for(item_id).map(str::to_owned)
    }

    /// Exact Connector item id → paper path (no last-paper fallback).
    /// Used by OA resolvers so multi-item saves cannot attach the wrong PDF.
    pub fn session_item_paper_exact(
        &self,
        session_id: &str,
        item_id: &str,
    ) -> Result<Option<String>, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        Ok(session.item_map.get(item_id).cloned())
    }

    fn session_io_gate(&self, session_id: &str) -> Result<Arc<AsyncMutex<()>>, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .map(|session| Arc::clone(&session.target.io_gate))
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))
    }

    fn attachment_key(session: &SaveSession, item_id: Option<&str>) -> Option<String> {
        if let Some(id) = item_id.filter(|id| session.attachment_phase.contains_key(*id)) {
            return Some(id.to_owned());
        }
        // A deduped item has a path but no attachment phase. An alias may
        // settle only a phase belonging to the very same paper.
        let path = session.paper_for(item_id)?;
        let mut matches = session.attachment_phase.keys().filter(|key| {
            session
                .item_map
                .get(*key)
                .is_some_and(|candidate| candidate == path)
        });
        let key = matches.next()?;
        matches.next().is_none().then(|| key.clone())
    }

    fn set_attachment_writing(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        phase: AttachmentPhase,
    ) -> Result<(), AppError> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        if session.paper_for(item_id).is_none() {
            return Err(AppError::message("no unambiguous paper for attachment"));
        }
        session.active_writers += 1;
        if let Some(key) = Self::attachment_key(session, item_id) {
            session.attachment_phase.insert(key, phase);
        }
        Ok(())
    }

    pub async fn begin_browser_attachment(
        &self,
        session_id: &str,
        item_id: Option<&str>,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.set_attachment_writing(session_id, item_id, AttachmentPhase::WritingBrowser)
    }

    pub async fn begin_fallback_attachment(
        &self,
        session_id: &str,
        item_id: &str,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.set_attachment_writing(session_id, Some(item_id), AttachmentPhase::WritingFallback)
    }

    /// One id per actual writer, independent of a collection rename, other
    /// overlapping writers or retries for the same Connector item.
    pub fn attachment_progress(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        detail: &str,
    ) -> Option<ConnectorProgress> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g.sessions.get(session_id)?;
        let path = session.paper_for(item_id)?.to_owned();
        let title = session
            .pending_saved
            .iter()
            .find(|saved| saved.path == path)
            .map(|saved| saved.title.clone())
            .unwrap_or_else(|| path.rsplit('/').next().unwrap_or("paper").to_owned());
        Some(ConnectorProgress {
            key: uuid::Uuid::new_v4().to_string(),
            vault_path: session.target.vault_path.clone(),
            window_label: session.target.window_label.clone(),
            session_id: session_id.to_string(),
            path,
            title,
            status: ConnectorAttachmentStatus::Running,
            progress: None,
            detail: Some(detail.to_string()),
            error: None,
        })
    }

    pub(super) fn local_identity(&self, session_id: &str, path: &str) -> Result<String, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .and_then(|s| s.local_identities.get(path))
            .cloned()
            .ok_or_else(|| AppError::message("missing original paper identity"))
    }

    /// Resolve the Vault and relative path together for a browser upload.
    fn resolve_attachment(
        &self,
        session_id: &str,
        parent_item_id: Option<&str>,
    ) -> Result<(String, String), AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        let path = session
            .paper_for(parent_item_id)
            .ok_or_else(|| AppError::message("no paper folder for attachment"))?
            .to_owned();
        Ok((session.target.handle.clone(), path))
    }

    /// Write a browser-uploaded attachment as the paper's `{id}.pdf` (login-wall PDFs).
    /// Local vault: sync write. Remote vault: SFTP via async runtime.
    pub async fn write_attachment_pdf(
        &self,
        session_id: &str,
        parent_item_id: Option<&str>,
        bytes: &[u8],
    ) -> Result<String, AppError> {
        if bytes.len() < 4 || &bytes[..4] != b"%PDF" {
            return Err(AppError::message("uploaded attachment is not a PDF"));
        }
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        let (handle, rel) = self.resolve_attachment(session_id, parent_item_id)?;

        if let Some(sid) = crate::integration::remote::parse_remote_handle(&handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            return super::import::write_attachment_pdf_remote(session, &rel, bytes).await;
        }

        let identity = self.local_identity(session_id, &rel)?;
        let id = rel.rsplit('/').next().unwrap_or("paper");
        crate::features::paper::import::download::publish_attachment_pdf(
            &Path::new(&handle).join(&rel),
            id,
            bytes,
            Some(&identity),
        )?;
        Ok(rel)
    }

    pub fn mark_session_done(&self, session_id: &str) {
        if let Ok(mut g) = self.inner.lock() {
            if let Some(s) = g.sessions.get_mut(session_id) {
                s.done = true;
            }
        }
    }

    fn path_is_in_parent(path: &str, parent: &str) -> bool {
        path.rsplit_once('/')
            .is_some_and(|(current_parent, _)| current_parent == parent)
    }

    fn rebase_path(value: &str, from: &str, to: &str) -> String {
        if value == from {
            return to.to_string();
        }
        value
            .strip_prefix(from)
            .filter(|suffix| suffix.starts_with('/'))
            .map(|suffix| format!("{to}{suffix}"))
            .unwrap_or_else(|| value.to_string())
    }

    fn rebase_session_path(&self, session_id: &str, from: &str, to: &str) {
        if from == to {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            if let Some(session) = g.sessions.get_mut(session_id) {
                if let Some(identity) = session.local_identities.remove(from) {
                    session.local_identities.insert(to.to_owned(), identity);
                }
                for path in &mut session.paper_paths {
                    *path = Self::rebase_path(path, from, to);
                }
                for path in session.item_map.values_mut() {
                    *path = Self::rebase_path(path, from, to);
                }
                for saved in &mut session.pending_saved {
                    saved.path = Self::rebase_path(&saved.path, from, to);
                }
                session.pending_recognition = session
                    .pending_recognition
                    .iter()
                    .map(|path| Self::rebase_path(path, from, to))
                    .collect();
            }
        }
    }

    async fn move_paper_to_parent(
        &self,
        vault_handle: &str,
        from: &str,
        parent: &str,
    ) -> Result<String, AppError> {
        if Self::path_is_in_parent(from, parent) {
            return Ok(from.to_string());
        }
        if let Some(sid) = crate::integration::remote::parse_remote_handle(vault_handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            return super::import::move_paper_folder_remote(&session, from, parent).await;
        }

        let app = self
            .app_handle()
            .ok_or_else(|| AppError::message("Connector app handle unavailable"))?;
        let index = app
            .state::<crate::features::markdown::wiki::WikiIndexState>()
            .handle();
        let result = crate::features::paper::catalog::service::paper_move_service(
            crate::features::paper::catalog::service::PaperMoveArgs {
                vault_path: vault_handle.to_string(),
                from_rel: from.to_string(),
                dest_parent_rel: parent.to_string(),
                dirty_paths: Vec::new(),
            },
            index,
        )
        .await?;
        Ok(result.new_rel)
    }

    /// Apply a ready desired target while the caller holds this session's IO gate.
    async fn apply_ready_session_target(&self, session_id: &str) -> Result<(), AppError> {
        let (vault_handle, desired_parent, paths) = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            if session.active_writers != 0
                || session.attachment_phase.is_empty()
                || session
                    .attachment_phase
                    .values()
                    .any(|phase| !phase.is_terminal())
            {
                return Ok(());
            }
            let Some(parent) = session.desired_parent.clone() else {
                return Ok(());
            };
            (
                session.target.handle.clone(),
                parent,
                session.paper_paths.clone(),
            )
        };

        let moved = !paths.is_empty();
        for from in paths {
            if crate::integration::remote::parse_remote_handle(&vault_handle).is_none() {
                let identity = self.local_identity(session_id, &from)?;
                with_paper_target(
                    &Path::new(&vault_handle).join(&from),
                    Some(&identity),
                    |_| Ok(()),
                )?;
            }
            let new_rel = match self
                .move_paper_to_parent(&vault_handle, &from, &desired_parent)
                .await
            {
                Ok(path) => path,
                Err(error) => {
                    self.emit_error(
                        &format!("move {from} to {desired_parent}: {error}"),
                        Some(session_id),
                    );
                    return Err(error);
                }
            };
            self.rebase_session_path(session_id, &from, &new_rel);
        }

        let (pending, first_finalize) = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            session.desired_parent = None;
            if session.initial_finalized {
                (Vec::new(), false)
            } else {
                session.initial_finalized = true;
                (std::mem::take(&mut session.pending_saved), true)
            }
        };
        for saved in pending {
            self.emit_item_saved(saved);
        }
        if first_finalize || moved {
            // Every attachment has landed and the papers are now at their final
            // collection path: queue the layout follow-up (+ optional import
            // translation) that the JobCenter never ran for this browser-driven
            // save. A later collection move re-queues against the new path too.
            super::import::spawn_layout_after_session_papers(self, session_id);
        }
        Ok(())
    }

    pub async fn complete_attachment(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        success: bool,
        writer_finished: bool,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        let enqueue_single = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            if writer_finished {
                session.active_writers =
                    session.active_writers.checked_sub(1).ok_or_else(|| {
                        AppError::message("attachment writer completion without a matching start")
                    })?;
            }
            if let Some(key) = Self::attachment_key(session, item_id) {
                session.attachment_phase.insert(
                    key,
                    if success {
                        AttachmentPhase::TerminalSuccess
                    } else {
                        AttachmentPhase::TerminalFailure
                    },
                );
            }
            // The session finalizer owns layout for its new papers. A
            // deduped paper or a later upload has no such pending handoff.
            success
                && (session.initial_finalized
                    || session
                        .paper_for(item_id)
                        .is_some_and(|path| !session.paper_paths.iter().any(|paper| paper == path)))
        };
        self.apply_ready_session_target(session_id).await?;
        if enqueue_single {
            super::import::spawn_layout_after_connector_pdf(self, session_id, item_id);
        }
        Ok(())
    }

    pub async fn finalize_session_if_ready(&self, session_id: &str) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.apply_ready_session_target(session_id).await
    }

    /// Remember the latest collection picker target. Pending attachment IO only
    /// changes desired state; terminal sessions use the shared paper move.
    pub async fn update_session_target(
        &self,
        session_id: &str,
        target: &str,
    ) -> Result<String, AppError> {
        let parent = super::targets::resolve_target_parent(target).ok_or_else(|| {
            AppError::message(format!("unknown or invalid save target: {target}"))
        })?;

        let target = self.session_target(session_id)?;
        let _guard = target.io_gate.lock().await;
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            session.desired_parent = Some(parent.clone());
            // A late collection change for another vault must not reconfigure
            // the next save in the currently active workspace.
            if g.vault_handle.as_ref() == Some(&target.vault_path)
                && g.window_label == target.window_label
            {
                g.parent_dir = parent.clone();
            }
        }
        self.apply_ready_session_target(session_id).await?;
        Ok(parent)
    }

    /// Apply Connector's post-save tags to every paper in a session.
    pub async fn update_session_tags(
        &self,
        session_id: &str,
        tags: &[String],
    ) -> Result<(), AppError> {
        let target = self.session_target(session_id)?;
        let _guard = target.io_gate.lock().await;
        let handle = target.handle;
        let paths = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.sessions
                .get(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?
                .paper_paths
                .clone()
        };
        let paper_tags: Vec<crate::features::paper::catalog::papers::PaperTag> =
            tags.iter().cloned().map(Into::into).collect();
        if let Some(sid) = crate::integration::remote::parse_remote_handle(&handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            for path in paths {
                let row = crate::features::paper::catalog::papers::add_tags(
                    &session.work_root,
                    &path,
                    &paper_tags,
                )?;
                let metadata = serde_json::to_vec_pretty(&row)
                    .map_err(|e| AppError::message(e.to_string()))?;
                session
                    .fs
                    .write(
                        &format!("{path}/metadata.json"),
                        &metadata,
                        crate::core::fs::WriteOpts {
                            create_parents: true,
                        },
                    )
                    .await?;
            }
            session
                .catalog
                .lock()
                .await
                .push(session.fs.clone())
                .await?;
        } else {
            let vault = PathBuf::from(handle);
            for path in paths {
                let identity = self.local_identity(session_id, &path)?;
                with_paper_target(&vault.join(&path), Some(&identity), |_| {
                    crate::features::paper::catalog::papers::add_tags(&vault, &path, &paper_tags)
                })?;
            }
        }
        Ok(())
    }

    /// JSON body for `/connector/getSelectedCollection` (async for remote targets).
    pub async fn selected_collection_json(&self) -> serde_json::Value {
        let (parent, handle) = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            (g.parent_dir.clone(), g.vault_handle.clone())
        };

        let vault_name_owned = handle.as_deref().and_then(|h| {
            if h.starts_with("remote:") {
                None
            } else {
                PathBuf::from(h)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
            }
        });
        let vault_name = if handle.as_deref().is_some_and(|h| h.starts_with("remote:")) {
            "Agentero Remote Vault"
        } else {
            vault_name_owned.as_deref().unwrap_or("Agentero Vault")
        };

        let targets = if let Some(h) = handle.as_deref() {
            if let Some(sid) = crate::integration::remote::parse_remote_handle(h) {
                if let Some(reg) = self.remote_registry() {
                    match reg.get(sid).await {
                        Ok(session) => super::import::list_save_targets_remote(&session).await,
                        Err(_) => vec![super::targets::SaveTarget {
                            id: "L1".into(),
                            name: "papers".into(),
                            level: 0,
                        }],
                    }
                } else {
                    vec![super::targets::SaveTarget {
                        id: "L1".into(),
                        name: "papers".into(),
                        level: 0,
                    }]
                }
            } else {
                super::targets::list_save_targets(Path::new(h))
            }
        } else {
            vec![super::targets::SaveTarget {
                id: "L1".into(),
                name: "papers".into(),
                level: 0,
            }]
        };

        let (sel_id, sel_name) = if parent == "papers" {
            ("L1".to_string(), "papers".to_string())
        } else {
            let name = parent
                .rsplit('/')
                .next()
                .unwrap_or(parent.as_str())
                .to_string();
            (format!("D{parent}"), name)
        };

        // Official Connector only uploads PDFs when `filesEditable` is true:
        //   getSelectedCollection → if (response.filesEditable) saveAttachmentsToZotero()
        // Missing this field left it undefined/falsey, so saveItems succeeded but
        // saveAttachment was never called (IEEE stamp pages looked "saved" with no PDF).
        let targets_json: Vec<serde_json::Value> = targets
            .iter()
            .map(|t| {
                serde_json::json!({
                    "id": t.id,
                    "name": t.name,
                    "level": t.level,
                    "filesEditable": true,
                })
            })
            .collect();

        serde_json::json!({
            "libraryID": 1,
            "libraryName": vault_name,
            "libraryEditable": true,
            "filesEditable": true,
            "editable": true,
            "id": if parent == "papers" { serde_json::Value::Null } else { serde_json::json!(sel_id) },
            "name": sel_name,
            "targets": targets_json,
        })
    }

    pub fn session_progress_json(&self, session_id: &str) -> Result<serde_json::Value, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        let items: Vec<serde_json::Value> = session
            .items
            .iter()
            .map(|it| {
                let atts: Vec<serde_json::Value> = it
                    .attachments
                    .iter()
                    .map(|a| {
                        serde_json::json!({
                            "id": format!("{}_{}", session_id, a.id),
                            "title": a.title,
                            "contentType": a.content_type,
                            "mimeType": a.content_type,
                            "progress": a.progress,
                        })
                    })
                    .collect();
                serde_json::json!({
                    "id": it.id,
                    "title": it.title,
                    "itemType": it.item_type,
                    "attachments": atts,
                })
            })
            .collect();
        Ok(serde_json::json!({
            "items": items,
            "done": session.done,
        }))
    }

    fn gc_sessions_locked(&self, g: &mut Inner) {
        let ttl = if g.sessions.len() >= 10 {
            std::time::Duration::from_secs(60)
        } else {
            std::time::Duration::from_secs(600)
        };
        g.sessions.retain(|_, s| {
            s.active_writers != 0
                || Arc::strong_count(&s.target.io_gate) > 1
                || s.created.elapsed() < ttl
        });
    }

    pub fn emit_item_saved(&self, payload: ConnectorItemSaved) {
        // Only after the attachment writers and collection move have settled.
        // The common body preparation resolves arXiv TeX before considering OCR.
        if let Ok(target) = self.session_target(&payload.session_id) {
            let vault = target.handle;
            if let Some(session_id) = crate::integration::remote::parse_remote_handle(&vault) {
                if let Some(registry) = self.remote_registry() {
                    let session_id = session_id.to_string();
                    let vault_handle = vault.clone();
                    let path = payload.path.clone();
                    let app = self.app_handle();
                    let vault_path = payload.vault_path.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(app_ref) = app.as_ref() {
                            if let Some(holders) =
                                app_ref.try_state::<crate::core::vault_session::VaultHolders>()
                            {
                                let key =
                                    crate::core::vault_session::holder_key(&vault_handle).await;
                                if !holders.is_held(&key) {
                                    return;
                                }
                            }
                        }
                        let result = async {
                            let session = registry.get(&session_id).await?;
                            crate::integration::remote::import_bridge::prepare_body_remote(
                                session, &path,
                            )
                            .await
                        }
                        .await;
                        if let Err(error) = result {
                            log::warn!(target: "agentero::connector", "remote source preparation failed for {path}: {error}");
                            if let Some(app) = app {
                                emit_connector_error(
                                    &app,
                                    &error.to_string(),
                                    None,
                                    Some(&vault_path),
                                );
                            }
                        }
                    });
                }
            } else {
                if let Some(app) = self.app_handle() {
                    crate::features::jobs::spawn_parse_body_after_assets(
                        Some(&app),
                        std::path::Path::new(&vault),
                        &payload.path,
                        false,
                    );
                }
            }
        }
        let app = self.inner.lock().ok().and_then(|g| g.app.clone());
        if let Some(app) = app {
            let _ = crate::app::events_contract::emit_global(
                &app,
                &crate::app::events_contract::ConnectorItemSavedEvent(payload),
            );
        }
    }

    pub fn emit_progress(&self, payload: ConnectorProgress) {
        let app = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if payload.status == ConnectorAttachmentStatus::Running {
                g.active_attachments
                    .insert(payload.key.clone(), payload.clone());
            } else {
                g.active_attachments.remove(&payload.key);
            }
            g.app.clone()
        };
        if let Some(app) = app {
            let _ = crate::app::events_contract::emit_global(
                &app,
                &crate::app::events_contract::ConnectorProgressEvent(payload),
            );
        }
    }

    pub fn emit_error(&self, message: &str, session_id: Option<&str>) {
        let target = self.inner.lock().ok().and_then(|g| {
            let app = g.app.clone()?;
            let vault = session_id
                .and_then(|id| g.sessions.get(id))
                .map(|s| s.target.vault_path.clone());
            Some((app, vault))
        });
        if let Some((app, vault)) = target {
            emit_connector_error(&app, message, session_id, vault.as_deref());
        }
    }

    fn emit_status(&self) {
        let status = self.status();
        let app = self.inner.lock().ok().and_then(|g| g.app.clone());
        if let Some(app) = app {
            let _ = crate::app::events_contract::emit_global(
                &app,
                &crate::app::events_contract::ConnectorStatusEvent(status),
            );
        }
    }

    pub fn response_headers() -> [(&'static str, &'static str); 2] {
        [
            ("X-Zotero-Version", AGENTERO_CONNECTOR_VERSION),
            ("X-Zotero-Connector-API-Version", CONNECTOR_API_VERSION),
        ]
    }
}

fn emit_connector_error(
    app: &AppHandle,
    message: &str,
    session_id: Option<&str>,
    vault_path: Option<&str>,
) {
    let _ = crate::app::events_contract::emit_global(
        app,
        &crate::app::events_contract::ConnectorErrorEvent {
            vault_path: vault_path.map(str::to_string),
            message: message.to_string(),
            session_id: session_id.map(str::to_string),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;

    // Keep parallel tests from claiming a just-released port via bind(0)
    // before the controller can rebind it. Stay below the default ephemeral range.
    fn reserve_port() -> std::net::TcpListener {
        use std::sync::atomic::{AtomicU16, Ordering};

        static NEXT_PORT: AtomicU16 = AtomicU16::new(20000);
        for _ in 0..128 {
            let port = NEXT_PORT.fetch_add(1, Ordering::Relaxed);
            match std::net::TcpListener::bind(("127.0.0.1", port)) {
                Ok(listener) => return listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
                Err(e) => panic!("cannot reserve connector test port {port}: {e}"),
            }
        }
        panic!("no available connector test port");
    }

    async fn occupied_port() -> (Arc<ConnectorController>, std::net::TcpListener) {
        let occupied = reserve_port();
        let ctrl = Arc::new(ConnectorController::new());
        ctrl.set_port(occupied.local_addr().unwrap().port()).await;
        (ctrl, occupied)
    }

    async fn advance_retry() {
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(RETRY_INTERVAL + std::time::Duration::from_millis(1)).await;
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
    }

    /// Wait for the retry loop to publish a listening status. The paused clock
    /// only advances when the test asks, so step it forward in retry-sized
    /// chunks and let the retry task run. This keeps the assertion independent
    /// of how many yields the scheduler needs after a timer fires, and rides
    /// out a port that a parallel test or the OS briefly holds.
    async fn wait_until_listening(ctrl: &Arc<ConnectorController>) {
        for _ in 0..64 {
            if ctrl.status().listening {
                return;
            }
            tokio::time::advance(RETRY_INTERVAL / 16).await;
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }
        }
        panic!("connector did not start listening: {:?}", ctrl.status());
    }

    #[tokio::test(start_paused = true)]
    async fn occupied_port_recovers_automatically_after_release() {
        let (ctrl, occupied) = occupied_port().await;
        let status = ctrl.set_enabled(true).await;
        assert!(status.enabled);
        assert!(!status.listening);
        assert!(status.bound_address.is_none());
        assert_eq!(status.last_error_code, Some(ConnectorErrorCode::PortInUse));

        advance_retry().await;
        assert!(!ctrl.status().listening);
        assert_eq!(
            ctrl.status().last_error_code,
            Some(ConnectorErrorCode::PortInUse)
        );
        drop(occupied);
        tokio::time::advance(std::time::Duration::from_secs(4)).await;
        tokio::task::yield_now().await;
        assert!(!ctrl.status().listening, "retry must wait for its interval");
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
        wait_until_listening(&ctrl).await;

        let status = ctrl.status();
        assert!(status.listening);
        assert!(status.last_error.is_none());
        assert!(status.last_error_code.is_none());
        assert_eq!(
            status.bound_address,
            Some(format!("127.0.0.1:{}", status.port))
        );
        let address = status.bound_address.unwrap().parse().unwrap();
        std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_secs(1))
            .expect("recovered listener accepts connections");
        ctrl.stop();
    }

    #[tokio::test(start_paused = true)]
    async fn disabling_or_stopping_cancels_pending_retries() {
        for stop in [false, true] {
            let (ctrl, occupied) = occupied_port().await;
            ctrl.set_enabled(true).await;
            if stop {
                ctrl.stop();
            } else {
                ctrl.set_enabled(false).await;
            }
            drop(occupied);
            advance_retry().await;

            let status = ctrl.status();
            assert!(!status.enabled);
            assert!(!status.listening);
            assert!(status.last_error.is_none());
            assert!(status.last_error_code.is_none());
            std::net::TcpListener::bind(("127.0.0.1", status.port))
                .expect("disabled connector must leave the port available");
            assert_eq!(Arc::strong_count(&ctrl), 1, "retry task must exit");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn manual_retry_recovers_immediately_and_enable_is_idempotent() {
        let (ctrl, occupied) = occupied_port().await;
        let blocked = ctrl.set_enabled(true).await;
        assert_eq!(blocked.last_error_code, Some(ConnectorErrorCode::PortInUse));
        drop(occupied);
        let status = ctrl.set_enabled(true).await;
        assert!(status.listening, "manual retry failed: {status:?}");
        assert!(status.last_error_code.is_none());

        let generation = ctrl.inner.lock().unwrap().generation;
        let (first, second) = tokio::join!(ctrl.set_enabled(true), ctrl.set_enabled(true));
        assert!(first.listening && second.listening);
        ctrl.set_port(status.port).await;
        assert_eq!(ctrl.inner.lock().unwrap().generation, generation);
        advance_retry().await;
        assert!(ctrl.status().listening);
        assert!(ctrl.status().last_error.is_none());
        ctrl.stop();
    }

    #[tokio::test(start_paused = true)]
    async fn changing_ports_cancels_the_old_retry_generation() {
        let (ctrl, old_port) = occupied_port().await;
        ctrl.set_enabled(true).await;
        let new_port = reserve_port();
        let port = new_port.local_addr().unwrap().port();
        let status = ctrl.set_port(port).await;
        assert_eq!(status.port, port);
        assert!(!status.listening);
        assert_eq!(status.last_error_code, Some(ConnectorErrorCode::PortInUse));
        let old_address = old_port.local_addr().unwrap();
        drop(old_port);
        advance_retry().await;
        assert!(!ctrl.status().listening);
        let _old_port = std::net::TcpListener::bind(old_address)
            .expect("stale retry must not bind the previous port");

        drop(new_port);
        wait_until_listening(&ctrl).await;
        assert!(ctrl.status().listening);
        assert_eq!(ctrl.status().port, port);
        assert!(ctrl.status().last_error_code.is_none());
        ctrl.stop();
    }

    #[tokio::test(start_paused = true)]
    async fn rapid_disable_reenable_and_port_change_keep_current_listener_state() {
        let (ctrl, occupied) = occupied_port().await;
        let port = occupied.local_addr().unwrap().port();
        drop(occupied);
        assert!(ctrl.set_enabled(true).await.listening);
        ctrl.set_enabled(false).await;
        ctrl.set_enabled(true).await;
        advance_retry().await;
        assert!(ctrl.status().listening);

        let reserved = reserve_port();
        let new_port = reserved.local_addr().unwrap().port();
        drop(reserved);
        assert!(ctrl.set_port(new_port).await.listening);
        advance_retry().await;
        assert!(ctrl.status().listening);
        assert_eq!(ctrl.status().port, new_port);
        assert!(ctrl.status().last_error.is_none());
        std::net::TcpListener::bind(("127.0.0.1", port)).expect("old listener released");
        ctrl.stop();
    }

    #[tokio::test(start_paused = true)]
    async fn stop_during_first_bind_cannot_resurrect_listener() {
        let (ctrl, occupied) = occupied_port().await;
        drop(occupied);
        let enable = ctrl.set_enabled(true);
        tokio::pin!(enable);
        // Poll only far enough to spawn the controller task, before it can bind.
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(enable.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        ctrl.stop();
        let status = enable.await;
        assert!(!status.enabled);
        assert!(!status.listening);
        advance_retry().await;
        std::net::TcpListener::bind(("127.0.0.1", status.port)).expect("stop wins the bind race");
    }

    fn local_session(paths: &[&str]) -> (tempfile::TempDir, ConnectorController) {
        let root = tempfile::tempdir().unwrap();
        for path in paths {
            std::fs::create_dir_all(root.path().join(path)).unwrap();
        }
        let ctrl = ConnectorController::new();
        ctrl.set_vault(Some(root.path().to_string_lossy().into_owned()));
        (root, ctrl)
    }

    fn saved(session_id: &str, path: &str) -> ConnectorItemSaved {
        ConnectorItemSaved {
            vault_path: "/vault".into(),
            window_label: "main".into(),
            path: path.to_string(),
            id: path.rsplit('/').next().unwrap_or("paper").to_string(),
            title: "Paper".into(),
            deduped: false,
            session_id: session_id.to_string(),
        }
    }

    #[test]
    fn set_vault_accepts_remote_handle() {
        let ctrl = ConnectorController::new();
        ctrl.set_vault(Some("remote:sess-abc".into()));
        let (handle, parent) = ctrl.vault_handle_and_parent().expect("bound");
        assert_eq!(handle, "remote:sess-abc");
        assert_eq!(parent, "papers");
        assert!(ctrl.is_remote_vault());
        assert_eq!(ctrl.status().vault_path.as_deref(), Some("remote:sess-abc"));
    }

    #[test]
    fn set_vault_none_reports_no_vault() {
        let ctrl = ConnectorController::new();
        ctrl.set_vault(None);
        let err = ctrl.vault_handle_and_parent().unwrap_err().to_string();
        assert!(err.contains("No vault open"), "{err}");
    }

    #[tokio::test]
    async fn selected_collection_reports_files_editable() {
        let ctrl = ConnectorController::new();
        // No vault is fine for this JSON shape check.
        let v = ctrl.selected_collection_json().await;
        assert_eq!(v.get("filesEditable"), Some(&serde_json::json!(true)));
        assert_eq!(v.get("libraryEditable"), Some(&serde_json::json!(true)));
        assert_eq!(v.get("editable"), Some(&serde_json::json!(true)));
        if let Some(targets) = v.get("targets").and_then(|t| t.as_array()) {
            for t in targets {
                assert_eq!(
                    t.get("filesEditable"),
                    Some(&serde_json::json!(true)),
                    "target missing filesEditable: {t}"
                );
            }
        }
    }

    #[test]
    fn session_keeps_initial_parent_and_tracks_desired_parent_separately() {
        let ctrl = ConnectorController::new();
        ctrl.set_vault(Some("/vault".into()));
        ctrl.set_parent_dir("papers/inbox".into());
        ctrl.create_session("s1", Vec::new()).expect("session");
        ctrl.set_parent_dir("papers/later".into());

        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s1").expect("saved session");
        assert_eq!(session.target.parent_dir, "papers/inbox");
        assert_eq!(session.desired_parent.as_deref(), Some("papers/inbox"));
        assert_eq!(g.parent_dir, "papers/later");
    }

    #[tokio::test]
    async fn target_change_while_browser_download_is_pending_only_updates_desired_parent() {
        let (_root, ctrl) = local_session(&["papers/inbox/paper-1"]);
        ctrl.set_parent_dir("papers/inbox".into());
        ctrl.create_session("s2", Vec::new()).expect("session");
        ctrl.record_session_import("s2", "item-1", saved("s2", "papers/inbox/paper-1"), true)
            .expect("record import");

        ctrl.update_session_target("s2", "Dpapers/final")
            .await
            .expect("remember target");
        ctrl.update_session_target("s2", "Dpapers/latest")
            .await
            .expect("replace target");

        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s2").expect("saved session");
        assert_eq!(session.target.parent_dir, "papers/inbox");
        assert_eq!(session.desired_parent.as_deref(), Some("papers/latest"));
        assert_eq!(session.paper_paths, ["papers/inbox/paper-1"]);
        assert_eq!(
            session.attachment_phase.get("item-1"),
            Some(&AttachmentPhase::AwaitingBrowserOrResolver)
        );
        assert!(!session.initial_finalized);
    }

    #[test]
    fn deduped_import_is_mapped_but_never_owned_by_the_session() {
        let (_root, ctrl) = local_session(&["papers/existing", "papers/new"]);
        ctrl.create_session("s-dedupe", Vec::new())
            .expect("session");
        let mut payload = saved("s-dedupe", "papers/existing");
        payload.deduped = true;

        ctrl.record_session_import("s-dedupe", "item-1", payload, true)
            .expect("record dedupe");

        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s-dedupe").expect("saved session");
        assert_eq!(
            session.item_map.get("item-1").map(String::as_str),
            Some("papers/existing")
        );
        assert!(session.paper_paths.is_empty());
        assert!(session.attachment_phase.is_empty());
        assert!(session.pending_saved.is_empty());
        drop(g);
        ctrl.record_session_import("s-dedupe", "item-2", saved("s-dedupe", "papers/new"), true)
            .expect("record new item");
        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s-dedupe").unwrap();
        assert_eq!(session.paper_for(None), None);
        assert_eq!(
            ConnectorController::attachment_key(session, Some("item-1")),
            None
        );
    }

    #[tokio::test]
    async fn failed_attachment_still_finalizes_shell_when_target_is_unchanged() {
        let (_root, ctrl) = local_session(&["papers/paper-1"]);
        ctrl.create_session("s3", Vec::new()).expect("session");
        ctrl.record_session_import("s3", "item-1", saved("s3", "papers/paper-1"), true)
            .expect("record import");
        ctrl.begin_browser_attachment("s3", Some("item-1"))
            .await
            .expect("begin browser write");

        ctrl.complete_attachment("s3", Some("item-1"), false, true)
            .await
            .expect("failure finalizer");
        ctrl.finalize_session_if_ready("s3")
            .await
            .expect("idempotent finalizer");

        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s3").expect("saved session");
        assert_eq!(
            session.attachment_phase.get("item-1"),
            Some(&AttachmentPhase::TerminalFailure)
        );
        assert!(session.initial_finalized);
        assert!(session.desired_parent.is_none());
        assert!(session.pending_saved.is_empty());
    }

    #[tokio::test]
    async fn overlapping_attachment_writers_finalize_only_after_the_last_writer() {
        let (_root, ctrl) = local_session(&["papers/paper-1"]);
        ctrl.create_session("s-writers", Vec::new())
            .expect("session");
        ctrl.record_session_import(
            "s-writers",
            "item-1",
            saved("s-writers", "papers/paper-1"),
            true,
        )
        .expect("record import");
        ctrl.begin_browser_attachment("s-writers", Some("item-1"))
            .await
            .expect("first writer");
        ctrl.begin_browser_attachment("s-writers", Some("item-1"))
            .await
            .expect("second writer");

        ctrl.complete_attachment("s-writers", Some("item-1"), true, true)
            .await
            .expect("first completion");
        {
            let g = ctrl.inner.lock().expect("state");
            let session = g.sessions.get("s-writers").expect("saved session");
            assert_eq!(session.active_writers, 1);
            assert!(!session.initial_finalized);
            assert_eq!(session.pending_saved.len(), 1);
        }

        ctrl.complete_attachment("s-writers", Some("item-1"), true, true)
            .await
            .expect("last completion");
        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s-writers").expect("saved session");
        assert_eq!(session.active_writers, 0);
        assert!(session.initial_finalized);
        assert!(session.pending_saved.is_empty());
    }

    #[tokio::test]
    async fn late_attachment_begin_waits_for_the_session_move_gate() {
        let (_root, ctrl) = local_session(&["papers/paper-1"]);
        let ctrl = Arc::new(ctrl);
        ctrl.create_session("s-late", Vec::new()).expect("session");
        ctrl.record_session_import("s-late", "item-1", saved("s-late", "papers/paper-1"), true)
            .expect("record import");
        let gate = ctrl.session_io_gate("s-late").expect("gate");
        let guard = gate.lock().await;
        let ctrl_bg = Arc::clone(&ctrl);
        let begin = tokio::spawn(async move {
            ctrl_bg
                .begin_browser_attachment("s-late", Some("item-1"))
                .await
        });
        tokio::task::yield_now().await;
        assert!(
            !begin.is_finished(),
            "attachment begin bypassed the move gate"
        );

        drop(guard);
        begin.await.expect("join").expect("begin attachment");
        let g = ctrl.inner.lock().expect("state");
        assert_eq!(
            g.sessions
                .get("s-late")
                .and_then(|session| session.attachment_phase.get("item-1")),
            Some(&AttachmentPhase::WritingBrowser)
        );
    }

    #[tokio::test]
    async fn rebasing_updates_every_session_path_owner() {
        let (root, ctrl) = local_session(&["papers/inbox/paper-1"]);
        ctrl.create_session("s4", Vec::new()).expect("session");
        ctrl.record_session_import("s4", "item-1", saved("s4", "papers/inbox/paper-1"), true)
            .expect("record import");
        ctrl.record_session_item_paper("s4", "alias", "papers/inbox/paper-1");

        let moved = root.path().join("papers/final/paper-1");
        std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
        std::fs::rename(root.path().join("papers/inbox/paper-1"), &moved).unwrap();
        ctrl.rebase_session_path("s4", "papers/inbox/paper-1", "papers/final/paper-1");

        for bytes in [b"%PDF first", b"%PDF retry"] {
            ctrl.write_attachment_pdf("s4", Some("alias"), bytes)
                .await
                .unwrap();
        }
        assert_eq!(
            std::fs::read(moved.join("paper-1.pdf")).unwrap(),
            b"%PDF first"
        );
        std::fs::rename(&moved, moved.with_file_name("original")).unwrap();
        std::fs::create_dir(&moved).unwrap();
        assert!(ctrl
            .write_attachment_pdf("s4", Some("item-1"), b"%PDF stale")
            .await
            .is_err());
        assert!(!moved.join("paper-1.pdf").exists());
        assert!(crate::integration::connector::import::write_snapshot_html(
            &ctrl,
            "s4",
            "papers/final/paper-1",
            "stale"
        )
        .await
        .is_err());
        assert!(!moved.join("snapshot.html").exists());
        assert!(ctrl
            .update_session_tags("s4", &["stale".into()])
            .await
            .is_err());

        let g = ctrl.inner.lock().expect("state");
        let session = g.sessions.get("s4").expect("saved session");
        assert_eq!(session.paper_paths, ["papers/final/paper-1"]);
        assert_eq!(
            session.item_map.get("item-1").map(String::as_str),
            Some("papers/final/paper-1")
        );
        assert_eq!(
            session.item_map.get("alias").map(String::as_str),
            Some("papers/final/paper-1")
        );
        assert_eq!(session.pending_saved[0].path, "papers/final/paper-1");
    }

    #[test]
    fn connector_does_not_start_parser_before_item_saved_handoff() {
        let parser_entrypoint = ["maybe_generate_paper_md_", "after_download"].concat();
        assert!(!include_str!("state.rs").contains(&parser_entrypoint));
        assert!(!include_str!("import.rs").contains(&parser_entrypoint));
        assert!(!include_str!("server.rs").contains(&parser_entrypoint));
    }
}
