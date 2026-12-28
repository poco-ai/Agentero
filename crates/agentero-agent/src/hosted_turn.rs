//! Short-lived CLI authority and actual evidence/outputs owned by one desktop turn.
use super::models::AgentTurnFileChange;
use super::session::receipts::ReceiptFile;
use crate::acp::interaction::{PermissionOptionView, PermissionPolicy, PermissionRequestEvent};
use crate::runtime::{events::AgentEventEmitter, gates::PermissionGate};
use crate::session::{changes::TurnChangeTracker, RunOnceParams};
use agentero_core::ops::{
    self,
    execute::{self, OperationHost, Permissions},
    OpSideEffect,
};
use agentero_core::{
    error::AppError,
    features::context::{present_files, PresentedFile},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex, Weak,
    },
};
use tokio::sync::watch;

static TURNS: LazyLock<Mutex<HashMap<String, Weak<HostedTurn>>>> = LazyLock::new(Mutex::default);

fn denied() -> AppError {
    AppError::domain("scope_denied", "unknown, expired or revoked desktop turn")
}

#[derive(Default)]
struct Usage {
    history: Option<ReceiptFile>,
    sources: Vec<String>,
    next_hit: usize,
    // Only identifiers returned by this live turn can be expanded. The
    // durable receipt still contains the full, revision-bound citations.
    hits: HashMap<String, String>,
    uri_to_hit: HashMap<String, String>,
    artifacts: Vec<PresentedFile>,
}

impl Usage {
    fn register_hit(&mut self, row: &mut Value) {
        let Some(uri) = row["cite"].as_str() else {
            return;
        };
        let handle = self.uri_to_hit.entry(uri.to_owned()).or_insert_with(|| {
            self.next_hit += 1;
            let handle = format!("hit:{}", self.next_hit);
            self.hits.insert(handle.clone(), uri.to_owned());
            handle
        });
        row["read_ref"] = json!(handle);
    }
}

fn is_hit_handle(source: &str) -> bool {
    source.starts_with("agentero://hit/")
        || source
            .strip_prefix("hit:")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

pub struct HostedTurn {
    token: String,
    pub(crate) cli_prefix: String,
    vault: PathBuf,
    app: AgentEventEmitter,
    session: String,
    policy: PermissionPolicy,
    gate: PermissionGate,
    approvals: tokio::sync::Mutex<Vec<(String, Value)>>,
    acp_decisions: Mutex<Vec<(String, Value, bool)>>,
    cancelled: watch::Receiver<bool>,
    revoked: AtomicBool,
    usage: Mutex<Usage>,
    changes: Arc<Mutex<TurnChangeTracker>>,
}

/// Only the running task owns the lease. In-flight requests cannot extend it.
pub(crate) struct TurnLease(pub Arc<HostedTurn>);
impl Drop for TurnLease {
    fn drop(&mut self) {
        self.0.revoked.store(true, Ordering::Release);
        TURNS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0.token);
    }
}

impl HostedTurn {
    pub(crate) fn begin(
        params: &RunOnceParams,
        env: &crate::acp::terminal::TurnEnv,
        changes: Arc<Mutex<TurnChangeTracker>>,
    ) -> Arc<TurnLease> {
        let turn = Arc::new(Self {
            token: env.token.clone(),
            vault: env.vault.clone(),
            cli_prefix: agentero_core::features::context::hosted_cli_prefix(&env.cli),
            app: params.app.clone(),
            session: params.session_id.clone(),
            policy: params.permission_policy,
            gate: params.permission_gate.clone(),
            approvals: Default::default(),
            acp_decisions: Default::default(),
            cancelled: params.cancellation.clone(),
            revoked: AtomicBool::new(false),
            usage: Mutex::default(),
            changes,
        });
        TURNS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(turn.token.clone(), Arc::downgrade(&turn));
        Arc::new(TurnLease(turn))
    }
    pub fn has_active_turn() -> bool {
        TURNS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter_map(Weak::upgrade)
            .any(|turn| turn.ensure_active().is_ok())
    }
    pub fn lookup(token: &str) -> Result<Arc<Self>, AppError> {
        let turn = TURNS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(token)
            .and_then(Weak::upgrade)
            .ok_or_else(denied)?;
        turn.ensure_active()?;
        Ok(turn)
    }
    fn ensure_active(&self) -> Result<(), AppError> {
        if self.revoked.load(Ordering::Acquire) || *self.cancelled.borrow() {
            Err(denied())
        } else {
            Ok(())
        }
    }
    pub fn window_label(&self) -> String {
        self.app.window_label()
    }
    pub fn vault(&self) -> &Path {
        &self.vault
    }
    pub(crate) fn record_permission(
        &self,
        request: &agent_client_protocol::v1::schema::RequestPermissionRequest,
        response: &agent_client_protocol::v1::schema::RequestPermissionResponse,
    ) {
        use agent_client_protocol::v1::schema::{PermissionOptionKind, RequestPermissionOutcome};
        let Some(input) = &request.tool_call.fields.raw_input else {
            return;
        };
        let (Some(tool), Some(args)) = (input["tool"].as_str(), input["arguments"].as_object())
        else {
            return;
        };
        if !ops::get(tool).is_some_and(|op| {
            op.mcp_tool.as_deref() == Some(tool) && op.side_effects != OpSideEffect::Read
        }) {
            return;
        }
        let allowed = match &response.outcome {
            RequestPermissionOutcome::Selected(choice) => request.options.iter().any(|option| {
                option.option_id == choice.option_id
                    && matches!(
                        option.kind,
                        PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways
                    )
            }),
            _ => false,
        };
        self.acp_decisions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((tool.into(), Value::Object(args.clone()), allowed));
    }

