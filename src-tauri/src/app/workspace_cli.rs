//! Acknowledge CLI requests only after the owning desktop workspace has handled them.
use agentero_core::features::open_request::desktop::*;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, Manager};

use crate::app::events_contract::{emit_window, WorkspaceCliRequestEvent};
use crate::core::vault_session::VaultHolders;
use crate::integration::mcp::McpController;

type ReplySender = (String, tokio::sync::oneshot::Sender<WorkspaceReply>);
static PENDING: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, ReplySender>>,
> = std::sync::LazyLock::new(std::sync::Mutex::default);

/// Drop all pending CLI reply channels on app exit so waiting tasks fail fast
/// instead of hanging until their timeout expires.
pub(crate) fn shutdown_all() {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// Where a request directory was found. A vault mailbox only accepts requests
/// carrying a live turn token bound to that vault; the config-dir endpoint
/// serves tokenless user-shell calls.
#[derive(Clone)]
enum Origin {
    Endpoint,
    Vault(PathBuf),
}

#[tauri::command]
pub fn workspace_cli_reply(window: tauri::WebviewWindow, reply: WorkspaceReply) {
    let mut waiting = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if waiting
        .get(&reply.id)
        .is_some_and(|(label, _)| label == window.label())
    {
        if let Some((_, tx)) = waiting.remove(&reply.id) {
            let _ = tx.send(reply);
        }
    }
}

#[tauri::command]
pub async fn workspace_open_source(
    app: AppHandle,
    vault: String,
    source: String,
) -> Result<(), crate::core::error::CommandError> {
    use agentero_core::features::context::present_files;
    use tauri_plugin_opener::OpenerExt;
    if !source.starts_with("agentero://cite/") {
        // Recheck at click time: the file might have moved since the turn ended.
        let root = Path::new(&vault);
        let files =
            present_files(root, std::slice::from_ref(&source), None).map_err(|e| e.to_string())?;
        if files[0].preview_kind().is_none() {
            return app
                .opener()
                .reveal_item_in_dir(root.join(&files[0].path))
                .map_err(|e| e.to_string().into());
        }
    }
    let request = WorkspaceRequest {
        id: uuid::Uuid::new_v4().to_string(),
        route: "app open".into(),
        vault: Some(vault),
        token: None,
        args: json!({"target": source}),
    };
    let value = dispatch(&app, request).await?;
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        return Err(message.into());
    }
    Ok(())
}

pub fn start(app: AppHandle) -> Result<(), crate::core::error::AppError> {
    use std::io::Write;
    let marker = endpoint_marker();
    let parent = marker.parent().unwrap();
    std::fs::create_dir_all(parent)?;
    let dir = private_dir(Some(parent), "workspace-")?;
    let mut ready = tempfile::NamedTempFile::new_in(parent)?;
    ready.write_all(dir.path().file_name().unwrap().to_string_lossy().as_bytes())?;
    let lease = acquire_endpoint_lease(dir.path())?;
    ready.persist(&marker).map_err(|e| e.error)?;
    tauri::async_runtime::spawn(async move {
        let _lease = lease;
        let mut logged_keys: Vec<String> = Vec::new();
        loop {
            let interval = if crate::features::agent::hosted_turn::HostedTurn::has_active_turn() {
                Duration::from_millis(25)
            } else {
                Duration::from_millis(150)
            };
            tokio::time::sleep(interval).await;
            // The endpoint dir vanishes when the host lease is released.
            if scan_dir(&app, dir.path(), &Origin::Endpoint).await.is_err() {
                break;
            }
            let keys = app.state::<VaultHolders>().vault_keys();
            if keys != logged_keys {
                log::info!(target: "agentero::cli", "vault mailboxes now {:?}", keys);
                logged_keys = keys.clone();
            }
            for key in keys {
                let root = PathBuf::from(key);
                let ipc = root.join(".agentero").join("ipc");
                let _ = scan_dir(&app, &ipc, &Origin::Vault(root)).await;
            }
        }
    });
    Ok(())
}

