//! Four-tier transparent scientific memory for Agentero Harness.
//!
//! All long-term memory lives as plain, human-editable Markdown (never an opaque
//! vector blob) and preserves scientific epistemic provenance:
//!
//! - **Tier 0 (Path-scoped rules)**: `<vault>/.agentero/rules/*.md` and
//!   `<cwd>/.agentero/rules/*.md` with YAML frontmatter `paths: ["*.tex", ...]`.
//!   Injected transiently via `<system-reminder>` on the message tail so the
//!   session KV-cache prefix never mutates.
//! - **Tier 1 (Core memory blocks)**: `<config>/agent/USER_PROFILE.md` and
//!   `<vault>/.agentero/agent/memory/MEMORY.md` (strictly capped in the frozen
//!   system prompt so context never bloats).
//! - **Tier 2 (Epistemic topic memory)**: `<vault>/.agentero/agent/memory/topics/<slug>.md`
//!   written via `memory_write` with explicit epistemic tags (`[Preference]`,
//!   `[Verified]`, `[Hypothesis]`) and provenance (`agentero://cite/…`, file path,
//!   or experiment `run_id`).
//! - **Tier 3 (Cross-session episodic recall)**: `memory_recall` searches both
//!   Markdown memory files and past JSONL session transcripts (supporting English
//!   and CJK queries) while preserving `agentero://cite/…` citations verbatim.

use crate::agent::citations::scan_raw;
use crate::llm::{ContentPart, Message, ModelClient, ModelRequest, StreamEvent};
use crate::session::{Entry, SessionStore};
use crate::tools::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use async_trait::async_trait;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

/// Hard budget for `USER_PROFILE.md` in the frozen system prompt (~500 tokens).
const MAX_USER_PROFILE_CHARS: usize = 2_000;
/// Hard budget for `MEMORY.md` index in the frozen system prompt (~1,200 tokens).
const MAX_MEMORY_INDEX_CHARS: usize = 4_800;
/// Cap on per-rule body injected in `<system-reminder>`.
const MAX_RULE_BODY_CHARS: usize = 4_000;
/// Cap on total path-scoped rules attached in one turn.
const MAX_ACTIVE_RULES: usize = 8;
/// Cap on recent JSONL sessions scanned by `memory_recall`.
const MAX_RECALL_SESSIONS: usize = 80;

/// Project/Vault memory root directory (`<vault_or_cwd>/.agentero/agent/memory`).
pub fn project_memory_dir(cwd: &Path, vault: Option<&Path>) -> PathBuf {
    vault
        .unwrap_or(cwd)
        .join(".agentero")
        .join("agent")
        .join("memory")
}

/// Global user profile path (`<config>/agent/USER_PROFILE.md`).
pub fn user_profile_path() -> PathBuf {
    crate::config::agent_config_dir().join("USER_PROFILE.md")
}

/// Epistemic status tag attached to every memory entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryKind {
    Preference,
    Verified,
    Hypothesis,
}

impl MemoryKind {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "preference" | "pref" | "style" => Some(Self::Preference),
            "verified" | "fact" | "evidence" => Some(Self::Verified),
            "hypothesis" | "idea" | "tentative" | "open" => Some(Self::Hypothesis),
            _ => None,
        }
    }

    pub const fn tag(self) -> &'static str {
        match self {
            Self::Preference => "[Preference]",
            Self::Verified => "[Verified]",
            Self::Hypothesis => "[Hypothesis]",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryScope {
    User,
    Project,
    Topic,
}

impl MemoryScope {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "user" | "global" | "profile" => Some(Self::User),
            "project" | "vault" | "index" => Some(Self::Project),
            "topic" | "note" => Some(Self::Topic),
            _ => None,
        }
    }
}

/// Sanitize a topic name into a safe lowercase filename slug (`[a-z0-9_-]`).
pub fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch.is_whitespace() || ch == '/' || ch == '.')
            && !prev_dash
            && !out.is_empty()
        {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').chars().take(48).collect::<String>();
    if trimmed.is_empty() {
        "general".to_string()
    } else {
        trimmed
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push_str("\n… [truncated; use `read` or `memory_recall` for full details]");
    out
}

// ---------------------------------------------------------------------------
// Tier 1: Core Memory Blocks for the frozen system prompt
// ---------------------------------------------------------------------------

/// Load Tier 1 core memory (`USER_PROFILE.md` + `MEMORY.md` + topic index) for
/// the frozen session system prompt. Returns `None` if no memory exists yet.
pub fn load_core_memory_prompt(cwd: &Path, vault: Option<&Path>) -> Option<String> {
    load_core_memory_prompt_from(&user_profile_path(), &project_memory_dir(cwd, vault))
}

/// Strip `<!-- ... -->` HTML comments from Markdown so empty starter templates
/// created by the settings UI do not pollute system prompts.
fn strip_html_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn has_non_template_memory(raw: &str) -> bool {
    let without_comments = strip_html_comments(raw);
    without_comments.lines().any(|line| {
        let trimmed = line.trim();
        !trimmed.is_empty()
            && !trimmed.eq_ignore_ascii_case("# User Research Profile")
            && !trimmed.eq_ignore_ascii_case("# Workspace Memory")
    })
}

pub(crate) fn load_core_memory_prompt_from(
    profile_path: &Path,
    project_mem_dir: &Path,
) -> Option<String> {
    let mut sections = Vec::new();

    if let Ok(text) = fs::read_to_string(profile_path) {
        let trimmed = text.trim();
        if !trimmed.is_empty() && has_non_template_memory(trimmed) {
            sections.push(format!(
                "## User research profile ({})\n{}",
                profile_path.display(),
                truncate_chars(trimmed, MAX_USER_PROFILE_CHARS)
            ));
        }
    }

    let index_path = project_mem_dir.join("MEMORY.md");
    let mut index_text = String::new();
    if let Ok(text) = fs::read_to_string(&index_path) {
        let trimmed = text.trim();
        if !trimmed.is_empty() && has_non_template_memory(trimmed) {
            index_text = trimmed.to_string();
            sections.push(format!(
                "## Workspace memory ({})\n{}",
                index_path.display(),
                truncate_chars(trimmed, MAX_MEMORY_INDEX_CHARS)
            ));
        }
    }

    let topics_dir = project_mem_dir.join("topics");
    if let Ok(entries) = fs::read_dir(&topics_dir) {
        let mut topics: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                (p.extension().and_then(|s| s.to_str()) == Some("md"))
                    .then(|| p.file_stem().and_then(|s| s.to_str()).map(str::to_string))
                    .flatten()
            })
            .collect();
        topics.sort();
        let unmentioned: Vec<String> = topics
            .into_iter()
            .filter(|slug| !index_text.contains(&format!("topics/{slug}.md")))
            .collect();
        if !unmentioned.is_empty() {
            sections.push(format!(
                "## Additional memory topics (use `memory_recall` to inspect)\n- {}",
                unmentioned.join(", ")
            ));
        }
    }

    if sections.is_empty() {
        None
    } else {
        Some(sections.join("\n\n"))
    }
}

