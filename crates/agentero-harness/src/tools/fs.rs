//! File tools: read / write / edit / glob / grep.

use super::{
    truncate_middle, FileDiff, Tool, ToolContext, ToolEffect, ToolKind, ToolOutput,
    MAX_TOOL_OUTPUT_CHARS,
};
use crate::llm::ContentPart;
use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const DEFAULT_READ_LINES: usize = 2000;
const MAX_LINE_CHARS: usize = 2000;
const MAX_READ_BYTES: u64 = 20 * 1024 * 1024;
const MAX_IMAGE_READ_BYTES: usize = 10 * 1024 * 1024;
const MAX_GREP_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LISTED: usize = 200;

/// Directories never worth walking.
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".next",
    "dist",
    ".trash",
];

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, ToolOutput> {
    str_arg(args, key)
        .ok_or_else(|| ToolOutput::error(format!("missing required argument `{key}`")))
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

/// Detect supported raster image formats from magic bytes and extract optional
/// `(width, height)` pixel dimensions from the header.
fn detect_image(bytes: &[u8]) -> Option<(&'static str, Option<(u32, u32)>)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let dims = (bytes.len() >= 24 && &bytes[12..16] == b"IHDR").then(|| {
            let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
            let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            (w, h)
        });
        return Some(("image/png", dims));
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(("image/jpeg", None));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        let dims = (bytes.len() >= 10).then(|| {
            let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
            let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
            (w, h)
        });
        return Some(("image/gif", dims));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", None));
    }
    None
}

fn is_skipped_dir(entry: &walkdir::DirEntry) -> bool {
    entry.depth() > 0
        && entry.file_type().is_dir()
        && entry
            .file_name()
            .to_str()
            .is_some_and(|n| SKIP_DIRS.contains(&n))
}

// ---------------------------------------------------------------- read

pub struct ReadTool;

#[async_trait]
impl Tool for ReadTool {
    fn name(&self) -> &str {
        "read"
    }
    fn description(&self) -> String {
        "Read a text file or an image file (`.png`, `.jpg`, `.gif`, `.webp`). Text files return \
         numbered lines (`cat -n` style); use `offset` (1-based line) and `limit` for large files. \
         Image files are returned visually for inspection. For PDFs use `pdf_render_page` (visual \
         figures/charts) or `paper_get` / `evidence_read` (citable passages)."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path, absolute or relative to the working directory."},
                "offset": {"type": "integer", "minimum": 1, "description": "First line to read (1-based)."},
                "limit": {"type": "integer", "minimum": 1, "description": "Maximum number of lines (default 2000)."}
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, ctx: &ToolContext, args: &Value) -> String {
        format!(
            "Read {}",
            ctx.display(&ctx.resolve(str_arg(args, "path").unwrap_or("")))
        )
    }
    fn locations(&self, ctx: &ToolContext, args: &Value) -> Vec<PathBuf> {
        str_arg(args, "path")
            .map(|p| vec![ctx.resolve(p)])
            .unwrap_or_default()
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let raw = match required(&args, "path") {
            Ok(p) => p,
            Err(e) => return e,
        };
        let path = ctx.resolve(raw);
        let meta = match tokio::fs::metadata(&path).await {
            Ok(m) => m,
            Err(e) => return ToolOutput::error(format!("cannot read {}: {e}", ctx.display(&path))),
        };
        if meta.is_dir() {
            return ToolOutput::error(format!(
                "{} is a directory; use `glob` to list files",
                ctx.display(&path)
            ));
        }
        if meta.len() > MAX_READ_BYTES {
            return ToolOutput::error(format!(
                "{} is {} bytes; too large to read",
                ctx.display(&path),
                meta.len()
            ));
        }
        let bytes = match tokio::fs::read(&path).await {
            Ok(b) => b,
            Err(e) => return ToolOutput::error(format!("cannot read {}: {e}", ctx.display(&path))),
        };
        if let Some((media_type, dims)) = detect_image(&bytes) {
            if bytes.len() > MAX_IMAGE_READ_BYTES {
                return ToolOutput::error(format!(
                    "{} is {} bytes; image exceeds the 10 MiB visual read limit",
                    ctx.display(&path),
                    bytes.len()
                ));
            }
            ctx.mark_read(&path);
            let dim_str = dims
                .map(|(w, h)| format!(", {w}×{h} px"))
                .unwrap_or_default();
            let kb = bytes.len().div_ceil(1024);
            return ToolOutput {
                content: format!(
                    "Read image {} ({media_type}{dim_str}, {kb} KB)",
                    ctx.display(&path)
                ),
                is_error: false,
                diffs: Vec::new(),
                plan: None,
                images: vec![ContentPart::Image {
                    media_type: media_type.into(),
                    data: BASE64.encode(&bytes),
                }],
            };
        }
        if looks_binary(&bytes) {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let hint = if ext == "pdf" {
                " For PDFs use `pdf_render_page` (visual figures/layout) or `paper_get` / `evidence_search` / `evidence_read`."
            } else {
                ""
            };
            return ToolOutput::error(format!(
                "{} is a binary file ({} bytes) and cannot be shown as text.{hint}",
                ctx.display(&path),
                bytes.len()
            ));
        }
        ctx.mark_read(&path);
        let text = String::from_utf8_lossy(&bytes);
        let offset = args
            .get("offset")
            .and_then(Value::as_u64)
            .map_or(1, |o| o.max(1) as usize);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(DEFAULT_READ_LINES, |l| l.max(1) as usize);
        let total = text.lines().count();
        if total == 0 {
            return ToolOutput::ok("(empty file)");
        }
        if offset > total {
            return ToolOutput::error(format!("offset {offset} is past the end ({total} lines)"));
        }
        let mut out = String::new();
        for (i, line) in text.lines().enumerate().skip(offset - 1).take(limit) {
            let shown: String = if line.chars().count() > MAX_LINE_CHARS {
                let mut s: String = line.chars().take(MAX_LINE_CHARS).collect();
                s.push_str(" … [line truncated]");
                s
            } else {
                line.to_string()
            };
            out.push_str(&format!("{:>6}\t{}\n", i + 1, shown));
        }
        let last = (offset - 1 + limit).min(total);
        if last < total {
            out.push_str(&format!(
                "\n[showing lines {offset}-{last} of {total}; continue with offset={}]",
                last + 1
            ));
        }
        ToolOutput::ok(truncate_middle(&out, MAX_TOOL_OUTPUT_CHARS * 2))
    }
}