async fn scan_dir(app: &AppHandle, dir: &Path, origin: &Origin) -> Result<(), ()> {
    let Ok(entries) = tokio::fs::read_dir(dir).await else {
        return Err(());
    };
    let mut entries = entries;
    while let Ok(Some(entry)) = entries.next_entry().await {
        if !entry.file_name().to_string_lossy().starts_with("request-")
            || !entry.file_type().await.is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let path = entry.path();
        // A crashed CLI can leave a request dir behind; the live deadline is
        // under 7 minutes, so anything older is an orphan.
        if matches!(origin, Origin::Vault(_)) && orphaned(&path).await {
            let _ = tokio::fs::remove_dir_all(&path).await;
            continue;
        }
        let claimed = path.join("claimed");
        if tokio::fs::rename(path.join("request"), &claimed)
            .await
            .is_ok()
        {
            let app = app.clone();
            let origin = origin.clone();
            tauri::async_runtime::spawn(async move {
                handle(app, path, claimed, origin).await;
            });
        }
    }
    Ok(())
}

async fn orphaned(path: &Path) -> bool {
    tokio::fs::metadata(path)
        .await
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > Duration::from_secs(600))
}

async fn handle(app: AppHandle, dir: PathBuf, file: PathBuf, origin: Origin) {
    let id = dir.file_name().unwrap().to_string_lossy().into_owned();
    let result = async {
        let info = tokio::fs::symlink_metadata(&file)
            .await
            .map_err(|e| e.to_string())?;
        // Hosted writes transport up to 2 MiB of decoded file content plus
        // base64 or JSON escaping. Core enforces the decoded size on write.
        let packet_limit = match origin {
            Origin::Vault(_) => {
                2 * agentero_core::features::vault::files::MAX_TEXT_BYTES as u64 + 65536
            }
            Origin::Endpoint => 2_000_000,
        };
        if !info.is_file() || info.len() > packet_limit {
            return Err("invalid desktop request".into());
        }
        let bytes = tokio::fs::read(file).await.map_err(|e| e.to_string())?;
        let request: WorkspaceRequest =
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if request.id != id {
            return Err("request ID mismatch".into());
        }
        admit(&origin, &request)?;
        dispatch(&app, request).await
    }
    .await;
    let reply = match result {
        Ok(value) => WorkspaceReply {
            id,
            value,
            error: None,
        },
        Err(e) => WorkspaceReply {
            id,
            value: Value::Null,
            error: Some(e),
        },
    };
    let _ = write_packet(&dir, "reply", &reply);
}

/// Vault-mailbox requests must carry a live turn token bound to that vault;
/// endpoint requests may be tokenless user-shell calls.
fn admit(origin: &Origin, request: &WorkspaceRequest) -> Result<(), String> {
    if let Origin::Vault(root) = origin {
        let turn = crate::features::agent::hosted_turn::HostedTurn::lookup(
            request.token.as_deref().unwrap_or(""),
        )
        .map_err(|e| e.to_string())?;
        if turn.vault() != root.as_path() {
            return Err("turn does not own this vault".into());
        }
    }
    Ok(())
}

fn host_error(e: agentero_core::error::AppError) -> Value {
    json!({"error_code":e.code(),"message":e.to_string(),"details":e.details().cloned().unwrap_or_else(||json!({}))})
}

