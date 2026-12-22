//! Tools the model can call.
//!
//! Built-ins follow the shapes models are trained on (Claude Code / Codex
//! style): `read`, `write`, `edit`, `glob`, `grep`, `bash`, `todo_write`,
//! plus every Agentero research operation from `agentero_core::ops`
//! bridged in-process (no MCP hop, no CLI grant token).

pub mod background;
pub mod deferred;
pub mod desktop;
pub mod diagnostics;
pub mod fs;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod pdf_vision;
pub mod research;
pub mod sandbox;
pub mod shell;
pub mod subagent;
pub mod todo;
pub mod web;

use crate::llm::{ContentPart, ToolSpec};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

pub use todo::{TodoItem, TodoStatus};

/// Largest tool result handed back to the model (head + tail kept).
pub const MAX_TOOL_OUTPUT_CHARS: usize = 30_000;

/// What a tool can do to the world; drives the approval policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolEffect {
    /// Reads local state only.
    Read,
    /// Modifies files or the research catalog.
    Write,
    /// Runs arbitrary programs (shell, remote machines, experiment runs).
    Exec,
}

/// UI hint mirroring ACP tool kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Think,
    Fetch,
    Other,
}

/// A file change produced by a tool, for diff rendering and review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileDiff {
    pub path: PathBuf,
    pub old_text: Option<String>,
    pub new_text: String,
}

#[derive(Debug, Clone, Default)]
pub struct ToolOutput {
    /// Text returned to the model.
    pub content: String,
    pub is_error: bool,
    pub diffs: Vec<FileDiff>,
    /// Replacement plan (from `todo_write`).
    pub plan: Option<Vec<TodoItem>>,
    /// Multimodal image blocks returned to vision-capable models.
    pub images: Vec<ContentPart>,
}

impl ToolOutput {
    pub fn ok(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            ..Default::default()
        }
    }

    pub fn error(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            is_error: true,
            ..Default::default()
        }
    }
}

/// Progress callback used by long-running tools (e.g. `bash`) to stream live output chunks.
pub type ProgressCallback = Arc<dyn Fn(&str) + Send + Sync>;

/// Per-session state shared by all tool invocations.
#[derive(Clone)]
pub struct ToolContext {
    /// Working directory for relative paths and the shell.
    pub cwd: PathBuf,
    /// Writable roots (cwd, Vault, extra directories). Writes outside are refused.
    pub roots: Vec<PathBuf>,
    /// The Agentero Vault, when the session is bound to one.
    pub vault: Option<PathBuf>,
    pub cancel: CancellationToken,
    /// Files read in this session; `write`/`edit` of an existing file requires
    /// a prior read so the model never overwrites content it has not seen.
    pub read_files: Arc<Mutex<HashSet<PathBuf>>>,
    pub todos: Arc<Mutex<Vec<TodoItem>>>,
    /// Extra environment for spawned processes.
    pub env: HashMap<String, String>,
    /// Short-lived desktop turn token (`_meta.agentero.turnToken` / `AGENTERO_CLI_GRANT`).
    pub turn_token: Arc<Mutex<Option<String>>>,
    /// Per-turn active desktop viewport context (`_meta.agentero.activeContext`).
    pub active_viewport: Arc<Mutex<Option<crate::prompt::ActiveViewportContext>>>,
    /// Optional live output progress emitter bound per tool call.
    pub progress: Option<ProgressCallback>,
    /// Optional override for where session JSONL files live (used by `memory_recall`).
    pub session_dir: Option<PathBuf>,
    /// Per-session non-blocking background shell process manager (`bash` `background: true`).
    pub background: Arc<background::BackgroundManager>,
    /// When true, writes outside `roots` are allowed (bypass mode).
    pub unrestricted: bool,
}

impl ToolContext {
    pub fn new(cwd: PathBuf, vault: Option<PathBuf>) -> Self {
        let mut roots = vec![cwd.clone()];
        if let Some(v) = &vault {
            if !roots.contains(v) {
                roots.push(v.clone());
            }
        }
        let env_token = std::env::var("AGENTERO_CLI_GRANT")
            .ok()
            .or_else(|| std::env::var("AGENTERO_TURN").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            cwd,
            roots,
            vault,
            cancel: CancellationToken::new(),
            read_files: Arc::default(),
            todos: Arc::default(),
            env: HashMap::new(),
            turn_token: Arc::new(Mutex::new(env_token)),
            active_viewport: Arc::new(Mutex::new(None)),
            progress: None,
            session_dir: None,
            background: Arc::default(),
            unrestricted: false,
        }
    }

    pub fn with_progress(&self, cb: ProgressCallback) -> Self {
        let mut next = self.clone();
        next.progress = Some(cb);
        next
    }

    pub fn emit_progress(&self, text: &str) {
        if let Some(cb) = &self.progress {
            cb(text);
        }
    }