// ---------------------------------------------------------------- write

pub struct WriteTool;

#[async_trait]
impl Tool for WriteTool {
    fn name(&self) -> &str {
        "write"
    }
    fn description(&self) -> String {
        "Create a file or overwrite it entirely. Parent directories are created. \
         An existing file must be read first. Prefer `edit` for changes to existing files."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "content": {"type": "string", "description": "Complete new file content."}
            },
            "required": ["path", "content"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Edit
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Write
    }
    fn title(&self, ctx: &ToolContext, args: &Value) -> String {
        format!(
            "Write {}",
            ctx.display(&ctx.resolve(str_arg(args, "path").unwrap_or("")))
        )
    }
    fn locations(&self, ctx: &ToolContext, args: &Value) -> Vec<PathBuf> {
        str_arg(args, "path")
            .map(|p| vec![ctx.resolve(p)])
            .unwrap_or_default()
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let (raw, content) = match (required(&args, "path"), required(&args, "content")) {
            (Ok(p), Ok(c)) => (p, c),
            (Err(e), _) | (_, Err(e)) => return e,
        };
        let path = ctx.resolve(raw);
        if !ctx.is_writable(&path) {
            return ToolOutput::error(format!(
                "{} is outside the workspace; writes are limited to {}",
                path.display(),
                roots_list(ctx)
            ));
        }
        let old = tokio::fs::read_to_string(&path).await.ok();
        if old.is_some() && !ctx.was_read(&path) {
            return ToolOutput::error(format!(
                "{} already exists; read it before overwriting",
                ctx.display(&path)
            ));
        }
        if let Some(parent) = path.parent() {
            if let Err(e) = tokio::fs::create_dir_all(parent).await {
                return ToolOutput::error(format!("cannot create {}: {e}", parent.display()));
            }
        }
        if let Err(e) = write_atomic(&path, content).await {
            return ToolOutput::error(format!("cannot write {}: {e}", ctx.display(&path)));
        }
        ctx.mark_read(&path);
        let verb = if old.is_some() { "Updated" } else { "Created" };
        let mut msg = format!(
            "{verb} {} ({} lines)",
            ctx.display(&path),
            content.lines().count()
        );
        if let Some(diag) = super::diagnostics::inspect_written_file(ctx, &path, content).await {
            msg.push_str("\n\n");
            msg.push_str(&diag);
        }
        ToolOutput {
            content: msg,
            diffs: vec![FileDiff {
                path,
                old_text: old,
                new_text: content.to_string(),
            }],
            ..Default::default()
        }
    }
}

