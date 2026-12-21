//! Prefix-invariant two-tier tool discovery (`tool_search` + `tool_invoke`).
//!
//! When a Vault session registers 48+ in-process research tools plus external MCP
//! tools, advertising every JSON Schema on every turn wastes ~15,000 tokens and
//! mutating `ModelRequest.tools` mid-session busts LLM KV-cache prefixes.
//!
//! Instead, when total registered tools exceed [`DEFERRED_TOOL_THRESHOLD`],
//! `ModelRequest.tools` stays frozen to [`CORE_TOOL_NAMES`] (`~15` high-frequency
//! tools plus `tool_search` and `tool_invoke`), while deferred tools are indexed
//! in a ~250-token domain directory in the frozen system prompt. Calling
//! `tool_search` returns exact JSON Schemas in the message tail (100% cache hit),
//! and `tool_invoke` executes any deferred tool with its real `ToolEffect`,
//! `ToolKind`, title and permission checks unwrapped by the agent loop.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, ToolRegistry};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

/// Below this total tool count, advertise every tool directly in `ModelRequest.tools`.
pub const DEFERRED_TOOL_THRESHOLD: usize = 20;

/// High-frequency tools kept in the frozen `ModelRequest.tools` prefix.
pub const CORE_TOOL_NAMES: &[&str] = &[
    "read",
    "write",
    "edit",
    "glob",
    "grep",
    "bash",
    "task_output",
    "task_stop",
    "web_fetch",
    "todo_write",
    "task",
    "evidence_search",
    "evidence_read",
    "pdf_render_page",
    "app_present",
    "memory_write",
    "memory_recall",
    "tool_search",
    "tool_invoke",
];

pub fn is_core_tool(name: &str) -> bool {
    CORE_TOOL_NAMES.contains(&name)
}

/// Domain group label for a deferred tool name.
pub fn tool_group(name: &str) -> String {
    if let Some(rest) = name.strip_prefix("mcp__") {
        let server = rest.split("__").next().unwrap_or("ext");
        return format!("mcp:{server}");
    }
    if name.starts_with("paper_") || name.starts_with("zotero_") {
        return "paper".into();
    }
    if name.starts_with("evidence_") || name.starts_with("citation_") {
        return "evidence".into();
    }
    if name.starts_with("research_table_")
        || name.starts_with("table_")
        || name == "analytics_query"
    {
        return "tables".into();
    }
    if name.starts_with("lab_")
        || name.starts_with("machine_")
        || name.starts_with("run_")
        || name.starts_with("experiment_")
    {
        return "lab".into();
    }
    if name.starts_with("app_") {
        return "desktop".into();
    }
    if name.starts_with("vault_") || name.starts_with("file_") || name.starts_with("note_") {
        return "vault".into();
    }
    if name.starts_with("memory_") {
        return "memory".into();
    }
    "other".into()
}

/// Compact one-line-per-domain directory of deferred tools for the frozen system prompt.
pub fn deferred_directory_summary(registry: &ToolRegistry) -> Option<String> {
    if registry.len() <= DEFERRED_TOOL_THRESHOLD {
        return None;
    }
    let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for name in registry.names() {
        if !is_core_tool(&name) {
            groups.entry(tool_group(&name)).or_default().push(name);
        }
    }
    if groups.is_empty() {
        return None;
    }
    let mut lines = vec![
        "Additional specialized tools are available on demand without cluttering context. \
         Call `tool_search` with keywords or `group:<name>` to inspect exact JSON schemas, \
         then execute with `tool_invoke(name, arguments)` (or directly by name):"
            .to_string(),
    ];
    for (group, mut names) in groups {
        names.sort();
        let preview = if names.len() <= 10 {
            names.join(", ")
        } else {
            format!("{}, … (+{} more)", names[..10].join(", "), names.len() - 10)
        };
        lines.push(format!("- `group:{group}` ({}): {preview}", names.len()));
    }
    Some(lines.join("\n"))
}