// ---------------------------------------------------------------------------
// Tier 0: Path-scoped rules (.agentero/rules/*.md)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct PathRule {
    name: String,
    patterns: Vec<String>,
    body: String,
}

fn parse_rule_file(path: &Path, text: &str) -> Option<PathRule> {
    let fallback_name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("rule")
        .to_string();
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        let body = trimmed.trim();
        return (!body.is_empty()).then_some(PathRule {
            name: fallback_name,
            patterns: Vec::new(),
            body: truncate_chars(body, MAX_RULE_BODY_CHARS),
        });
    };
    let end = rest.find("\n---")?;
    let header = &rest[..end];
    let body = rest[end + 4..].trim();
    if body.is_empty() {
        return None;
    }
    let mut name = fallback_name;
    let mut patterns = Vec::new();
    let mut in_paths_list = false;
    for line in header.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if in_paths_list {
            if let Some(item) = t.strip_prefix('-') {
                let pat = item.trim().trim_matches('"').trim_matches('\'');
                if !pat.is_empty() {
                    patterns.push(pat.to_string());
                }
                continue;
            }
            in_paths_list = false;
        }
        let Some((k, v)) = t.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        match key {
            "name" => {
                let n = val.trim_matches('"').trim_matches('\'');
                if !n.is_empty() {
                    name = n.to_string();
                }
            }
            "paths" | "globs" => {
                if val.is_empty() {
                    in_paths_list = true;
                } else {
                    let inner = val.trim_start_matches('[').trim_end_matches(']');
                    for part in inner.split(',') {
                        let pat = part.trim().trim_matches('"').trim_matches('\'');
                        if !pat.is_empty() {
                            patterns.push(pat.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Some(PathRule {
        name,
        patterns,
        body: truncate_chars(body, MAX_RULE_BODY_CHARS),
    })
}

fn discover_path_rules(cwd: &Path, vault: Option<&Path>) -> Vec<PathRule> {
    let mut dirs = Vec::new();
    if let Some(v) = vault {
        dirs.push(v.join(".agentero").join("rules"));
    }
    let cwd_rules = cwd.join(".agentero").join("rules");
    if !dirs.contains(&cwd_rules) {
        dirs.push(cwd_rules);
    }
    let mut seen_paths = HashSet::new();
    let mut rules = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        files.sort();
        for file in files {
            let real = agentero_core::fs::canonicalize_best_effort(&file);
            if !seen_paths.insert(real) {
                continue;
            }
            if let Ok(text) = fs::read_to_string(&file) {
                if let Some(rule) = parse_rule_file(&file, &text) {
                    rules.push(rule);
                }
            }
        }
    }
    rules
}

fn pattern_matches_path(pattern: &str, candidate: &Path, cwd: &Path, vault: Option<&Path>) -> bool {
    let Ok(glob_pat) = glob::Pattern::new(pattern) else {
        return false;
    };
    let opts = glob::MatchOptions {
        case_sensitive: true,
        require_literal_separator: false,
        require_literal_leading_dot: false,
    };
    let mut rel_candidates = Vec::new();
    if let Ok(rel) = candidate.strip_prefix(cwd) {
        rel_candidates.push(rel.to_string_lossy().replace('\\', "/"));
    }
    if let Some(v) = vault {
        if let Ok(rel) = candidate.strip_prefix(v) {
            rel_candidates.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    if let Some(name) = candidate.file_name().and_then(|s| s.to_str()) {
        rel_candidates.push(name.to_string());
    }
    rel_candidates.push(candidate.to_string_lossy().replace('\\', "/"));

    rel_candidates
        .iter()
        .any(|c| glob_pat.matches_with(c, opts))
}

/// Extract file paths explicitly mentioned in a user prompt (e.g. `sections/intro.tex`)
/// so path-scoped rules activate on the very first step before any `read` call.
pub fn extract_mentioned_paths(text: &str, cwd: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for raw in text.split_whitespace() {
        let token = raw
            .trim_matches(|c: char| {
                matches!(
                    c,
                    '`' | '"'
                        | '\''
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | ','
                        | ';'
                        | ':'
                        | '，'
                        | '。'
                        | '!'
                        | '?'
                )
            })
            .trim_end_matches(['.', '`', '"', '\'', ')', ']']);
        if token.is_empty()
            || token.contains("://")
            || token.starts_with("http")
            || !token.contains('.')
        {
            continue;
        }
        let ext = token.rsplit('.').next().unwrap_or("");
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "tex"
                | "bib"
                | "md"
                | "py"
                | "rs"
                | "ts"
                | "tsx"
                | "js"
                | "json"
                | "yaml"
                | "yml"
                | "toml"
                | "csv"
                | "ipynb"
                | "sh"
                | "pdf"
        ) {
            let p = PathBuf::from(token);
            out.push(if p.is_absolute() { p } else { cwd.join(p) });
        }
    }
    out
}

/// Return `(rule_name, body)` pairs for every `.agentero/rules/*.md` whose
/// `paths:` globs match any file in `accessed_paths` (or rules with empty `paths`).
pub fn load_matching_path_rules(
    cwd: &Path,
    vault: Option<&Path>,
    accessed_paths: &[PathBuf],
) -> Vec<(String, String)> {
    let rules = discover_path_rules(cwd, vault);
    if rules.is_empty() {
        return Vec::new();
    }
    let mut matched = Vec::new();
    for rule in rules {
        let applies = if rule.patterns.is_empty() {
            true
        } else {
            accessed_paths.iter().any(|p| {
                rule.patterns
                    .iter()
                    .any(|pat| pattern_matches_path(pat, p, cwd, vault))
            })
        };
        if applies {
            matched.push((rule.name, rule.body));
            if matched.len() >= MAX_ACTIVE_RULES {
                break;
            }
        }
    }
    matched
}

// ---------------------------------------------------------------------------
// Tier 2: Writing transparent Markdown memory with epistemic tags
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteAction {
    Append,
    Replace,
    Delete,
}

#[derive(Debug, Clone, Copy)]
pub struct MemoryWriteRequest<'a> {
    pub scope: MemoryScope,
    pub topic: Option<&'a str>,
    pub kind: MemoryKind,
    pub entry: &'a str,
    pub source: Option<&'a str>,
    pub action: WriteAction,
}

/// Write or append a single epistemic memory entry to the appropriate Markdown file.
/// Returns `(written_path, formatted_line, was_duplicate)`.
pub fn write_memory_entry(
    profile_path: &Path,
    project_mem_dir: &Path,
    req: MemoryWriteRequest<'_>,
) -> std::io::Result<(PathBuf, String, bool)> {
    let MemoryWriteRequest {
        scope,
        topic,
        kind,
        entry,
        source,
        action,
    } = req;
    let clean_entry = entry.trim().replace('\n', " ");
    let date = chrono::Local::now().format("%Y-%m-%d");
    let source_suffix = source
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!(" (source: {s})"))
        .unwrap_or_default();
    let bullet = format!("- {} ({date}) {clean_entry}{source_suffix}", kind.tag());

    let (target_path, header, slug_for_index) = match scope {
        MemoryScope::User => (
            profile_path.to_path_buf(),
            "# User Research Profile\n\n".to_string(),
            None,
        ),
        MemoryScope::Project => (
            project_mem_dir.join("MEMORY.md"),
            "# Workspace Memory\n\n".to_string(),
            None,
        ),
        MemoryScope::Topic => {
            let slug = sanitize_slug(topic.unwrap_or("general"));
            (
                project_mem_dir.join("topics").join(format!("{slug}.md")),
                format!("# Topic: {slug}\n\n"),
                Some(slug),
            )
        }
    };

    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let existing = fs::read_to_string(&target_path).unwrap_or_default();
    if action == WriteAction::Delete {
        let needle = clean_entry.to_ascii_lowercase();
        let mut kept = Vec::new();
        let mut removed = Vec::new();
        for line in existing.lines() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("- ")
                && !trimmed.contains("](topics/")
                && line.to_ascii_lowercase().contains(&needle)
            {
                removed.push(line.to_string());
            } else {
                kept.push(line);
            }
        }
        if removed.is_empty() {
            return Ok((target_path, String::new(), true));
        }
        let next = if kept.is_empty() {
            String::new()
        } else {
            format!("{}\n", kept.join("\n"))
        };
        agentero_core::fs::atomic_write(&target_path, next.as_bytes())?;
        return Ok((target_path, removed.join("\n"), false));
    }
    if action == WriteAction::Append {
        let needle = clean_entry.to_ascii_lowercase();
        if existing
            .lines()
            .any(|l| l.to_ascii_lowercase().contains(&needle))
        {
            return Ok((target_path, bullet, true));
        }
    }

    let next_content = match action {
        WriteAction::Replace => format!("{header}{bullet}\n"),
        WriteAction::Append => {
            if existing.trim().is_empty() {
                format!("{header}{bullet}\n")
            } else if existing.ends_with('\n') {
                format!("{existing}{bullet}\n")
            } else {
                format!("{existing}\n{bullet}\n")
            }
        }
        WriteAction::Delete => unreachable!("handled above"),
    };
    agentero_core::fs::atomic_write(&target_path, next_content.as_bytes())?;

    if let Some(slug) = slug_for_index {
        ensure_topic_indexed(project_mem_dir, &slug)?;
    }

    Ok((target_path, bullet, false))
}

/// Format a human-readable overview of all saved Markdown memory files (zero-LLM `/memory`).
pub fn format_memory_overview(profile_path: &Path, project_mem_dir: &Path) -> String {
    let mut sections = Vec::new();

    if let Ok(text) = fs::read_to_string(profile_path) {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            sections.push(format!(
                "### Global User Profile (`{}`)\n{}",
                profile_path.display(),
                truncate_chars(trimmed, 1_600)
            ));
        }
    }

    let index_path = project_mem_dir.join("MEMORY.md");
    if let Ok(text) = fs::read_to_string(&index_path) {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            sections.push(format!(
                "### Workspace Memory (`{}`)\n{}",
                index_path.display(),
                truncate_chars(trimmed, 2_400)
            ));
        }
    }

    let topics_dir = project_mem_dir.join("topics");
    if let Ok(entries) = fs::read_dir(&topics_dir) {
        let mut topic_lines = Vec::new();
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("md"))
            .collect();
        files.sort();
        for f in files {
            let slug = f.file_stem().and_then(|s| s.to_str()).unwrap_or("topic");
            let count = fs::read_to_string(&f)
                .map(|t| {
                    t.lines()
                        .filter(|l| l.trim_start().starts_with("- "))
                        .count()
                })
                .unwrap_or(0);
            topic_lines.push(format!("- `{slug}` ({count} entries) — `{}`", f.display()));
        }
        if !topic_lines.is_empty() {
            sections.push(format!(
                "### Topic Memory Files\n{}",
                topic_lines.join("\n")
            ));
        }
    }

    if sections.is_empty() {
        return "No saved memory entries yet. Use `/remember <note>` to save preferences, verified findings, or hypotheses.".into();
    }
    format!(
        "**Agentero Scientific Memory**\n\n{}\n\n*Tip: Use `/remember <note>` to add, or `/memory forget <keyword>` to remove outdated entries.*",
        sections.join("\n\n")
    )
}