fn roots_list(ctx: &ToolContext) -> String {
    ctx.roots
        .iter()
        .map(|r| r.display().to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

/// Write via a sibling temp file + rename so readers never see a torn file.
async fn write_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    let path = path.to_path_buf();
    let content = content.to_string();
    tokio::task::spawn_blocking(move || agentero_core::fs::atomic_write(&path, content.as_bytes()))
        .await
        .map_err(|e| std::io::Error::other(e.to_string()))?
        .map_err(|e| std::io::Error::other(e.to_string()))
}

// ---------------------------------------------------------------- edit

pub struct EditTool;

#[async_trait]
impl Tool for EditTool {
    fn name(&self) -> &str {
        "edit"
    }
    fn description(&self) -> String {
        "Replace an exact string in a file. `old_string` must match the file exactly \
         (including indentation) and be unique unless `replace_all` is true. \
         Read the file first."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "old_string": {"type": "string", "description": "Exact text to replace."},
                "new_string": {"type": "string", "description": "Replacement text (must differ)."},
                "replace_all": {"type": "boolean", "default": false}
            },
            "required": ["path", "old_string", "new_string"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Edit
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Write
    }
    fn title(&self, ctx: &ToolContext, args: &Value) -> String {
        format!(
            "Edit {}",
            ctx.display(&ctx.resolve(str_arg(args, "path").unwrap_or("")))
        )
    }
    fn locations(&self, ctx: &ToolContext, args: &Value) -> Vec<PathBuf> {
        str_arg(args, "path")
            .map(|p| vec![ctx.resolve(p)])
            .unwrap_or_default()
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let (raw, old_s, new_s) = match (
            required(&args, "path"),
            required(&args, "old_string"),
            required(&args, "new_string"),
        ) {
            (Ok(p), Ok(o), Ok(n)) => (p, o, n),
            (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => return e,
        };
        let replace_all = args
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if old_s == new_s {
            return ToolOutput::error("old_string and new_string are identical");
        }
        let path = ctx.resolve(raw);
        if !ctx.is_writable(&path) {
            return ToolOutput::error(format!(
                "{} is outside the workspace; edits are limited to {}",
                path.display(),
                roots_list(ctx)
            ));
        }
        let original = match tokio::fs::read_to_string(&path).await {
            Ok(t) => t,
            Err(e) => return ToolOutput::error(format!("cannot read {}: {e}", ctx.display(&path))),
        };
        if !ctx.was_read(&path) {
            return ToolOutput::error(format!("read {} before editing it", ctx.display(&path)));
        }
        if old_s.is_empty() {
            return ToolOutput::error("old_string is empty; use `write` to create files");
        }
        // Tolerate CRLF files when the model sends LF text.
        let (haystack_old, needle_new) =
            if !original.contains(old_s) && original.contains("\r\n") && old_s.contains('\n') {
                (old_s.replace('\n', "\r\n"), new_s.replace('\n', "\r\n"))
            } else {
                (old_s.to_string(), new_s.to_string())
            };
        let count = original.matches(&haystack_old).count();
        if count == 0 {
            return ToolOutput::error(format!(
                "old_string not found in {}; re-read the file and copy the text exactly",
                ctx.display(&path)
            ));
        }
        if count > 1 && !replace_all {
            return ToolOutput::error(format!(
                "old_string occurs {count} times in {}; add surrounding context to make it unique or set replace_all",
                ctx.display(&path)
            ));
        }
        let updated = if replace_all {
            original.replace(&haystack_old, &needle_new)
        } else {
            original.replacen(&haystack_old, &needle_new, 1)
        };
        if let Err(e) = write_atomic(&path, &updated).await {
            return ToolOutput::error(format!("cannot write {}: {e}", ctx.display(&path)));
        }
        let first_line = updated
            .find(&needle_new)
            .map(|pos| updated[..pos].lines().count().max(1))
            .unwrap_or(1);
        let mut msg = format!(
            "Edited {} ({} replacement{}, near line {first_line})",
            ctx.display(&path),
            if replace_all { count } else { 1 },
            if replace_all && count > 1 { "s" } else { "" }
        );
        if let Some(diag) = super::diagnostics::inspect_written_file(ctx, &path, &updated).await {
            msg.push_str("\n\n");
            msg.push_str(&diag);
        }
        ToolOutput {
            content: msg,
            diffs: vec![FileDiff {
                path,
                old_text: Some(original),
                new_text: updated,
            }],
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------- glob

pub struct GlobTool;

fn glob_options() -> glob::MatchOptions {
    glob::MatchOptions {
        case_sensitive: true,
        require_literal_separator: true,
        require_literal_leading_dot: false,
    }
}

#[async_trait]
impl Tool for GlobTool {
    fn name(&self) -> &str {
        "glob"
    }
    fn description(&self) -> String {
        "Find files by glob pattern (e.g. `**/*.md`, `papers/*.pdf`). A pattern without `/` \
         matches file names at any depth. Results are sorted by modification time, newest first."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string", "description": "Directory to search (default: working directory)."}
            },
            "required": ["pattern"],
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
        format!("Find {}", str_arg(args, "pattern").unwrap_or(""))
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let pattern = match required(&args, "pattern") {
            Ok(p) => p.to_string(),
            Err(e) => return e,
        };
        let base = str_arg(&args, "path").map_or_else(|| ctx.cwd.clone(), |p| ctx.resolve(p));
        let compiled = match glob::Pattern::new(&pattern) {
            Ok(p) => p,
            Err(e) => return ToolOutput::error(format!("invalid pattern: {e}")),
        };
        let by_name = !pattern.contains('/');
        let cancel = ctx.cancel.clone();
        let base_for_walk = base.clone();
        let result = tokio::task::spawn_blocking(move || {
            let mut hits: Vec<(SystemTime, PathBuf)> = Vec::new();
            let walker = walkdir::WalkDir::new(&base_for_walk)
                .follow_links(false)
                .into_iter()
                .filter_entry(|e| !is_skipped_dir(e));
            for entry in walker.flatten() {
                if cancel.is_cancelled() {
                    break;
                }
                if !entry.file_type().is_file() {
                    continue;
                }
                let rel = match entry.path().strip_prefix(&base_for_walk) {
                    Ok(r) => r,
                    Err(_) => continue,
                };
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                let matched = if by_name {
                    compiled.matches_with(&entry.file_name().to_string_lossy(), glob_options())
                } else {
                    compiled.matches_with(&rel_str, glob_options())
                };
                if matched {
                    let mtime = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .unwrap_or(SystemTime::UNIX_EPOCH);
                    hits.push((mtime, entry.path().to_path_buf()));
                }
            }
            hits.sort_by_key(|hit| std::cmp::Reverse(hit.0));
            hits
        })
        .await
        .unwrap_or_default();
        if result.is_empty() {
            return ToolOutput::ok(format!(
                "No files match `{pattern}` under {}",
                ctx.display(&base)
            ));
        }
        let total = result.len();
        let mut out: Vec<String> = result
            .into_iter()
            .take(MAX_LISTED)
            .map(|(_, p)| ctx.display(&p))
            .collect();
        if total > MAX_LISTED {
            out.push(format!(
                "… {} more (narrow the pattern)",
                total - MAX_LISTED
            ));
        }
        ToolOutput::ok(out.join("\n"))
    }
}

// ---------------------------------------------------------------- grep

pub struct GrepTool;

#[async_trait]
impl Tool for GrepTool {
    fn name(&self) -> &str {
        "grep"
    }
    fn description(&self) -> String {
        "Search file contents with a regular expression (Rust regex syntax). \
         `output_mode`: `files_with_matches` (default), `content` (matching lines with \
         line numbers) or `count`. Filter files with `glob` (e.g. `*.md`). \
         For semantic search over papers and notes use `evidence_search`."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string", "description": "File or directory (default: working directory)."},
                "glob": {"type": "string", "description": "File name filter, e.g. `*.tex`."},
                "case_insensitive": {"type": "boolean", "default": false},
                "output_mode": {"type": "string", "enum": ["files_with_matches", "content", "count"]},
                "context": {"type": "integer", "minimum": 0, "maximum": 10, "description": "Lines of context in content mode."}
            },
            "required": ["pattern"],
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
        format!("Search `{}`", str_arg(args, "pattern").unwrap_or(""))
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let pattern = match required(&args, "pattern") {
            Ok(p) => p,
            Err(e) => return e,
        };
        let insensitive = args
            .get("case_insensitive")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let regex = match regex::RegexBuilder::new(pattern)
            .case_insensitive(insensitive)
            .size_limit(1 << 22)
            .build()
        {
            Ok(r) => r,
            Err(e) => return ToolOutput::error(format!("invalid regex: {e}")),
        };
        let file_filter = match str_arg(&args, "glob").map(glob::Pattern::new).transpose() {
            Ok(f) => f,
            Err(e) => return ToolOutput::error(format!("invalid glob: {e}")),
        };
        let mode = str_arg(&args, "output_mode")
            .unwrap_or("files_with_matches")
            .to_string();
        let context = args
            .get("context")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(10) as usize;
        let base = str_arg(&args, "path").map_or_else(|| ctx.cwd.clone(), |p| ctx.resolve(p));
        let cancel = ctx.cancel.clone();
        let cwd = ctx.cwd.clone();

        let out = tokio::task::spawn_blocking(move || {
            let display = |p: &Path| {
                p.strip_prefix(&cwd)
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| p.display().to_string())
            };
            let mut lines_out: Vec<String> = Vec::new();
            let mut files = 0usize;
            let mut budget = MAX_TOOL_OUTPUT_CHARS;
            let walker = walkdir::WalkDir::new(&base)
                .follow_links(false)
                .into_iter()
                .filter_entry(|e| !is_skipped_dir(e));
            for entry in walker.flatten() {
                if cancel.is_cancelled() || budget == 0 {
                    break;
                }
                if !entry.file_type().is_file() {
                    continue;
                }
                if let Some(filter) = &file_filter {
                    if !filter.matches_with(&entry.file_name().to_string_lossy(), glob_options()) {
                        continue;
                    }
                }
                if entry
                    .metadata()
                    .map(|m| m.len() > MAX_GREP_FILE_BYTES)
                    .unwrap_or(true)
                {
                    continue;
                }
                let Ok(bytes) = std::fs::read(entry.path()) else {
                    continue;
                };
                if looks_binary(&bytes) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                let lines: Vec<&str> = text.lines().collect();
                let matches: Vec<usize> = lines
                    .iter()
                    .enumerate()
                    .filter(|(_, l)| regex.is_match(l))
                    .map(|(i, _)| i)
                    .collect();
                if matches.is_empty() {
                    continue;
                }
                files += 1;
                let shown = display(entry.path());
                let chunk = match mode.as_str() {
                    "count" => format!("{shown}:{}", matches.len()),
                    "content" => {
                        let mut block = Vec::new();
                        let mut last_printed: Option<usize> = None;
                        for &m in &matches {
                            let from = m.saturating_sub(context);
                            let to = (m + context).min(lines.len() - 1);
                            if let Some(lp) = last_printed {
                                if from > lp + 1 {
                                    block.push("--".to_string());
                                }
                            }
                            let start = last_printed.map_or(from, |lp| from.max(lp + 1));
                            for (i, raw) in lines.iter().enumerate().take(to + 1).skip(start) {
                                let sep = if i == m { ':' } else { '-' };
                                let mut line: String = raw.chars().take(500).collect();
                                if raw.chars().count() > 500 {
                                    line.push('…');
                                }
                                block.push(format!("{shown}:{}{sep} {line}", i + 1));
                            }
                            last_printed = Some(to);
                        }
                        block.join("\n")
                    }
                    _ => shown,
                };
                budget = budget.saturating_sub(chunk.len() + 1);
                lines_out.push(chunk);
                if files >= MAX_LISTED && mode != "content" {
                    lines_out.push("… (result limit reached; narrow the search)".into());
                    break;
                }
            }
            if budget == 0 {
                lines_out.push("… (output limit reached; narrow the search)".into());
            }
            (files, lines_out)
        })
        .await
        .unwrap_or_default();
        if out.0 == 0 {
            return ToolOutput::ok(format!("No matches for `{pattern}`"));
        }
        let joined = out.1.join("\n");
        ToolOutput::ok(ctx.cap_tool_output("grep", &joined, MAX_TOOL_OUTPUT_CHARS))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(dir: &Path) -> ToolContext {
        ToolContext::new(dir.to_path_buf(), None)
    }

    #[tokio::test]
    async fn read_write_edit_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ctx(dir.path());
        let out = WriteTool
            .call(
                &ctx,
                json!({"path": "notes/a.md", "content": "alpha\nbeta\n"}),
            )
            .await;
        assert!(!out.is_error, "{}", out.content);
        assert_eq!(out.diffs.len(), 1);

        // A fresh context has not read the file: overwrite and edit are refused.
        let fresh = ToolContext::new(dir.path().to_path_buf(), None);
        assert!(
            WriteTool
                .call(&fresh, json!({"path": "notes/a.md", "content": "x"}))
                .await
                .is_error
        );
        assert!(
            EditTool
                .call(
                    &fresh,
                    json!({"path": "notes/a.md", "old_string": "beta", "new_string": "gamma"})
                )
                .await
                .is_error
        );

        let read = ReadTool.call(&fresh, json!({"path": "notes/a.md"})).await;
        assert!(read.content.contains("     2\tbeta"));
        let edit = EditTool
            .call(
                &fresh,
                json!({"path": "notes/a.md", "old_string": "beta", "new_string": "gamma"}),
            )
            .await;
        assert!(!edit.is_error, "{}", edit.content);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/a.md")).unwrap(),
            "alpha\ngamma\n"
        );
    }

    #[tokio::test]
    async fn edit_rejects_ambiguous_match() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x x").unwrap();
        let ctx = ctx(dir.path());
        ReadTool.call(&ctx, json!({"path": "a.txt"})).await;
        let out = EditTool
            .call(
                &ctx,
                json!({"path": "a.txt", "old_string": "x", "new_string": "y"}),
            )
            .await;
        assert!(out.is_error);
        let out = EditTool
            .call(
                &ctx,
                json!({"path": "a.txt", "old_string": "x", "new_string": "y", "replace_all": true}),
            )
            .await;
        assert!(!out.is_error);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "y y"
        );
    }

    #[tokio::test]
    async fn write_outside_workspace_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let ctx = ctx(&inner);
        let out = WriteTool
            .call(&ctx, json!({"path": "../escape.txt", "content": "x"}))
            .await;
        assert!(out.is_error);
        assert!(!dir.path().join("escape.txt").exists());
    }

    #[tokio::test]
    async fn glob_and_grep_find_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("notes/sub")).unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules")).unwrap();
        std::fs::write(dir.path().join("notes/a.md"), "masked autoencoder\n").unwrap();
        std::fs::write(
            dir.path().join("notes/sub/b.md"),
            "vision transformer\nMasked tokens\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("node_modules/c.md"), "masked").unwrap();
        let ctx = ctx(dir.path());
        let g = GlobTool.call(&ctx, json!({"pattern": "*.md"})).await;
        assert!(g.content.contains("a.md") && g.content.contains("b.md"));
        assert!(!g.content.contains("node_modules"));
        let g = GlobTool.call(&ctx, json!({"pattern": "notes/*.md"})).await;
        assert!(g.content.contains("a.md") && !g.content.contains("b.md"));

        let r = GrepTool
            .call(
                &ctx,
                json!({"pattern": "masked", "case_insensitive": true, "output_mode": "content"}),
            )
            .await;
        assert!(
            r.content.contains("a.md:1: masked autoencoder"),
            "{}",
            r.content
        );
        assert!(r.content.contains("b.md:2: Masked tokens"));
        assert!(!r.content.contains("node_modules"));
    }

    #[tokio::test]
    async fn reads_png_image_as_multimodal_content_part() {
        let dir = tempfile::tempdir().unwrap();
        let mut png = Vec::new();
        // 8-byte PNG signature + IHDR chunk length (13) + "IHDR" + width (320) + height (240) + rest
        png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&320u32.to_be_bytes());
        png.extend_from_slice(&240u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        std::fs::write(dir.path().join("plot.png"), &png).unwrap();

        let ctx = ctx(dir.path());
        let out = ReadTool.call(&ctx, json!({"path": "plot.png"})).await;
        assert!(!out.is_error, "{}", out.content);
        assert!(out.content.contains("320×240 px"), "{}", out.content);
        assert_eq!(out.images.len(), 1);
        match &out.images[0] {
            crate::llm::types::ContentPart::Image { media_type, data } => {
                assert_eq!(media_type, "image/png");
                assert!(!data.is_empty());
            }
            other => panic!("expected image part, got {other:?}"),
        }
    }
}