/// Format compact JSON schemas for a list of preloaded tool names (used by Skills 2.0
/// to expand `preload_tools` in the user turn without mutating the frozen tool prefix).
pub fn format_preloaded_tool_schemas(registry: &ToolRegistry, tool_names: &[String]) -> String {
    let mut blocks = Vec::new();
    for name in tool_names {
        let Some(tool) = registry.get(name) else {
            continue;
        };
        let spec = tool.spec();
        blocks.push(format!(
            "### `{}` (invoke via `tool_invoke`)\n{}\nSchema: `{}`",
            spec.name,
            spec.description,
            serde_json::to_string(&spec.parameters).unwrap_or_else(|_| "{}".into())
        ));
    }
    if blocks.is_empty() {
        String::new()
    } else {
        format!(
            "<preloaded_tools>\n{}\n</preloaded_tools>",
            blocks.join("\n\n")
        )
    }
}

/// Snapshot of registered tools shared with `ToolSearchTool` so it stays live
/// even if tools are registered after `Agent::new`.
pub type SharedToolCatalog = Arc<RwLock<ToolRegistry>>;

pub struct ToolSearchTool {
    catalog: SharedToolCatalog,
}

impl ToolSearchTool {
    pub fn new(catalog: SharedToolCatalog) -> Self {
        Self { catalog }
    }
}

#[async_trait]
impl Tool for ToolSearchTool {
    fn name(&self) -> &str {
        "tool_search"
    }
    fn description(&self) -> String {
        "Search deferred Agentero research tools and external MCP tools by keyword or \
         `group:<name>` (e.g. `group:paper`, `group:tables`, `group:lab`, `group:desktop`, \
         `group:mcp:<server>`, or `*`). Returns exact parameter JSON Schemas so you can \
         call them via `tool_invoke`."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search keywords, tool name, `group:<domain>`, or `*`."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "default": 8
                }
            },
            "required": ["query"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Search
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let q = args.get("query").and_then(Value::as_str).unwrap_or("");
        format!("Search tools `{q}`")
    }
    async fn call(&self, _ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(query) = args.get("query").and_then(Value::as_str).map(str::trim) else {
            return ToolOutput::error("missing required argument `query`");
        };
        if query.is_empty() {
            return ToolOutput::error("`query` cannot be empty");
        }
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(8)
            .clamp(1, 20) as usize;

        let reg = match self.catalog.read() {
            Ok(g) => g.clone(),
            Err(_) => return ToolOutput::error("tool catalog unavailable"),
        };

        let group_filter = query
            .strip_prefix("group:")
            .map(|g| g.trim().to_ascii_lowercase());
        let tokens: Vec<String> = query
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != ':')
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect();

        let mut scored: Vec<(u32, Arc<dyn Tool>)> = Vec::new();
        for name in reg.names() {
            if matches!(name.as_str(), "tool_search" | "tool_invoke") {
                continue;
            }
            let Some(tool) = reg.get(&name) else {
                continue;
            };
            let grp = tool_group(&name);
            let score = if query == "*" {
                1
            } else if let Some(ref wanted_group) = group_filter {
                if grp.eq_ignore_ascii_case(wanted_group)
                    || grp.starts_with(&format!("{wanted_group}:"))
                {
                    100
                } else {
                    0
                }
            } else {
                score_tool(tool.as_ref(), &grp, &tokens)
            };
            if score > 0 {
                scored.push((score, tool));
            }
        }
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name().cmp(b.1.name())));
        if scored.is_empty() {
            return ToolOutput::ok(format!(
                "No tools matched `{query}`. Try `group:paper`, `group:tables`, `group:lab`, `group:desktop`, `group:vault`, or `*`."
            ));
        }

        let mut blocks = Vec::new();
        for (_, tool) in scored.into_iter().take(limit) {
            let spec = tool.spec();
            let effect = match tool.effect() {
                ToolEffect::Read => "read",
                ToolEffect::Write => "write",
                ToolEffect::Exec => "exec",
            };
            blocks.push(format!(
                "### `{}` [group: {}, effect: {}]\n{}\nParameters: `{}`",
                spec.name,
                tool_group(&spec.name),
                effect,
                spec.description,
                serde_json::to_string(&spec.parameters).unwrap_or_else(|_| "{}".into())
            ));
        }
        ToolOutput::ok(format!(
            "Found {} matching tool(s). Call any tool via `tool_invoke(name, arguments)`:\n\n{}",
            blocks.len(),
            blocks.join("\n\n")
        ))
    }
}