/// Remove matching memory bullet lines across workspace `MEMORY.md`, `topics/*.md`,
/// and `USER_PROFILE.md` (zero-LLM `/memory forget <keyword>`). Preserves headings
/// and `## Topics` index links.
pub fn forget_memory_entries(
    profile_path: &Path,
    project_mem_dir: &Path,
    query: &str,
) -> (usize, Vec<String>) {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return (0, Vec::new());
    }
    let mut files = vec![
        project_mem_dir.join("MEMORY.md"),
        profile_path.to_path_buf(),
    ];
    let topics_dir = project_mem_dir.join("topics");
    if let Ok(entries) = fs::read_dir(&topics_dir) {
        let mut topic_files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("md"))
            .collect();
        topic_files.sort();
        files.extend(topic_files);
    }

    let mut total_removed = 0usize;
    let mut samples = Vec::new();
    for path in files {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let mut kept = Vec::new();
        let mut removed_here = Vec::new();
        for line in text.lines() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("- ")
                && !trimmed.contains("](topics/")
                && line.to_ascii_lowercase().contains(&needle)
            {
                removed_here.push(line.to_string());
            } else {
                kept.push(line);
            }
        }
        if !removed_here.is_empty() {
            let next = if kept.is_empty() {
                String::new()
            } else {
                format!("{}\n", kept.join("\n"))
            };
            if agentero_core::fs::atomic_write(&path, next.as_bytes()).is_ok() {
                total_removed += removed_here.len();
                for r in removed_here {
                    if samples.len() < 12 {
                        samples.push(r);
                    }
                }
            }
        }
    }
    (total_removed, samples)
}