    pub fn current_turn_token(&self) -> Option<String> {
        self.turn_token.lock().ok().and_then(|g| g.clone())
    }

    pub fn set_turn_token(&self, token: Option<String>) {
        if let Ok(mut g) = self.turn_token.lock() {
            *g = token;
        }
    }

    pub fn current_active_viewport(&self) -> Option<crate::prompt::ActiveViewportContext> {
        self.active_viewport.lock().ok().and_then(|g| g.clone())
    }

    pub fn set_active_viewport(&self, viewport: Option<crate::prompt::ActiveViewportContext>) {
        if let Ok(mut g) = self.active_viewport.lock() {
            *g = viewport;
        }
    }

    /// Absolute, lexically normalized path for a model-supplied path.
    pub fn resolve(&self, raw: &str) -> PathBuf {
        let raw = raw.trim();
        let expanded = if let Some(rest) = raw.strip_prefix("~/") {
            dirs::home_dir().map_or_else(|| PathBuf::from(raw), |h| h.join(rest))
        } else {
            PathBuf::from(raw)
        };
        let joined = if expanded.is_absolute() {
            expanded
        } else {
            self.cwd.join(expanded)
        };
        normalize(&joined)
    }

    /// True when `path` is inside one of the writable roots (symlinks resolved
    /// for the longest existing ancestor).
    pub fn is_writable(&self, path: &Path) -> bool {
        if self.unrestricted {
            return true;
        }
        let real = real_path(path);
        self.roots
            .iter()
            .map(|r| real_path(r))
            .any(|root| real.starts_with(&root))
    }

    pub fn mark_read(&self, path: &Path) {
        if let Ok(mut set) = self.read_files.lock() {
            set.insert(real_path(path));
        }
    }

    pub fn was_read(&self, path: &Path) -> bool {
        self.read_files
            .lock()
            .map(|set| set.contains(&real_path(path)))
            .unwrap_or(false)
    }

    /// Display path relative to cwd (with POSIX `/` separators) when possible.
    pub fn display(&self, path: &Path) -> String {
        if let Ok(rel) = path.strip_prefix(&self.cwd) {
            return rel.to_string_lossy().replace('\\', "/");
        }
        let real_p = real_path(path);
        let real_cwd = real_path(&self.cwd);
        if let Ok(rel) = real_p.strip_prefix(&real_cwd) {
            return rel.to_string_lossy().replace('\\', "/");
        }
        path.display().to_string()
    }

    /// Cap a large tool output at `max_chars` while spilling the full
    /// untruncated output to a scratch file so the model can inspect omitted
    /// sections with `read` (`offset`/`limit`) or `grep`.
    pub fn cap_tool_output(&self, label: &str, text: &str, max_chars: usize) -> String {
        let total_chars = text.chars().count();
        if total_chars <= max_chars {
            return text.to_string();
        }
        let preview = truncate_middle(text, max_chars);
        let spill_dir = match &self.vault {
            Some(v) => v.join(".agentero").join("agent").join("tool-outputs"),
            None => std::env::temp_dir().join("agentero-tool-outputs"),
        };
        let safe_label: String = label
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .take(32)
            .collect();
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..10];
        let spill_path = spill_dir.join(format!("{safe_label}-{short_id}.txt"));
        if std::fs::create_dir_all(&spill_dir).is_ok() && std::fs::write(&spill_path, text).is_ok()
        {
            self.mark_read(&spill_path);
            let total_lines = text.lines().count().max(1);
            let shown = self.display(&spill_path);
            format!(
                "{preview}\n\n[Full output ({total_chars} chars, {total_lines} lines) saved to {shown} — use `read` with `offset`/`limit` or `grep` on that file to inspect omitted sections]"
            )
        } else {
            preview
        }
    }
}