    /// Match the operation and normalized input within this live turn. Never infer
    /// write authority from a shell title or a blanket file-access approval.
    async fn authorize_write(&self, name: &str, args: &Value) -> Result<(), AppError> {
        let refused = || {
            AppError::domain(
                "permission_denied",
                format!("Desktop permission denied for {name}"),
            )
        };
        match self.policy {
            PermissionPolicy::Restricted => {
                let action = format!("Agentero · {}", name.replace('_', " "));
                log::info!(
                    target: "agentero::agent",
                    "session={} auto-declined desktop CLI write in restricted mode: {action}",
                    self.session
                );
                self.app.emit(crate::host::AgentWindowEvent::Status(
                    crate::models::AgentStatusEvent {
                        session_id: self.session.clone(),
                        phase: "permission-declined-restricted".to_owned(),
                        detail: Some(action),
                    },
                ));
                return Err(refused());
            }
            PermissionPolicy::Auto => return self.ensure_active(),
            PermissionPolicy::Ask => {}
        }
        let mut approvals = self.approvals.lock().await;
        self.ensure_active()?;
        if approvals
            .iter()
            .any(|(op, input)| op == name && input == args)
        {
            return Ok(());
        }
        let decision = {
            let mut decisions = self.acp_decisions.lock().unwrap_or_else(|e| e.into_inner());
            decisions
                .iter()
                .position(|(id, input, _)| name == id && input == args)
                .map(|i| decisions.remove(i).2)
        };
        if decision == Some(false) {
            return Err(refused());
        }
        if decision.is_none() {
            let id = uuid::Uuid::new_v4().to_string();
            let request = PermissionRequestEvent {
                request_id: id.clone(),
                session_id: self.session.clone(),
                title: format!("Agentero · {}", name.replace('_', " ")),
                kind: Some("edit".into()),
                paths: args
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(key, _)| {
                        matches!(
                            key.as_str(),
                            "paper"
                                | "path"
                                | "paths"
                                | "folder"
                                | "directory"
                                | "inputs"
                                | "source"
                                | "destination"
                                | "from"
                                | "to"
                                | "into"
                                | "id"
                                | "mode"
                                | "title"
                                | "status"
                                | "tags"
                                | "state"
                                | "content"
                                | "changes"
                                | "patch"
                        )
                    })
                    .map(|(key, value)| {
                        format!(
                            "{key}: {}",
                            value.to_string().chars().take(300).collect::<String>()
                        )
                    })
                    .collect(),
                options: vec![PermissionOptionView {
                    option_id: "allow_once".into(),
                    name: String::new(),
                    kind: "allow_once".into(),
                }],
            };
            let answer = self.gate.register(
                &self.app,
                &id,
                &self.session,
                crate::host::AgentWindowEvent::PermissionRequest(request),
            );
            let mut cancelled = self.cancelled.clone();
            let answer = tokio::select! {
                result=tokio::time::timeout(std::time::Duration::from_secs(300),answer)=>result,
                _=cancelled.changed()=>return Err(denied()),
            };
            if !matches!(answer,Ok(Ok(Some(choice))) if choice=="allow_once") {
                return Err(refused());
            }
            self.ensure_active()?;
        }
        // Only an idempotent retry may reuse a completed one-shot approval.
        if args["request_id"].is_string() {
            approvals.push((name.to_owned(), args.clone()));
        }
        Ok(())
    }

    pub async fn execute(
        &self,
        host: Arc<dyn OperationHost>,
        name: &str,
        mut args: Value,
    ) -> Result<Value, AppError> {
        self.ensure_active()?;
        let spec =
            ops::get(name).ok_or_else(|| AppError::domain("unknown_tool", "Unknown operation"))?;
        if spec.requires_standalone_cli()
            || ["to_vault", "allow_vault", "vault"]
                .iter()
                .any(|field| args.get(field).is_some())
        {
            return Err(AppError::domain(
                "scope_denied",
                "Desktop commands stay in the active vault",
            ));
        }
        // Native CLI commands keep their existing handlers and confirmation rules.
        if spec.mcp_tool.is_none() {
            if spec.side_effects != OpSideEffect::Read {
                self.authorize_write(name, &args).await?;
            }
            return Ok(Value::Null);
        }
        let permissions = Permissions {
            write: spec.side_effects != OpSideEffect::Read,
            online: true,
            full_text: true,
        };
        let op = execute::operation(name, permissions)?;
        if op.writes() {
            op.validate_input(&args)?;
            self.authorize_write(name, &args).await?;
        }
        if name == "evidence_read" {
            if let Some(handle) = args["source"].as_str().filter(|s| is_hit_handle(s)) {
                let usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
                let uri = usage.hits.get(handle).ok_or_else(|| {
                    AppError::domain(
                        "invalid_citation",
                        "Unknown or expired read_ref for this turn; repeat search or read the source path",
                    )
                })?;
                args["source"] = json!(uri);
            }
        }
        self.ensure_active()?;
        let writes = self
            .changes
            .lock()
            .ok()
            .and_then(|changes| changes.writes());
        let response =
            execute::run_cli(host, self.vault.clone(), op, args, permissions, writes).await;
        self.ensure_active()?;
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        let mut result = match response {
            Ok(value) => value,
            Err(err) => {
                if matches!(err.code(), "ambiguous_quote" | "ambiguous_section") {
                    if let Some(mut details) = err.details().cloned() {
                        if let Some(candidates) =
                            details.get_mut("candidates").and_then(Value::as_array_mut)
                        {
                            for row in candidates.iter_mut() {
                                usage.register_hit(row);
                            }
                            return Err(err.with_details(details));
                        }
                    }
                }
                return Err(err);
            }
        };
        self.ensure_active()?;
        let lists: &[&str] = match name {
            "evidence_search" | "paper_regions" => &["items"],
            "evidence_read" => {
                if let Some(start) = result.get_mut("section_start") {
                    usage.register_hit(start);
                }
                &["evidence", "regions"]
            }
            _ => &[],
        };
        for &list in lists {
            for row in result
                .get_mut(list)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                usage.register_hit(row);
                if name == "evidence_search" || list == "evidence" {
                    if let Some(obj) = row.as_object_mut() {
                        obj.remove("revision");
                    }
                }
            }
        }
        for source in
            agentero_core::features::evidence::returned_sources(&self.vault, name, &result)?
        {
            if !usage.sources.contains(&source) {
                usage.sources.push(source);
            }
        }
        Ok(result)
    }
    pub fn bind_history(&self, agent: &str, session: &str, message: &str) -> Result<(), AppError> {
        let history = ReceiptFile::new(&self.vault, agent, session, message)?;
        self.usage.lock().unwrap_or_else(|e| e.into_inner()).history = Some(history);
        Ok(())
    }
    pub fn present(&self, args: &Value) -> Result<Value, AppError> {
        let paths: Vec<String> = serde_json::from_value(args["paths"].clone())?;
        let files = present_files(&self.vault, &paths, args["title"].as_str())?;
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_active()?;
        let mut items = Vec::new();
        let mut artifacts = usage.artifacts.clone();
        for file in files {
            let preview = file.preview_kind();
            items.push(json!({"path":file.path,"open_ref":file.path,"preview_kind":preview}));
            if !artifacts.iter().any(|f| f.path == file.path) {
                artifacts.push(file);
            }
        }
        let history = usage.history.as_ref().ok_or_else(|| {
            AppError::domain("turn_unavailable", "the provider session has not started")
        })?;
        history.write("", &usage.sources, &artifacts, &[])?;
        usage.artifacts = artifacts;
        Ok(json!({"items":items}))
    }
    pub fn receipt(
        &self,
        answer: &str,
        changed_files: &[AgentTurnFileChange],
    ) -> (Vec<String>, Vec<PresentedFile>) {
        let usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(file) = &usage.history {
            if let Err(error) = file.write(answer, &usage.sources, &usage.artifacts, changed_files)
            {
                log::warn!(target:"agentero::agent","save turn receipt: {error}");
            }
        }
        (usage.sources.clone(), usage.artifacts.clone())
    }
}

pub fn revoke_window(label: &str, vault: Option<&Path>) {
    for turn in TURNS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter_map(Weak::upgrade)
    {
        if turn.window_label() == label && vault.is_none_or(|v| v == turn.vault) {
            turn.revoked.store(true, Ordering::Release);
        }
    }
}