fn ensure_topic_indexed(project_mem_dir: &Path, slug: &str) -> std::io::Result<()> {
    let index_path = project_mem_dir.join("MEMORY.md");
    let link = format!("topics/{slug}.md");
    let existing = fs::read_to_string(&index_path).unwrap_or_default();
    if existing.contains(&link) {
        return Ok(());
    }
    if let Some(parent) = index_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let pointer = format!("- [{slug}]({link})\n");
    let updated = if existing.trim().is_empty() {
        format!("# Workspace Memory\n\n## Topics\n{pointer}")
    } else if existing.contains("## Topics") {
        if existing.ends_with('\n') {
            format!("{existing}{pointer}")
        } else {
            format!("{existing}\n{pointer}")
        }
    } else if existing.ends_with('\n') {
        format!("{existing}\n## Topics\n{pointer}")
    } else {
        format!("{existing}\n\n## Topics\n{pointer}")
    };
    agentero_core::fs::atomic_write(&index_path, updated.as_bytes())
}

pub struct MemoryWriteTool;

#[async_trait]
impl Tool for MemoryWriteTool {
    fn name(&self) -> &str {
        "memory_write"
    }

    fn description(&self) -> String {
        "Persist a durable, human-readable scientific memory entry to Markdown (`USER_PROFILE.md`, \
         workspace `MEMORY.md`, or `memory/topics/<topic>.md`). Always tag each entry with its \
         epistemic status (`preference`, `verified`, or `hypothesis`) and include `source` \
         (`agentero://cite/…`, file path, or experiment run_id) for verified facts."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "scope": {
                    "type": "string",
                    "enum": ["user", "project", "topic"],
                    "description": "`user` = global researcher profile; `project` = Vault/workspace MEMORY.md index; `topic` = detailed topic note in memory/topics/<topic>.md."
                },
                "topic": {
                    "type": "string",
                    "description": "Topic slug when scope is `topic` (e.g. `baselines`, `latex-conventions`, `hyperparams`)."
                },
                "kind": {
                    "type": "string",
                    "enum": ["preference", "verified", "hypothesis"],
                    "description": "Epistemic tag: `preference` (style/workflow), `verified` (grounded fact with source), or `hypothesis` (tentative finding/open question)."
                },
                "entry": {
                    "type": "string",
                    "description": "Concise single-fact or preference statement to remember."
                },
                "source": {
                    "type": "string",
                    "description": "Optional provenance URI or reference (e.g. `agentero://cite/v1/...`, file path, or run_id)."
                },
                "action": {
                    "type": "string",
                    "enum": ["append", "replace", "delete"],
                    "default": "append",
                    "description": "`append` (default, deduplicated), `replace` (overwrite file), or `delete` (remove bullet lines matching `entry`)."
                }
            },
            "required": ["scope", "kind", "entry"],
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Edit
    }

    fn effect(&self) -> ToolEffect {
        ToolEffect::Write
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let scope = args
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("project");
        let topic = args.get("topic").and_then(Value::as_str).unwrap_or("");
        if scope == "topic" && !topic.is_empty() {
            format!("Remember [{topic}]")
        } else {
            format!("Remember ({scope})")
        }
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(scope) = args
            .get("scope")
            .and_then(Value::as_str)
            .and_then(MemoryScope::parse)
        else {
            return ToolOutput::error("missing or invalid `scope` (`user` | `project` | `topic`)");
        };
        let Some(kind) = args
            .get("kind")
            .and_then(Value::as_str)
            .and_then(MemoryKind::parse)
        else {
            return ToolOutput::error(
                "missing or invalid `kind` (`preference` | `verified` | `hypothesis`)",
            );
        };
        let Some(entry) = args
            .get("entry")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return ToolOutput::error("missing non-empty `entry`");
        };
        let topic = args.get("topic").and_then(Value::as_str);
        if scope == MemoryScope::Topic && topic.map(str::trim).unwrap_or("").is_empty() {
            return ToolOutput::error("`topic` is required when `scope` is `topic`");
        }
        let source = args.get("source").and_then(Value::as_str);
        let action = match args.get("action").and_then(Value::as_str) {
            Some("replace") => WriteAction::Replace,
            Some("delete") => WriteAction::Delete,
            _ => WriteAction::Append,
        };
        let mem_dir = project_memory_dir(&ctx.cwd, ctx.vault.as_deref());
        match write_memory_entry(
            &user_profile_path(),
            &mem_dir,
            MemoryWriteRequest {
                scope,
                topic,
                kind,
                entry,
                source,
                action,
            },
        ) {
            Ok((path, line, dup)) => {
                let shown = ctx.display(&path);
                if action == WriteAction::Delete {
                    if dup {
                        ToolOutput::ok(format!("No matching memory entries found in {shown}."))
                    } else {
                        ToolOutput::ok(format!("Removed memory entry(s) from {shown}:\n{line}"))
                    }
                } else if dup {
                    ToolOutput::ok(format!("Memory already recorded in {shown}:\n{line}"))
                } else {
                    ToolOutput::ok(format!("Saved memory to {shown}:\n{line}"))
                }
            }
            Err(e) => ToolOutput::error(format!("failed to write memory: {e}")),
        }
    }
}