async fn dispatch(app: &AppHandle, request: WorkspaceRequest) -> Result<Value, String> {
    if let Some(token) = request.token.clone() {
        use crate::features::agent::hosted_turn::HostedTurn;
        use agentero_core::error::AppError;
        let turn = match HostedTurn::lookup(&token) {
            Ok(turn) => turn,
            Err(e) => return Ok(host_error(e)),
        };
        if request
            .vault
            .as_deref()
            .is_some_and(|v| Path::new(v) != turn.vault())
        {
            return Ok(host_error(AppError::domain(
                "scope_denied",
                "turn does not own this vault",
            )));
        }
        let route = request.route.clone();
        let args = request.args.clone();
        if route.starts_with("app ") && route != "app present" {
            if !matches!(
                route.as_str(),
                "app open" | "app split" | "app close" | "app window" | "app views"
            ) {
                return Ok(host_error(AppError::domain(
                    "scope_denied",
                    "operation is outside the current turn",
                )));
            }
            let mut forwarded = WorkspaceRequest {
                id: request.id.clone(),
                route,
                vault: Some(turn.vault().display().to_string()),
                token: None,
                args,
            };
            let owner = turn.window_label();
            if forwarded.args["window"]
                .as_str()
                .is_some_and(|w| w != owner)
            {
                return Ok(host_error(AppError::domain(
                    "scope_denied",
                    "turn does not own this window",
                )));
            }
            forwarded.args["window"] = json!(owner);
            return Ok(match dispatch_app(app, forwarded).await {
                Ok(data) => data,
                Err(e) => host_error(AppError::message(e)),
            });
        }
        let response = if route == "app present" {
            tokio::task::spawn_blocking(move || turn.present(&args))
                .await
                .map_err(|e| e.to_string())?
        } else {
            // Only share desktop integrations. The turn owns the vault and
            // approval policy, independently of the external MCP listener.
            let host = app.state::<Arc<McpController>>().inner().clone();
            turn.execute(host, &route, args).await
        };
        return Ok(match response {
            Ok(data) => data,
            Err(e) => host_error(e),
        });
    }
    dispatch_app(app, request).await
}

async fn dispatch_app(app: &AppHandle, mut request: WorkspaceRequest) -> Result<Value, String> {
    let explicit = request.args["window"].as_str().map(str::to_owned);
    let reference = match request.route.as_str() {
        "app close" => request.args["view"].as_str(),
        "app split" => request.args["beside"].as_str(),
        _ => None,
    }
    .map(str::to_owned);
    if request.route == "app views" || (explicit.is_none() && reference.is_some()) {
        let mut labels = app
            .webview_windows()
            .into_keys()
            .filter(|l| l == "main" || l.starts_with("doc-"))
            .collect::<Vec<_>>();
        if let Some(label) = &explicit {
            if !labels.contains(label) {
                return Err(format!("workspace window not found: {label}"));
            }
            labels.retain(|l| l == label);
        }
        labels.sort();
        let mut items = Vec::new();
        for label in labels {
            let mut query = request.clone();
            query.route = "app views".into();
            let result = ask_window(app, &label, query).await?;
            if let Some(rows) = result["items"].as_array() {
                items.extend(rows.iter().cloned());
            }
        }
        if request.route == "app views" {
            return Ok(json!({"items":items}));
        }
        let matches = items
            .iter()
            .filter(|row| row["view"].as_str() == reference.as_deref())
            .collect::<Vec<_>>();
        if matches.len() != 1 {
            return Err("view not found or ambiguous; use app views and --window".into());
        }
        request.args["window"] = matches[0]["window"].clone();
    }
    if crate::app::workflow_cli::is_route(&request.route) {
        return match crate::app::workflow_cli::dispatch(
            app,
            &request.route,
            request.vault.as_deref(),
            &request.args,
        )
        .await
        {
            Ok(value) => Ok(value),
            Err(err) => Ok(host_error(err)),
        };
    }
    if request.route == "paper analyze" {
        let vault_str = request.vault.as_deref().ok_or("select a vault")?;
        let vault = Path::new(vault_str);
        let paper_ref = request.args["paper"]
            .as_str()
            .ok_or("missing paper argument")?;
        let paper = agentero_core::features::catalog::papers::resolve_paper(vault, paper_ref)
            .map_err(|e| e.to_string())?;
        let refresh = request.args["refresh"] == true;
        return match run_desktop_layout_analyze(app, vault, &paper.path, refresh).await {
            Ok(outcome) => Ok(json!({
                "paper": paper.path,
                "assets": [
                    {"id": "layout", "path": outcome.sidecar_path, "outcome": "available"},
                    {"id": "regions", "path": outcome.index_path, "outcome": "available"},
                ]
            })),
            Err(err) => Ok(host_error(err)),
        };
    }
    if !matches!(
        request.route.as_str(),
        "app open" | "app split" | "app close" | "app window"
    ) {
        return Err("unknown desktop operation".into());
    }
    if let Some(target) = request.args["target"].as_str().map(str::to_owned) {
        let vault = Path::new(request.vault.as_deref().ok_or("select a vault")?);
        let (rel, loc) = if target.starts_with("agentero://cite/") {
            match agentero_core::features::evidence::resolve_citation(vault, &target) {
                Ok(loc) => loc,
                Err(error) => return Ok(host_error(error)),
            }
        } else if let Ok(rel) = agentero_core::features::open_request::normalize_vault_rel(&target)
        {
            if let Ok(actual) = vault.join(&rel).canonicalize() {
                if !actual.starts_with(vault.canonicalize().map_err(|e| e.to_string())?) {
                    return Err("target is outside the vault".into());
                }
                (rel, Value::Null)
            } else {
                let p = agentero_core::features::catalog::papers::lookup_paper_ref(vault, &target)
                    .map_err(|e| e.to_string())?;
                use agentero_core::features::catalog::papers::PaperRefLookup;
                match p {
                    PaperRefLookup::Found(p) => (p.path, Value::Null),
                    PaperRefLookup::Ambiguous(paths) => {
                        return Ok(host_error(
                            agentero_core::error::AppError::domain(
                                "paper_ambiguous",
                                "multiple papers match this target",
                            )
                            .with_details(json!({"candidates":paths})),
                        ))
                    }
                    PaperRefLookup::NotFound => {
                        return Ok(host_error(agentero_core::error::AppError::domain(
                            "source_not_found",
                            "target not found",
                        )))
                    }
                }
            }
        } else {
            return Err("target must be a vault-relative path, paper or cite".into());
        };
        request.args["target"] = Value::String(rel);
        request.args["locator"] = loc;
    }
    let label = request.args["window"]
        .as_str()
        .unwrap_or("main")
        .to_string();
    ask_window(app, &label, request).await
}

