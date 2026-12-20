//! Agentero research operations as native tools.
//!
//! The curated operation catalog in `agentero_core::ops` (the same one that
//! backs the MCP server and the CLI) is bridged in-process: names,
//! descriptions and JSON Schemas come from the shipped MCP manifest, execution
//! goes through `ops::execute::run` with the session's Vault. The `vault`
//! argument is hidden from the model — a session is bound to one Vault.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use agentero_core::ops::execute::{
    self, operation, LocalHost, Permissions, ResearchOperation, ToolId,
};
use agentero_core::ops::OpSideEffect;
use async_trait::async_trait;
use serde_json::Value;
use std::sync::Arc;

/// Tools that make no sense inside a Vault-bound session.
const EXCLUDED: &[&str] = &["vault_list"];

pub struct ResearchTool {
    op: &'static ResearchOperation,
    name: String,
    description: String,
    parameters: Value,
}

impl ResearchTool {
    fn effect_of(op: &ResearchOperation) -> ToolEffect {
        match op.id {
            ToolId::MachineExec | ToolId::RunStart => ToolEffect::Exec,
            _ if op.spec.side_effects == OpSideEffect::Read => ToolEffect::Read,
            _ => ToolEffect::Write,
        }
    }
}

/// Build every research tool available with full grants.
pub fn research_tools() -> Vec<Arc<dyn Tool>> {
    let manifest: Value = match serde_json::from_str(agentero_core::ops::MCP_INTERFACE_JSON) {
        Ok(v) => v,
        Err(e) => {
            log::error!(target: "agentero::agent", "invalid MCP manifest: {e}");
            return Vec::new();
        }
    };
    let mut out: Vec<Arc<dyn Tool>> = Vec::new();
    for entry in manifest["tools"].as_array().into_iter().flatten() {
        let Some(name) = entry["name"].as_str() else {
            continue;
        };
        if EXCLUDED.contains(&name) {
            continue;
        }
        let Ok(op) = operation(name, Permissions::all()) else {
            continue; // desktop-only or otherwise not grantable headlessly
        };
        if op.authorize(Permissions::all()).is_err() {
            continue;
        }
        let mut parameters = entry["inputSchema"].clone();
        if let Some(props) = parameters
            .get_mut("properties")
            .and_then(Value::as_object_mut)
        {
            props.remove("vault");
        }
        if let Some(req) = parameters.get_mut("required").and_then(Value::as_array_mut) {
            req.retain(|r| r != "vault");
        }
        let title = entry["title"].as_str().unwrap_or(name);
        let description = entry["description"].as_str().unwrap_or(title).to_string();
        out.push(Arc::new(ResearchTool {
            op,
            name: name.to_string(),
            description,
            parameters,
        }));
    }
    out
}

#[async_trait]
impl Tool for ResearchTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn description(&self) -> String {
        self.description.clone()
    }
    fn parameters(&self) -> Value {
        self.parameters.clone()
    }
    fn kind(&self) -> ToolKind {
        let n = self.name.as_str();
        if matches!(self.op.id, ToolId::MachineExec | ToolId::RunStart) {
            ToolKind::Execute
        } else if n.ends_with("_remove") || n == "run_cancel" {
            ToolKind::Delete
        } else if n == "file_move" {
            ToolKind::Move
        } else if n.ends_with("_search")
            || n.ends_with("_list")
            || n == "paper_discover"
            || n == "table_query"
            || n == "analytics_query"
        {
            ToolKind::Search
        } else if n == "paper_import" {
            ToolKind::Fetch
        } else if self.op.spec.side_effects == OpSideEffect::Read {
            ToolKind::Read
        } else {
            ToolKind::Edit
        }
    }
    fn effect(&self) -> ToolEffect {
        Self::effect_of(self.op)
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let hint = ["query", "id", "paper", "path", "uri", "sql"]
            .iter()
            .find_map(|k| args.get(*k).and_then(Value::as_str))
            .map(|s| {
                let short: String = s.chars().take(60).collect();
                format!(" · {short}")
            })
            .unwrap_or_default();
        format!("{}{hint}", self.op.spec.summary)
    }
    async fn call(&self, ctx: &ToolContext, mut args: Value) -> ToolOutput {
        let Some(vault) = ctx.vault.clone() else {
            return ToolOutput::error(
                "this session is not bound to an Agentero Vault; research tools are unavailable",
            );
        };
        if args.is_null() {
            args = Value::Object(Default::default());
        }
        if let Some(obj) = args.as_object_mut() {
            obj.remove("vault");
        }
        let host = Arc::new(LocalHost {
            translator_url: None,
        });
        let run = execute::run(host, vault, self.op, args, Permissions::all());
        let result = tokio::select! {
            r = run => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };
        match result {
            Ok(value) => {
                let text =
                    serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
                ToolOutput::ok(ctx.cap_tool_output(&self.name, &text, MAX_TOOL_OUTPUT_CHARS))
            }
            Err(e) => ToolOutput::error(format!("{e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridges_manifest_without_vault_argument() {
        let tools = research_tools();
        assert!(
            tools.len() > 20,
            "expected the curated catalog, got {}",
            tools.len()
        );
        let search = tools
            .iter()
            .find(|t| t.name() == "evidence_search")
            .expect("evidence_search");
        assert_eq!(search.effect(), ToolEffect::Read);
        assert!(search.parameters()["properties"].get("vault").is_none());
        assert!(tools.iter().all(|t| t.name() != "vault_list"));
        let exec = tools.iter().find(|t| t.name() == "machine_exec");
        if let Some(exec) = exec {
            assert_eq!(exec.effect(), ToolEffect::Exec);
        }
    }

    #[tokio::test]
    async fn refuses_without_vault() {
        let tools = research_tools();
        let t = tools.iter().find(|t| t.name() == "paper_list").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let out = t.call(&ctx, serde_json::json!({})).await;
        assert!(out.is_error);
    }
}