// ---------------------------------------------------------------------------
// Tier 3: Cross-Session Episodic Recall (memory_recall)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RecallHit {
    pub score: u32,
    pub source_label: String,
    pub snippet: String,
    pub citations: Vec<String>,
}

/// Tokenize both ASCII words and CJK characters/bigrams for bilingual search.
fn search_tokens(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_chars: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            out.push(buf.to_ascii_lowercase());
        }
        buf.clear();
    };
    let flush_cjk = |chars: &mut Vec<char>, out: &mut Vec<String>| {
        if chars.len() == 1 {
            out.push(chars[0].to_string());
        } else if chars.len() >= 2 {
            for win in chars.windows(2) {
                let mut s = String::new();
                s.push(win[0]);
                s.push(win[1]);
                out.push(s);
            }
        }
        chars.clear();
    };

    for ch in query.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            flush_cjk(&mut cjk_chars, &mut tokens);
            ascii_buf.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_chars.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_chars, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_chars, &mut tokens);

    // Deduplicate while preserving order.
    let mut seen = HashSet::new();
    tokens.retain(|t| seen.insert(t.clone()));
    tokens
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

fn score_text(text: &str, raw_query_lower: &str, tokens: &[String]) -> u32 {
    if text.trim().is_empty() {
        return 0;
    }
    let hay = text.to_ascii_lowercase();
    let mut score = 0u32;
    if raw_query_lower.len() >= 3 && hay.contains(raw_query_lower) {
        score += 30;
    }
    let mut matched_tokens = 0u32;
    for tok in tokens {
        if hay.contains(tok.as_str()) {
            matched_tokens += 1;
            score += 10;
        }
    }
    if matched_tokens > 1 {
        score += matched_tokens * 4;
    }
    score
}

fn collect_memory_file_hits(
    label: &str,
    path: &Path,
    raw_lower: &str,
    tokens: &[String],
    out: &mut Vec<RecallHit>,
) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let s = score_text(trimmed, raw_lower, tokens);
        if s > 0 {
            let cites = scan_raw(trimmed);
            out.push(RecallHit {
                // Slight priority boost for curated memory files over raw transcripts.
                score: s + 8,
                source_label: format!("{label}:L{}", idx + 1),
                snippet: truncate_chars(trimmed, 420),
                citations: cites,
            });
        }
    }
}

