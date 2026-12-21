//! Short-lived CLI authority and actual evidence/outputs owned by one desktop turn.
use super::models::AgentTurnFileChange;
use super::session::receipts::ReceiptFile;
use agentero_core::{
    error::AppError,
    features::context::{present_files, ContextGrant, PresentedFile},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex, RwLock, Weak,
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
    spent: usize,
    sources: Vec<String>,
    next_hit: usize,
    // Only identifiers returned by this live turn can be expanded. The
    // durable receipt still contains the full, revision-bound citations.
    hits: HashMap<String, String>,
    uri_to_hit: HashMap<String, String>,
    artifacts: Vec<PresentedFile>,
}

impl Usage {
    fn register_hit(&mut self, uri: &str) -> String {
        if let Some(existing) = self.uri_to_hit.get(uri) {
            return existing.clone();
        }
        self.next_hit += 1;
        let handle = format!("hit:{}", self.next_hit);
        self.hits.insert(handle.clone(), uri.to_owned());
        self.uri_to_hit.insert(uri.to_owned(), handle.clone());
        handle
    }
}

fn is_hit_handle(source: &str) -> bool {
    source.starts_with("agentero://hit/")
        || source
            .strip_prefix("hit:")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

pub struct HostedTurn {
    pub token: String,
    vault: PathBuf,
    window: Arc<RwLock<String>>,
    cancelled: watch::Receiver<bool>,
    revoked: AtomicBool,
    pub grant: Option<ContextGrant>,
    usage: Mutex<Usage>,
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
        vault: &Path,
        window: Arc<RwLock<String>>,
        cancelled: watch::Receiver<bool>,
        grant: Option<ContextGrant>,
    ) -> Arc<TurnLease> {
        let vault = agentero_core::fs::canonicalize_best_effort(vault);
        let token = uuid::Uuid::new_v4().to_string();
        let turn = Arc::new(Self {
            token,
            vault,
            window,
            cancelled,
            grant,
            revoked: AtomicBool::new(false),
            usage: Mutex::default(),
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
        self.window
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub fn vault(&self) -> &Path {
        &self.vault
    }
    pub fn read(&self, name: &str, mut args: Value) -> Result<Value, AppError> {
        let grant = self.grant.as_ref().ok_or_else(denied)?;
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_active()?;
        if name == "evidence_read" {
            if let Some(handle) = args["source"].as_str().filter(|s| is_hit_handle(s)) {
                let uri = usage.hits.get(handle).ok_or_else(|| {
                    AppError::domain(
                        "invalid_citation",
                        "Unknown or expired read_ref for this turn; repeat search or read the authorized path",
                    )
                })?;
                args["source"] = json!(uri);
            }
        }
        let (mut result, spent, sources) =
            match agentero_core::features::evidence::execute_scoped(grant, name, args, usage.spent)
            {
                Ok(outcome) => outcome,
                Err(err) => {
                    if matches!(err.code(), "ambiguous_quote" | "ambiguous_section") {
                        if let Some(mut details) = err.details().cloned() {
                            if let Some(candidates) =
                                details.get_mut("candidates").and_then(Value::as_array_mut)
                            {
                                for row in candidates.iter_mut() {
                                    if let Some(uri) = row["cite"].as_str().map(str::to_owned) {
                                        let handle = usage.register_hit(&uri);
                                        row["read_ref"] = json!(handle);
                                    }
                                }
                                return Err(err.with_details(details));
                            }
                        }
                    }
                    return Err(err);
                }
            };
        self.ensure_active()?;
        usage.spent += spent;
        if matches!(name, "evidence_search" | "paper_regions") {
            for row in result
                .get_mut("items")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(uri) = row["cite"].as_str().map(str::to_owned) {
                    let handle = usage.register_hit(&uri);
                    row["read_ref"] = json!(handle);
                }
                if name == "evidence_search" {
                    if let Some(obj) = row.as_object_mut() {
                        obj.remove("revision");
                    }
                }
            }
        } else if name == "evidence_read" {
            if let Some(uri) = result["section_start"]["cite"].as_str().map(str::to_owned) {
                let handle = usage.register_hit(&uri);
                result["section_start"]["read_ref"] = json!(handle);
            }
            for row in result
                .get_mut("evidence")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(uri) = row["cite"].as_str().map(str::to_owned) {
                    let handle = usage.register_hit(&uri);
                    row["read_ref"] = json!(handle);
                }
                if let Some(obj) = row.as_object_mut() {
                    obj.remove("revision");
                }
            }
            for row in result
                .get_mut("regions")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(uri) = row["cite"].as_str().map(str::to_owned) {
                    let handle = usage.register_hit(&uri);
                    row["read_ref"] = json!(handle);
                }
            }
        }
        for source in sources {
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
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        // The built-in Agentero Harness executes `agentero_core::ops` research
        // tools in-process rather than over the CLI mailbox, so harvest any
        // vault-verified `agentero://cite/…` URIs directly from the final prose.
        for uri in agentero_harness::agent::citations::extract_prose_citations(answer) {
            let base = uri.split_once("#excerpt=").map_or(uri.as_str(), |(b, _)| b);
            if !usage.sources.iter().any(|s| s == base)
                && agentero_core::features::evidence::resolve_citation(&self.vault, base).is_ok()
            {
                usage.sources.push(base.to_owned());
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use agentero_core::features::evidence::{read as evidence_read, ReadInput};

    #[test]
    fn receipt_harvests_verified_prose_citations_and_ignores_forged() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".agentero")).unwrap();
        std::fs::write(
            dir.path().join("note.md"),
            "# Findings\nMasked autoencoders reconstruct patches.\n",
        )
        .unwrap();

        let ev = evidence_read(
            dir.path(),
            ReadInput {
                source: "note.md".into(),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        let real_cite = ev["evidence"][0]["cite"].as_str().unwrap().to_string();
        let expected_base = real_cite
            .split_once("#excerpt=")
            .map_or(real_cite.as_str(), |(b, _)| b)
            .to_string();

        let (_tx, rx) = watch::channel(false);
        let lease = HostedTurn::begin(dir.path(), Arc::new(RwLock::new("main".into())), rx, None);
        let answer = format!(
            "As shown in [note]({real_cite}), while [fake](agentero://cite/fake/forged_payload) is ignored."
        );
        let (sources, artifacts) = lease.0.receipt(&answer, &[]);
        assert!(artifacts.is_empty());
        assert_eq!(sources, vec![expected_base]);
    }
}