fn score_tool(tool: &dyn Tool, group: &str, tokens: &[String]) -> u32 {
    let name_l = tool.name().to_ascii_lowercase();
    let desc_l = tool.description().to_ascii_lowercase();
    let param_keys: String = tool
        .parameters()
        .get("properties")
        .and_then(Value::as_object)
        .map(|m| m.keys().cloned().collect::<Vec<_>>().join(" "))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut score = 0u32;
    for tok in tokens {
        if name_l == *tok {
            score += 50;
        } else if name_l.contains(tok) {
            score += 20;
        }
        if group.contains(tok) {
            score += 12;
        }
        if desc_l.contains(tok) {
            score += 6;
        }
        if param_keys.contains(tok) {
            score += 4;
        }
    }
    score
}

/// Wrapper tool specification exposed in the frozen tool prefix.
/// Actual execution is unwrapped in `Agent::run_tools` so permissions, UI cards,
/// and doom-loop detection operate on the real target tool.
pub struct ToolInvokeTool;

#[async_trait]
impl Tool for ToolInvokeTool {
    fn name(&self) -> &str {
        "tool_invoke"
    }
    fn description(&self) -> String {
        "Invoke any deferred Agentero research tool or MCP tool discovered with `tool_search` \
         (or preloaded by a skill). Pass the exact `name` and JSON `arguments` object."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Exact tool name (e.g. `paper_import`, `research_table_query`, `mcp__zotero__search`)."
                },
                "arguments": {
                    "type": "object",
                    "description": "Arguments object matching the tool's parameter schema.",
                    "default": {}
                }
            },
            "required": ["name"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Other
    }
    fn effect(&self) -> ToolEffect {
        // Real effect is evaluated on the unwrapped target tool in Agent::run_tools.
        ToolEffect::Read
    }
    async fn call(&self, _ctx: &ToolContext, _args: Value) -> ToolOutput {
        ToolOutput::error("tool_invoke must be dispatched by the agent loop")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct DummyTool(&'static str, &'static str);

    #[async_trait]
    impl Tool for DummyTool {
        fn name(&self) -> &str {
            self.0
        }
        fn description(&self) -> String {
            self.1.into()
        }
        fn parameters(&self) -> Value {
            json!({"type": "object", "properties": {"query": {"type": "string"}}})
        }
        fn kind(&self) -> ToolKind {
            ToolKind::Other
        }
        fn effect(&self) -> ToolEffect {
            ToolEffect::Read
        }
        async fn call(&self, _ctx: &ToolContext, _args: Value) -> ToolOutput {
            ToolOutput::ok("ok")
        }
    }

    #[tokio::test]
    async fn searches_deferred_tools_by_keyword_and_group() {
        let mut reg = ToolRegistry::with_builtins();
        for i in 0..15 {
            let name: &'static str = Box::leak(format!("paper_op_{i}").into_boxed_str());
            reg.register(Arc::new(DummyTool(
                name,
                "Manage papers and BibTeX metadata",
            )));
        }
        reg.register(Arc::new(DummyTool(
            "lab_run_start",
            "Launch a remote GPU training experiment",
        )));
        reg.register(Arc::new(DummyTool(
            "mcp__zotero__search",
            "Search Zotero collections",
        )));
        let summary = deferred_directory_summary(&reg).expect("deferred summary");
        assert!(summary.contains("group:paper"));
        assert!(summary.contains("group:lab"));
        assert!(summary.contains("group:mcp:zotero"));

        let search = ToolSearchTool::new(Arc::new(RwLock::new(reg)));
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        let gpu = search.call(&ctx, json!({"query": "GPU training"})).await;
        assert!(!gpu.is_error);
        assert!(gpu.content.contains("lab_run_start"), "{}", gpu.content);

        let mcp = search
            .call(&ctx, json!({"query": "group:mcp:zotero"}))
            .await;
        assert!(
            mcp.content.contains("mcp__zotero__search"),
            "{}",
            mcp.content
        );
    }
}