fn collect_session_hits(
    session_dir: &Path,
    raw_lower: &str,
    tokens: &[String],
    out: &mut Vec<RecallHit>,
) {
    let Ok(entries) = fs::read_dir(session_dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                return None;
            }
            let mtime = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((mtime, p))
        })
        .collect();
    files.sort_by_key(|(m, _)| std::cmp::Reverse(*m));

    for (_, path) in files.into_iter().take(MAX_RECALL_SESSIONS) {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let session_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("session")
            .to_string();
        let mut title: Option<String> = None;
        let mut best_for_session: Vec<RecallHit> = Vec::new();
        for line in BufReader::new(file)
            .lines()
            .map_while(std::result::Result::ok)
        {
            if line.contains("\"type\":\"title\"") {
                if let Ok(Entry::Title { title: t, .. }) = serde_json::from_str::<Entry>(&line) {
                    title = Some(t);
                }
                continue;
            }
            let Ok(entry) = serde_json::from_str::<Entry>(&line) else {
                continue;
            };
            let (role, at, text) = match entry {
                Entry::Message {
                    at,
                    message: Message::User { content },
                    ..
                } => {
                    let joined: String = content
                        .into_iter()
                        .filter_map(|p| match p {
                            ContentPart::Text { text } => Some(text),
                            ContentPart::Image { .. } => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    ("user", at, joined)
                }
                Entry::Message {
                    at,
                    message: Message::Assistant { text, .. },
                    ..
                } => ("assistant", at, text),
                Entry::Compaction { at, summary, .. } => ("summary", at, summary),
                _ => continue,
            };
            let s = score_text(&text, raw_lower, tokens);
            if s == 0 {
                continue;
            }
            let date = at.get(..10).unwrap_or(&at);
            let cites = scan_raw(&text);
            let label = match &title {
                Some(t) => format!("session `{session_id}` ({date}, \"{t}\", {role})"),
                None => format!("session `{session_id}` ({date}, {role})"),
            };
            best_for_session.push(RecallHit {
                score: s,
                source_label: label,
                snippet: excerpt_around_match(&text, tokens, 480),
                citations: cites,
            });
        }
        best_for_session.sort_by_key(|a| std::cmp::Reverse(a.score));
        out.extend(best_for_session.into_iter().take(2));
    }
}

fn excerpt_around_match(text: &str, tokens: &[String], max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    let byte_pos = tokens
        .iter()
        .filter_map(|t| lower.find(t.as_str()))
        .min()
        .unwrap_or(0);
    let char_pos = trimmed[..byte_pos.min(trimmed.len())].chars().count();
    let start_char = char_pos.saturating_sub(max_chars / 3);
    let snippet: String = trimmed.chars().skip(start_char).take(max_chars).collect();
    if start_char > 0 {
        format!("…{snippet}…")
    } else {
        format!("{snippet}…")
    }
}

/// Pure search helper callable by `MemoryRecallTool` and tests.
pub fn recall_memory(
    query: &str,
    scope: &str,
    limit: usize,
    profile_path: &Path,
    project_mem_dir: &Path,
    session_dir: &Path,
) -> Vec<RecallHit> {
    let tokens = search_tokens(query);
    if tokens.is_empty() {
        return Vec::new();
    }
    let raw_lower = query.trim().to_ascii_lowercase();
    let mut hits = Vec::new();

    if scope != "sessions" {
        collect_memory_file_hits(
            "USER_PROFILE.md",
            profile_path,
            &raw_lower,
            &tokens,
            &mut hits,
        );
        collect_memory_file_hits(
            "MEMORY.md",
            &project_mem_dir.join("MEMORY.md"),
            &raw_lower,
            &tokens,
            &mut hits,
        );
        let topics_dir = project_mem_dir.join("topics");
        if let Ok(entries) = fs::read_dir(&topics_dir) {
            let mut files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("md"))
                .collect();
            files.sort();
            for f in files {
                let name = f.file_name().and_then(|s| s.to_str()).unwrap_or("topic.md");
                collect_memory_file_hits(
                    &format!("topics/{name}"),
                    &f,
                    &raw_lower,
                    &tokens,
                    &mut hits,
                );
            }
        }
    }

    if scope != "memory" {
        collect_session_hits(session_dir, &raw_lower, &tokens, &mut hits);
    }

    hits.sort_by_key(|a| std::cmp::Reverse(a.score));
    hits.truncate(limit);
    hits
}

pub struct MemoryRecallTool;

#[async_trait]
impl Tool for MemoryRecallTool {
    fn name(&self) -> &str {
        "memory_recall"
    }

    fn description(&self) -> String {
        "Search long-term research memory (`USER_PROFILE.md`, `MEMORY.md`, `memory/topics/*.md`) \
         and past conversation transcripts in this Vault/workspace. Use when recalling prior \
         decisions, literature findings, baseline numbers, experiment runs or user preferences."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Keywords, paper title, concept, or question to recall."
                },
                "scope": {
                    "type": "string",
                    "enum": ["all", "memory", "sessions"],
                    "default": "all"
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
        format!("Recall `{}`", q.chars().take(48).collect::<String>())
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(query) = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return ToolOutput::error("missing non-empty `query`");
        };
        let scope = args.get("scope").and_then(Value::as_str).unwrap_or("all");
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(8)
            .clamp(1, 20) as usize;
        let mem_dir = project_memory_dir(&ctx.cwd, ctx.vault.as_deref());
        let session_dir = ctx.session_dir.clone().unwrap_or_else(|| {
            SessionStore::default_for(ctx.vault.as_deref())
                .dir()
                .to_path_buf()
        });
        let hits = recall_memory(
            query,
            scope,
            limit,
            &user_profile_path(),
            &mem_dir,
            &session_dir,
        );
        if hits.is_empty() {
            return ToolOutput::ok(format!(
                "No memory or past session entries matched `{query}`."
            ));
        }
        let mut blocks = Vec::with_capacity(hits.len());
        for (idx, h) in hits.iter().enumerate() {
            let cite_line = if h.citations.is_empty() {
                String::new()
            } else {
                format!("\n  Citations: {}", h.citations.join(", "))
            };
            blocks.push(format!(
                "{}. **{}**\n   {}{}",
                idx + 1,
                h.source_label,
                h.snippet.replace('\n', "\n   "),
                cite_line
            ));
        }
        let text = format!(
            "Found {} recall match(es) for `{query}`:\n\n{}",
            blocks.len(),
            blocks.join("\n\n")
        );
        ToolOutput::ok(ctx.cap_tool_output("memory_recall", &text, MAX_TOOL_OUTPUT_CHARS))
    }
}

// ---------------------------------------------------------------------------
// Background Memory Consolidation (epistemic-safe extraction)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ExtractedMemory {
    scope: String,
    #[serde(default)]
    topic: Option<String>,
    kind: String,
    entry: String,
    #[serde(default)]
    source: Option<String>,
}