pub(super) async fn ask_window(
    app: &AppHandle,
    label: &str,
    mut request: WorkspaceRequest,
) -> Result<Value, String> {
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("workspace window not found: {label}"))?;
    if request.route == "app open" {
        crate::app::window::commands::raise_existing_window(&window);
    }
    request.id = uuid::Uuid::new_v4().to_string();
    let id = request.id.clone();
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), (label.to_string(), sender));
    let is_doc_close = request.route == "app close" && label.starts_with("doc-");
    let result = async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(if matches!(request.route.as_str(), "app open" | "workflow review") { 45 } else { 10 });
        let event = WorkspaceCliRequestEvent(request.clone());
        loop {
            emit_window(app, window.label(), &event).map_err(|e| e.to_string())?;
            let response = tokio::time::timeout(Duration::from_millis(300), &mut receiver).await;
            if let Ok(response) = response {
                let reply = response.map_err(|_| "workspace closed")?;
                if let Some(error) = reply.error {
                    return Err(error);
                }
                if !is_doc_close {
                    return Ok(reply.value);
                }
                // A close request can be vetoed after WebviewWindow.close() resolves.
                while tokio::time::Instant::now() < deadline {
                    if app.get_webview_window(label).is_none() {
                        return Ok(reply.value);
                    }
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                return Err("document window refused to close".into());
            }
            if is_doc_close && app.get_webview_window(label).is_none() {
                return Ok(json!({"changed": true, "items":[{"id":request.args["view"], "outcome":"closed"}], "preview":false}));
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("workspace did not acknowledge command".into());
            }
        }
    }
    .await;
    PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    result
}

/// Enqueue `JobKind::LayoutAnalyze` on the desktop `JobCenter` and wait until
/// it settles (up to 300s). Shared by desktop MCP `paper_analyze` and the
/// local-ONNX CLI forwarder (`agentero paper analyze`).
pub(crate) async fn run_desktop_layout_analyze(
    app: &AppHandle,
    vault: &Path,
    paper_rel: &str,
    force: bool,
) -> Result<
    agentero_core::features::pdf::layout_analyze::AnalyzeLayoutOutcome,
    agentero_core::error::AppError,