/// Lexical normalization (`a/./b/../c` → `a/c`) without touching the disk.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Canonicalize the longest existing ancestor and re-append the rest, so
/// not-yet-created files still resolve through symlinked parents.
fn real_path(path: &Path) -> PathBuf {
    let mut existing = path.to_path_buf();
    let mut tail = Vec::new();
    while !existing.exists() {
        match (existing.file_name(), existing.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                existing = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let mut real = dunce_canonicalize(&existing);
    for name in tail.into_iter().rev() {
        real.push(name);
    }
    real
}

fn dunce_canonicalize(path: &Path) -> PathBuf {
    agentero_core::fs::canonicalize_best_effort(path)
}

/// Keep the head and tail of long output.
pub fn truncate_middle(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let head = max_chars * 2 / 3;
    let tail = max_chars - head;
    let head_text: String = text.chars().take(head).collect();
    let tail_text: String = text.chars().skip(count - tail).collect();
    format!(
        "{head_text}\n\n… [{} characters omitted] …\n\n{tail_text}",
        count - head - tail
    )
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn name(&self) -> &str;
    fn description(&self) -> String;
    /// JSON Schema of the arguments object.
    fn parameters(&self) -> Value;
    fn kind(&self) -> ToolKind;
    fn effect(&self) -> ToolEffect;
    /// Short human title for the UI ("Read notes/a.md").
    fn title(&self, ctx: &ToolContext, args: &Value) -> String {
        let _ = (ctx, args);
        self.name().to_string()
    }
    /// Files the call touches, for "follow along" in the UI.
    fn locations(&self, ctx: &ToolContext, args: &Value) -> Vec<PathBuf> {
        let _ = (ctx, args);
        Vec::new()
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput;

    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.name().to_string(),
            description: self.description(),
            parameters: self.parameters(),
        }
    }
}

#[derive(Clone, Default)]
pub struct ToolRegistry {
    tools: Vec<Arc<dyn Tool>>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// File, shell and planning tools.
    pub fn with_builtins() -> Self {
        let mut r = Self::new();
        r.register(Arc::new(fs::ReadTool));
        r.register(Arc::new(fs::WriteTool));
        r.register(Arc::new(fs::EditTool));
        r.register(Arc::new(fs::GlobTool));
        r.register(Arc::new(fs::GrepTool));
        r.register(Arc::new(shell::BashTool));
        r.register(Arc::new(background::TaskOutputTool));
        r.register(Arc::new(background::TaskStopTool));
        r.register(Arc::new(todo::TodoWriteTool));
        r.register(Arc::new(web::WebFetchTool));
        r.register(Arc::new(crate::memory::MemoryWriteTool));
        r.register(Arc::new(crate::memory::MemoryRecallTool));
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        r.register(Arc::new(pdf_vision::PdfRenderPageTool));
        r
    }

    /// Add (or replace by name) a tool.
    pub fn register(&mut self, tool: Arc<dyn Tool>) {
        self.tools.retain(|t| t.name() != tool.name());
        self.tools.push(tool);
    }

    pub fn without(&self, excluded_name: &str) -> Self {
        Self {
            tools: self
                .tools
                .iter()
                .filter(|t| t.name() != excluded_name)
                .cloned()
                .collect(),
        }
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        self.tools.iter().find(|t| t.name() == name).cloned()
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    pub fn names(&self) -> Vec<String> {
        self.tools.iter().map(|t| t.name().to_string()).collect()
    }

    /// Specs advertised to the model, limited to tools whose effect is at
    /// most `max_effect` (plan mode only offers read tools).
    pub fn specs(&self, max_effect: ToolEffect) -> Vec<ToolSpec> {
        self.tools
            .iter()
            .filter(|t| t.effect() <= max_effect)
            .map(|t| t.spec())
            .collect()
    }

    /// Prefix-invariant tiered specs: when total tools exceed
    /// [`deferred::DEFERRED_TOOL_THRESHOLD`], advertise only [`deferred::CORE_TOOL_NAMES`]
    /// so `ModelRequest.tools` stays compact and KV-cache-frozen; deferred tools
    /// are discovered via `tool_search` and executed via `tool_invoke`.
    pub fn specs_tiered(&self, max_effect: ToolEffect) -> Vec<ToolSpec> {
        let use_deferred = self.tools.len() > deferred::DEFERRED_TOOL_THRESHOLD;
        self.tools
            .iter()
            .filter(|t| {
                t.effect() <= max_effect && (!use_deferred || deferred::is_core_tool(t.name()))
            })
            .map(|t| t.spec())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_checks_roots() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let inside = ctx.resolve("notes/../a.md");
        assert_eq!(inside, normalize(&dir.path().join("a.md")));
        assert!(ctx.is_writable(&inside));
        assert!(!ctx.is_writable(&ctx.resolve("../outside.md")));
    }

    #[test]
    fn truncates_middle() {
        let text = "x".repeat(100);
        let t = truncate_middle(&text, 30);
        assert!(t.contains("70 characters omitted"));
    }

    #[test]
    fn spills_oversized_tool_output_to_readable_file() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), Some(dir.path().to_path_buf()));
        let full = (1..=200)
            .map(|i| format!("row-{i:03}: accuracy=0.9{i:03}"))
            .collect::<Vec<_>>()
            .join("\n");
        let capped = ctx.cap_tool_output("table_query", &full, 120);
        assert!(capped.contains("Full output ("));
        assert!(capped.contains(".agentero/agent/tool-outputs/table_query-"));
        let spill_dir = dir
            .path()
            .join(".agentero")
            .join("agent")
            .join("tool-outputs");
        let entries: Vec<_> = std::fs::read_dir(spill_dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(std::fs::read_to_string(&entries[0]).unwrap(), full);
        assert!(ctx.was_read(&entries[0]));
    }
}