const CONSOLIDATION_SYSTEM_PROMPT: &str = r#"You extract ONLY durable, high-value scientific research memories from a single conversation turn.
Output ONLY a valid JSON array (no markdown fences, no commentary). Output `[]` if nothing durable should be saved.
Rules:
- Save at most 3 items.
- Only save lasting preferences (`kind: "preference"`), verified research facts/numbers/decisions backed by observed evidence (`kind: "verified"`), or explicit open hypotheses (`kind: "hypothesis"`).
- NEVER repeat or paraphrase anything already covered in the provided `Existing memory`.
- NEVER save transient chatter, generic facts, or one-off greetings.
- NEVER invent an `agentero://cite/…` URI; only copy one verbatim from the provided `observed_citations`.
Schema per element:
{"scope":"user"|"project"|"topic","topic":"optional-slug","kind":"preference"|"verified"|"hypothesis","entry":"concise statement","source":"optional agentero://cite/... or file path"}"#;

/// Extract durable memories from a completed turn using `model` (typically the
/// `fast_model`) and write verified entries to Markdown memory files.
/// Returns the number of newly persisted memory entries.
pub async fn consolidate_turn_memory(
    model: &dyn ModelClient,
    profile_path: &Path,
    project_mem_dir: &Path,
    user_prompt: &str,
    assistant_reply: &str,
    observed_citations: &BTreeSet<String>,
    cancel: &CancellationToken,
) -> usize {
    let u: String = user_prompt.trim().chars().take(1_200).collect();
    let a: String = assistant_reply.trim().chars().take(2_400).collect();
    if u.len() + a.len() < 120 {
        return 0;
    }
    let existing_mem = load_core_memory_prompt_from(profile_path, project_mem_dir)
        .map(|s| truncate_chars(&s, 1_800))
        .unwrap_or_else(|| "(none)".to_string());
    let cites_str = if observed_citations.is_empty() {
        "(none)".to_string()
    } else {
        observed_citations
            .iter()
            .take(24)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    };
    let req = ModelRequest {
        system: CONSOLIDATION_SYSTEM_PROMPT.to_string(),
        messages: vec![Message::user_text(format!(
            "Existing memory:\n{existing_mem}\n\nUser:\n{u}\n\nAssistant:\n{a}\n\nObserved verified citations:\n{cites_str}"
        ))],
        tools: Vec::new(),
        max_output_tokens: Some(512),
        temperature: Some(0.1),
        reasoning: None,
    };

    let fut = async {
        let mut stream = model.stream(req).await.ok()?;
        let mut text = String::new();
        while let Some(item) = stream.next().await {
            match item {
                Ok(StreamEvent::TextDelta(d)) => text.push_str(&d),
                Ok(StreamEvent::Done(_)) => break,
                Ok(_) => {}
                Err(_) => return None,
            }
        }
        Some(text)
    };

    let raw = tokio::select! {
        res = tokio::time::timeout(std::time::Duration::from_secs(12), fut) => res.ok().flatten(),
        () = cancel.cancelled() => None,
    };
    let Some(raw) = raw else {
        return 0;
    };
    let items = parse_extracted_memories(&raw);
    let mut written = 0usize;
    for item in items.into_iter().take(3) {
        let Some(scope) = MemoryScope::parse(&item.scope) else {
            continue;
        };
        let Some(mut kind) = MemoryKind::parse(&item.kind) else {
            continue;
        };
        let entry = item.entry.trim();
        if entry.len() < 8 {
            continue;
        }
        // Epistemic guardrail: never allow fabricated `agentero://cite/…` in background memory.
        let mut source = item
            .source
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let cited_in_entry = scan_raw(entry);
        let cited_in_source = source.as_deref().map(scan_raw).unwrap_or_default();
        let any_unobserved_cite = cited_in_entry
            .iter()
            .chain(cited_in_source.iter())
            .any(|uri| !observed_citations.contains(uri));
        if any_unobserved_cite {
            if kind == MemoryKind::Verified {
                kind = MemoryKind::Hypothesis;
            }
            if cited_in_source
                .iter()
                .any(|uri| !observed_citations.contains(uri))
            {
                source = None;
            }
            if cited_in_entry
                .iter()
                .any(|uri| !observed_citations.contains(uri))
            {
                continue;
            }
        }
        if let Ok((_, _, dup)) = write_memory_entry(
            profile_path,
            project_mem_dir,
            MemoryWriteRequest {
                scope,
                topic: item.topic.as_deref(),
                kind,
                entry,
                source: source.as_deref(),
                action: WriteAction::Append,
            },
        ) {
            if !dup {
                written += 1;
            }
        }
    }
    written
}