> {
    use crate::features::jobs::{JobCenter, JobLane, JobState};
    use agentero_core::error::AppError;
    use agentero_core::features::pdf::layout_analyze::AnalyzeLayoutOutcome;
    use agentero_core::features::pdf::layout_region::{LAYOUT_INDEX_FILE, LAYOUT_SIDECAR_FILE};

    let paper_rel = paper_rel.trim_matches(['/', '\\']);
    let paper_dir = vault.join(paper_rel);
    if !agentero_core::features::paper::capabilities::has_local_pdf(&paper_dir) {
        return Err(AppError::domain(
            "layout_pdf_missing",
            format!("{paper_rel} has no local PDF; import one first"),
        ));
    }

    let backend = app
        .try_state::<crate::features::system::settings::AppSettingsStore>()
        .map(|s| s.layout_backend())
        .unwrap_or_else(|| "local".to_string());
    if !backend.eq_ignore_ascii_case("local") {
        let mut args =
            agentero_core::features::pdf::layout_analyze::AnalyzeLayoutArgs::new(vault, paper_rel);
        args.force = force;
        return agentero_core::features::pdf::layout_analyze::analyze_paper_layout(args).await;
    }

    let canonical_vault = agentero_core::fs::canonicalize_best_effort(vault)
        .to_string_lossy()
        .into_owned();
    let holders = app.state::<VaultHolders>();
    if holders
        .ready_workspace_holders(&canonical_vault)
        .await
        .is_empty()
    {
        return Err(AppError::domain(
            "vault_not_open",
            "local ONNX layout analysis requires this vault to be open in Agentero desktop; run `agentero app open` first or pass --provider paddle|mineru|llamaparse",
        ));
    }

    let center = app.state::<JobCenter>();
    center.refresh_layout_backend().await;
    let (layout, _) = center
        .enqueue_layout_analysis_with_translate(vault, paper_rel, JobLane::Normal, force, false)
        .await;
    let job_id = layout.id.clone();
    let started = center.announce_and_start(app, layout).await;
    let sidecar_rel = format!("{paper_rel}/source/{LAYOUT_SIDECAR_FILE}");
    let index_rel = format!("{paper_rel}/source/{LAYOUT_INDEX_FILE}");

    let mut current = started;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
    while matches!(current.state, JobState::Queued | JobState::Running) {
        if tokio::time::Instant::now() >= deadline {
            return Err(AppError::domain(
                "layout_analysis_timeout",
                "layout analysis is still running in desktop; poll paper_get to check status",
            ));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        let jobs = center.list(Some(vault), Some(paper_rel)).await;
        let Some(found) = jobs.into_iter().find(|j| j.id == job_id) else {
            break;
        };
        current = found;
    }

    match current.state {
        JobState::Succeeded | JobState::Skipped => Ok(AnalyzeLayoutOutcome {
            provider: backend,
            sidecar_mode: String::new(),
            from_cache: current.state == JobState::Skipped,
            region_count: 0,
            index_count: 0,
            page_count: 0,
            analyzed_pages: Vec::new(),
            elapsed_ms: 0,
            sidecar_path: sidecar_rel,
            index_path: index_rel,
        }),
        JobState::Failed => Err(AppError::domain(
            "layout_analysis_failed",
            current
                .error
                .unwrap_or_else(|| "desktop layout analysis failed".to_string()),
        )),
        JobState::Cancelled => Err(AppError::domain(
            "layout_analysis_cancelled",
            current
                .error
                .unwrap_or_else(|| "desktop layout analysis cancelled".to_string()),
        )),
        JobState::Queued | JobState::Running => Err(AppError::domain(
            "layout_analysis_timeout",
            "layout analysis is still running in desktop; poll paper_get to check status",
        )),
    }
}