fn parse_extracted_memories(raw: &str) -> Vec<ExtractedMemory> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim().trim_end_matches("```").trim())
        .unwrap_or(trimmed);
    if let Ok(items) = serde_json::from_str::<Vec<ExtractedMemory>>(stripped) {
        return items;
    }
    if let (Some(start), Some(end)) = (stripped.find('['), stripped.rfind(']')) {
        if start < end {
            if let Ok(items) = serde_json::from_str::<Vec<ExtractedMemory>>(&stripped[start..=end])
            {
                return items;
            }
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::ScriptedModel;

    #[test]
    fn path_scoped_rules_match_accessed_and_mentioned_files() {
        let dir = tempfile::tempdir().unwrap();
        let rules_dir = dir.path().join(".agentero/rules");
        fs::create_dir_all(&rules_dir).unwrap();
        fs::write(
            rules_dir.join("latex.md"),
            "---\nname: LaTeX Conventions\npaths: [\"*.tex\", \"sections/**\"]\n---\nUse `\\cref` instead of `Figure~\\ref`.\n",
        )
        .unwrap();
        fs::write(
            rules_dir.join("python.md"),
            "---\npaths:\n  - \"*.py\"\n---\nUse PyTorch deterministic seeds.\n",
        )
        .unwrap();

        let mentioned = extract_mentioned_paths("Please polish `sections/method.tex`.", dir.path());
        assert_eq!(mentioned.len(), 1);
        let matched = load_matching_path_rules(dir.path(), Some(dir.path()), &mentioned);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].0, "LaTeX Conventions");
        assert!(matched[0].1.contains("\\cref"));

        let py_matched =
            load_matching_path_rules(dir.path(), Some(dir.path()), &[dir.path().join("train.py")]);
        assert_eq!(py_matched.len(), 1);
        assert!(py_matched[0].1.contains("deterministic seeds"));
    }

    #[test]
    fn memory_write_tags_epistemic_status_indexes_topics_and_deduplicates() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("USER_PROFILE.md");
        let mem_dir = dir.path().join("memory");

        let (p1, line1, dup1) = write_memory_entry(
            &profile,
            &mem_dir,
            MemoryWriteRequest {
                scope: MemoryScope::Topic,
                topic: Some("Vision Baselines"),
                kind: MemoryKind::Verified,
                entry: "MAE masks 75% of patches during pretraining",
                source: Some("agentero://cite/v1/mae_p4"),
                action: WriteAction::Append,
            },
        )
        .unwrap();
        assert!(!dup1);
        assert!(p1.ends_with("topics/vision-baselines.md"));
        assert!(line1.contains("[Verified]"));
        assert!(line1.contains("agentero://cite/v1/mae_p4"));

        // Duplicate entry is skipped cleanly.
        let (_, _, dup2) = write_memory_entry(
            &profile,
            &mem_dir,
            MemoryWriteRequest {
                scope: MemoryScope::Topic,
                topic: Some("Vision Baselines"),
                kind: MemoryKind::Verified,
                entry: "MAE masks 75% of patches during pretraining",
                source: Some("agentero://cite/v1/mae_p4"),
                action: WriteAction::Append,
            },
        )
        .unwrap();
        assert!(dup2);

        // MEMORY.md automatically received a topic link.
        let index = fs::read_to_string(mem_dir.join("MEMORY.md")).unwrap();
        assert!(index.contains("topics/vision-baselines.md"));

        // Core memory prompt includes MEMORY.md without duplicating already-indexed topics.
        let core = load_core_memory_prompt_from(&profile, &mem_dir).unwrap();
        assert!(core.contains("topics/vision-baselines.md"));
    }

    #[test]
    fn recall_searches_markdown_and_past_jsonl_sessions_including_cjk() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("USER_PROFILE.md");
        let mem_dir = dir.path().join("memory");
        let sessions_dir = dir.path().join("sessions");

        write_memory_entry(
            &profile,
            &mem_dir,
            MemoryWriteRequest {
                scope: MemoryScope::Project,
                topic: None,
                kind: MemoryKind::Preference,
                entry: "论文投稿目标为 NeurIPS 2026，优先使用中文审稿总结",
                source: None,
                action: WriteAction::Append,
            },
        )
        .unwrap();

        let store = SessionStore::new(&sessions_dir);
        let mut s = store.create(dir.path(), Some(dir.path())).unwrap();
        s.set_title("MAE Ablation Study").unwrap();
        s.push_message(Message::user_text("What learning rate did MAE use?"))
            .unwrap();
        s.push_message(Message::assistant_text(
            "MAE used base lr 1.5e-4 with cosine decay [p. 9](agentero://cite/v1/mae_p9).",
        ))
        .unwrap();

        let en_hits = recall_memory(
            "cosine decay lr",
            "all",
            5,
            &profile,
            &mem_dir,
            &sessions_dir,
        );
        assert!(!en_hits.is_empty());
        assert!(en_hits[0].snippet.contains("1.5e-4"));
        assert!(en_hits[0]
            .citations
            .iter()
            .any(|c| c == "agentero://cite/v1/mae_p9"));

        let zh_hits = recall_memory(
            "中文审稿总结",
            "memory",
            5,
            &profile,
            &mem_dir,
            &sessions_dir,
        );
        assert_eq!(zh_hits.len(), 1);
        assert!(zh_hits[0].snippet.contains("NeurIPS 2026"));
    }

    #[tokio::test]
    async fn background_consolidation_enforces_observed_citation_guardrail() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("USER_PROFILE.md");
        let mem_dir = dir.path().join("memory");
        let model = ScriptedModel::new(vec![ScriptedModel::text(
            r#"[
              {"scope":"project","kind":"verified","entry":"ViT-Large reaches 85.9% top-1","source":"agentero://cite/v1/mae_t1"},
              {"scope":"project","kind":"verified","entry":"Hallucinated paper claim","source":"agentero://cite/v1/fake_999"}
            ]"#,
        )]);
        let mut observed = BTreeSet::new();
        observed.insert("agentero://cite/v1/mae_t1".to_string());

        let count = consolidate_turn_memory(
            &model,
            &profile,
            &mem_dir,
            "Summarize the ViT-Large result from the MAE paper table and record key takeaways.",
            "In Table 1, ViT-Large reaches 85.9% top-1 ImageNet accuracy [p. 6](agentero://cite/v1/mae_t1).",
            &observed,
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(count, 2);
        let saved = fs::read_to_string(mem_dir.join("MEMORY.md")).unwrap();
        // Observed citation stays [Verified] with its URI.
        assert!(saved.contains("[Verified]") && saved.contains("agentero://cite/v1/mae_t1"));
        // Unobserved citation was downgraded to [Hypothesis] and its fabricated URI stripped!
        assert!(saved.contains("[Hypothesis]") && saved.contains("Hallucinated paper claim"));
        assert!(!saved.contains("agentero://cite/v1/fake_999"));
    }
}
