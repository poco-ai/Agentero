//! Domain-aware post-write scientific diagnostics (instant feedback after `write` / `edit`).
//!
//! Inspired by OpenCode's instant post-edit LSP feedback, tailored to Agentero's
//! scientific research workflows:
//! - `.tex`: auto-detects multi-file LaTeX project root (walking up for `\documentclass` /
//!   `.bib` / `latexmkrc`), checks `\cite`/`\citep`/`\citet` against project `.bib` files,
//!   `\ref`/`\eqref`/`\cref` against cross-file `\label`s, duplicate `\label`s, missing
//!   `\includegraphics` targets (including `\graphicspath`), and balanced `\begin`/`\end`.
//! - `.bib`: checks duplicate citation keys, brace balance, missing required academic
//!   fields per entry type, empty field values, and unescaped `&` in titles/venues.
//! - Vault `.md`: verifies `agentero://cite/…` URIs via `agentero_core::features::evidence`
//!   and checks `[[wikilinks]]` against existing Vault files/titles.
//! - `.json`: pure-Rust syntax validation with exact line/column diagnostics.
//! - `.yaml` / `.yml`: pure-Rust tab-indentation and conservative quote-balance checks.
//! - `.toml`: pure-Rust unclosed/duplicate section header and single-line quote checks.
//! - `.py`: safe, non-executing AST syntax check (`python3 -c "import ast..."`, 800ms cap).
//! - Also exports [`extract_latex_log_errors`] for high-signal compiler error summaries.

use super::ToolContext;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

const MAX_SCAN_FILES: usize = 96;
const MAX_DIAGNOSTICS: usize = 12;
const MAX_LATEX_LOG_ERRORS: usize = 15;
const PY_AST_TIMEOUT: Duration = Duration::from_millis(800);

const MAX_VAULT_WIKI_ENTRIES: usize = 1024;

/// Run fast domain-appropriate checks after writing or editing `path`.
/// Returns a `<post_write_diagnostics>` block when actionable issues are found.
pub async fn inspect_written_file(ctx: &ToolContext, path: &Path, content: &str) -> Option<String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)?;
    let issues = match ext.as_str() {
        "py" => inspect_python_ast(path).await,
        "tex" | "bib" | "md" | "markdown" | "json" | "yaml" | "yml" | "toml" => {
            let cwd = ctx.cwd.clone();
            let vault = ctx.vault.clone();
            let owned_path = path.to_path_buf();
            let owned_content = content.to_string();
            let owned_ext = ext.clone();
            tokio::task::spawn_blocking(move || match owned_ext.as_str() {
                "tex" => inspect_tex(&cwd, &owned_path, &owned_content),
                "bib" => inspect_bib(&owned_content),
                "md" | "markdown" => inspect_markdown(vault.as_deref(), &owned_content),
                "json" => inspect_json(&owned_content),
                "yaml" | "yml" => inspect_yaml(&owned_content),
                "toml" => inspect_toml(&owned_content),
                _ => Vec::new(),
            })
            .await
            .unwrap_or_default()
        }
        _ => Vec::new(),
    };
    if issues.is_empty() {
        return None;
    }
    let total = issues.len();
    let shown: Vec<String> = issues
        .into_iter()
        .take(MAX_DIAGNOSTICS)
        .map(|line| format!("- {line}"))
        .collect();
    let extra = if total > MAX_DIAGNOSTICS {
        format!("\n- … and {} more diagnostic(s)", total - MAX_DIAGNOSTICS)
    } else {
        String::new()
    };
    Some(format!(
        "<post_write_diagnostics file=\"{}\">\n{}{extra}\n</post_write_diagnostics>",
        ctx.display(path),
        shown.join("\n")
    ))
}

fn strip_tex_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'%' {
            return &line[..i];
        }
        i += 1;
    }
    line
}

fn is_skipped_walk_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".agentero"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | "__pycache__"
            | ".venv"
            | "venv"
    )
}

fn collect_files_with_ext(root: &Path, ext: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(6)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || !e.file_type().is_dir()
                || !is_skipped_walk_dir(&e.file_name().to_string_lossy())
        });
    for (visited, entry) in walker.flatten().enumerate() {
        if visited >= MAX_VAULT_WIKI_ENTRIES {
            break;
        }
        if entry.file_type().is_file()
            && entry
                .path()
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        {
            out.push(entry.into_path());
            if out.len() >= MAX_SCAN_FILES {
                break;
            }
        }
    }
    out
}

/// Walk up from `path.parent()` (stopping at `ctx.cwd` or 5 levels) to find the
/// LaTeX manuscript root (the nearest directory containing a `\documentclass`
/// `.tex` file, a `.bib` file, or `latexmkrc`). Prevents false positives when
/// editing subfiles like `paper/sections/method.tex`.
fn find_tex_project_root(path: &Path, cwd: &Path) -> PathBuf {
    let start = path.parent().unwrap_or(cwd);
    let mut best_bib_dir: Option<PathBuf> = None;
    let mut cursor = Some(start);
    for _ in 0..=5 {
        let Some(dir) = cursor else { break };
        if let Ok(entries) = std::fs::read_dir(dir) {
            let mut has_documentclass = false;
            let mut has_bib = false;
            let mut has_latexmk = false;
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                if matches!(name, "latexmkrc" | ".latexmkrc") {
                    has_latexmk = true;
                }
                let ext = p
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if ext == "bib" {
                    has_bib = true;
                } else if ext == "tex" && !has_documentclass {
                    if let Ok(head) = read_file_head(&p, 4096) {
                        if head.contains("\\documentclass") {
                            has_documentclass = true;
                        }
                    }
                }
            }
            if has_documentclass || has_latexmk {
                return dir.to_path_buf();
            }
            if has_bib && best_bib_dir.is_none() {
                best_bib_dir = Some(dir.to_path_buf());
            }
        }
        if dir == cwd {
            break;
        }
        cursor = dir.parent();
    }
    best_bib_dir.unwrap_or_else(|| start.to_path_buf())
}

fn read_file_head(path: &Path, max_bytes: usize) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; max_bytes];
    let n = file.read(&mut buf)?;
    buf.truncate(n);
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Extract brace argument payloads for LaTeX commands matching `cmd_names`,
/// skipping optional `[...]` arguments between the command name and `{...}`.
fn extract_tex_cmd_args(line: &str, cmd_names: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < bytes.len() && (bytes[end].is_ascii_alphabetic() || bytes[end] == b'*') {
            end += 1;
        }
        let name = &line[start..end];
        if !cmd_names.contains(&name) {
            i = end.max(i + 1);
            continue;
        }
        let mut j = end;
        // Skip whitespace and up to two optional [...] groups.
        for _ in 0..2 {
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'[' {
                let mut depth = 1usize;
                j += 1;
                while j < bytes.len() && depth > 0 {
                    match bytes[j] {
                        b'[' => depth += 1,
                        b']' => depth -= 1,
                        _ => {}
                    }
                    j += 1;
                }
            }
        }
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'{' {
            let arg_start = j + 1;
            let mut depth = 1usize;
            j += 1;
            while j < bytes.len() && depth > 0 {
                match bytes[j] {
                    b'{' => depth += 1,
                    b'}' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            if depth == 0 {
                out.push(line[arg_start..j - 1].to_string());
            }
        }
        i = j.max(end);
    }
    out
}

/// Extract directory entries from `\graphicspath{{figures/}{imgs/}}`.
fn extract_graphics_paths(text: &str) -> Vec<String> {
    let mut dirs = Vec::new();
    for line in text.lines() {
        let code = strip_tex_comment(line);
        for payload in extract_tex_cmd_args(code, &["graphicspath"]) {
            let mut rest = payload.as_str();
            while let Some(open) = rest.find('{') {
                let after = &rest[open + 1..];
                let Some(close) = after.find('}') else {
                    break;
                };
                let dir = after[..close].trim();
                if !dir.is_empty() {
                    dirs.push(dir.to_string());
                }
                rest = &after[close + 1..];
            }
        }
    }
    dirs
}

fn graphics_target_exists(
    target: &str,
    project_root: &Path,
    file_dir: &Path,
    graphics_dirs: &[String],
) -> bool {
    const IMPLICIT_EXTS: &[&str] = &["pdf", "png", "jpg", "jpeg", "eps", "svg"];
    let mut search_bases = vec![project_root.to_path_buf()];
    if file_dir != project_root {
        search_bases.push(file_dir.to_path_buf());
    }
    for g in graphics_dirs {
        search_bases.push(project_root.join(g));
    }
    let has_ext = Path::new(target).extension().is_some();
    for base in search_bases {
        let direct = base.join(target);
        if direct.is_file() {
            return true;
        }
        if !has_ext {
            for ext in IMPLICIT_EXTS {
                if base.join(format!("{target}.{ext}")).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

fn inspect_tex(cwd: &Path, path: &Path, content: &str) -> Vec<String> {
    let mut issues = Vec::new();
    let project_root = find_tex_project_root(path, cwd);
    let file_dir = path.parent().unwrap_or(&project_root);

    let bib_files = collect_files_with_ext(&project_root, "bib");
    let mut known_bib_keys: HashSet<String> = HashSet::new();
    for bib in &bib_files {
        if let Ok(text) = std::fs::read_to_string(bib) {
            for entry in BibScanner::new(&text).parse_entries() {
                known_bib_keys.insert(entry.key);
            }
        }
    }

    // Collect `\label{...}` and `\graphicspath{...}` across the entire LaTeX project.
    let mut known_labels: HashSet<String> = HashSet::new();
    let mut other_file_labels: HashMap<String, String> = HashMap::new();
    let mut graphics_dirs: Vec<String> = extract_graphics_paths(content);

    let canonical_self = agentero_core::fs::canonicalize_best_effort(path);
    for tex in collect_files_with_ext(&project_root, "tex") {
        if agentero_core::fs::canonicalize_best_effort(&tex) == canonical_self {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(&tex) {
            graphics_dirs.extend(extract_graphics_paths(&text));
            let rel_name = tex
                .strip_prefix(&project_root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| tex.display().to_string());
            for line in text.lines() {
                for lbl in extract_tex_cmd_args(strip_tex_comment(line), &["label"]) {
                    let trimmed = lbl.trim().to_string();
                    if !trimmed.is_empty() {
                        known_labels.insert(trimmed.clone());
                        other_file_labels
                            .entry(trimmed)
                            .or_insert_with(|| rel_name.clone());
                    }
                }
            }
        }
    }

    // Scan labels in the edited file & flag duplicates (within file or across sibling `.tex`).
    let mut local_label_lines: HashMap<String, usize> = HashMap::new();
    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let code = strip_tex_comment(line);
        for lbl in extract_tex_cmd_args(code, &["label"]) {
            let trimmed = lbl.trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            known_labels.insert(trimmed.clone());
            if let Some(prev_line) = local_label_lines.insert(trimmed.clone(), line_no) {
                issues.push(format!(
                    "Line {line_no}: duplicate LaTeX label `{trimmed}` (already defined at line {prev_line})"
                ));
            } else if let Some(other_file) = other_file_labels.get(&trimmed) {
                issues.push(format!(
                    "Line {line_no}: duplicate LaTeX label `{trimmed}` (also defined in `{other_file}`)"
                ));
            }
        }
    }

    const CITE_CMDS: &[&str] = &[
        "cite",
        "citep",
        "citet",
        "citeauthor",
        "citeyear",
        "autocite",
        "textcite",
        "parencite",
        "Citep",
        "Citet",
        "citealp",
        "citealt",
    ];
    const REF_CMDS: &[&str] = &["ref", "eqref", "pageref", "autoref", "cref", "Cref", "vref"];

    let mut env_stack: Vec<(usize, String)> = Vec::new();
    let mut in_verbatim = false;

    for (idx, raw_line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let code = strip_tex_comment(raw_line);
        if in_verbatim {
            for env in extract_tex_cmd_args(code, &["end"]) {
                if matches!(env.trim(), "verbatim" | "lstlisting" | "minted") {
                    in_verbatim = false;
                    env_stack.pop();
                }
            }
            continue;
        }
        if !bib_files.is_empty() {
            for raw_keys in extract_tex_cmd_args(code, CITE_CMDS) {
                for key in raw_keys.split(',').map(str::trim).filter(|k| !k.is_empty()) {
                    if !known_bib_keys.contains(key) {
                        issues.push(format!(
                            "Line {line_no}: undefined BibTeX citation key `{key}` (not found in project .bib files)"
                        ));
                    }
                }
            }
        }
        if !known_labels.is_empty() {
            for raw_refs in extract_tex_cmd_args(code, REF_CMDS) {
                for label in raw_refs.split(',').map(str::trim).filter(|r| !r.is_empty()) {
                    if !known_labels.contains(label) {
                        issues.push(format!(
                            "Line {line_no}: undefined LaTeX reference `{label}` (no matching \\label{{{label}}})"
                        ));
                    }
                }
            }
        }
        for img in extract_tex_cmd_args(code, &["includegraphics"]) {
            let target = img.trim();
            if target.is_empty() || target.contains('\\') || target.contains('#') {
                continue;
            }
            if !graphics_target_exists(target, &project_root, file_dir, &graphics_dirs) {
                issues.push(format!(
                    "Line {line_no}: missing figure file `{target}` referenced by `\\includegraphics`"
                ));
            }
        }
        for env in extract_tex_cmd_args(code, &["begin"]) {
            let name = env.trim().to_string();
            if matches!(name.as_str(), "verbatim" | "lstlisting" | "minted") {
                in_verbatim = true;
            }
            env_stack.push((line_no, name));
        }
        for env in extract_tex_cmd_args(code, &["end"]) {
            let name = env.trim();
            match env_stack.last() {
                Some((_, open)) if open == name => {
                    env_stack.pop();
                    if matches!(name, "verbatim" | "lstlisting" | "minted") {
                        in_verbatim = false;
                    }
                }
                Some((open_line, open)) => {
                    issues.push(format!(
                        "Line {line_no}: mismatched `\\end{{{name}}}` (expected `\\end{{{open}}}` opened at line {open_line})"
                    ));
                }
                None => {
                    issues.push(format!(
                        "Line {line_no}: stray `\\end{{{name}}}` with no matching `\\begin{{{name}}}`"
                    ));
                }
            }
        }
    }
    for (open_line, open) in env_stack {
        issues.push(format!(
            "Line {open_line}: unclosed LaTeX environment `\\begin{{{open}}}`"
        ));
    }
    issues
}

struct BibField {
    name: String,
    line: usize,
    value: String,
    is_empty: bool,
}

struct BibEntry {
    kind: String,
    key: String,
    line: usize,
    fields: Vec<BibField>,
}

struct BibScanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    line: usize,
}

impl<'a> BibScanner<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            line: 1,
        }
    }

    fn peek_byte(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_char(&mut self) -> Option<char> {
        let ch = self.src[self.pos..].chars().next()?;
        self.pos += ch.len_utf8();
        if ch == '\n' {
            self.line += 1;
        }
        Some(ch)
    }

    fn advance_ascii(&mut self) {
        if let Some(b) = self.peek_byte() {
            self.pos += 1;
            if b == b'\n' {
                self.line += 1;
            }
        }
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek_byte() {
            if b.is_ascii_whitespace() {
                self.advance_ascii();
            } else {
                break;
            }
        }
    }

    fn skip_hws(&mut self) {
        while let Some(b) = self.peek_byte() {
            if b == b' ' || b == b'\t' {
                self.advance_ascii();
            } else {
                break;
            }
        }
    }

    fn skip_to_eol(&mut self) {
        while let Some(b) = self.peek_byte() {
            if b == b'\n' {
                self.advance_ascii();
                break;
            }
            self.next_char();
        }
    }

    fn skip_balanced(&mut self, close_delim: u8) {
        let mut brace_depth = usize::from(close_delim == b'}');
        let mut paren_depth = usize::from(close_delim == b')');
        let mut in_quote = false;
        while let Some(b) = self.peek_byte() {
            if b == b'\\' {
                self.advance_ascii();
                self.next_char();
                continue;
            }
            if b == b'"' && brace_depth == usize::from(close_delim == b'}') {
                in_quote = !in_quote;
                self.advance_ascii();
                continue;
            }
            if !in_quote {
                if b == b'{' {
                    brace_depth += 1;
                    self.advance_ascii();
                    continue;
                }
                if b == b'}' {
                    brace_depth = brace_depth.saturating_sub(1);
                    self.advance_ascii();
                    if close_delim == b'}' && brace_depth == 0 {
                        break;
                    }
                    continue;
                }
                if close_delim == b')' {
                    if b == b'(' {
                        paren_depth += 1;
                        self.advance_ascii();
                        continue;
                    }
                    if b == b')' {
                        paren_depth = paren_depth.saturating_sub(1);
                        self.advance_ascii();
                        if paren_depth == 0 && brace_depth == 0 {
                            break;
                        }
                        continue;
                    }
                }
            }
            self.next_char();
        }
    }

    fn parse_entries(&mut self) -> Vec<BibEntry> {
        let mut entries = Vec::new();
        while let Some(b) = self.peek_byte() {
            if b == b'%' {
                self.skip_to_eol();
                continue;
            }
            if b != b'@' {
                self.next_char();
                continue;
            }
            let entry_line = self.line;
            self.advance_ascii(); // consume '@'
            let kind_start = self.pos;
            while let Some(kb) = self.peek_byte() {
                if kb.is_ascii_alphabetic() {
                    self.advance_ascii();
                } else {
                    break;
                }
            }
            let kind = self.src[kind_start..self.pos].to_ascii_lowercase();
            if kind.is_empty() {
                continue;
            }
            self.skip_hws();
            let close_delim = match self.peek_byte() {
                Some(b'{') => {
                    self.advance_ascii();
                    b'}'
                }
                Some(b'(') => {
                    self.advance_ascii();
                    b')'
                }
                _ => continue,
            };
            if matches!(kind.as_str(), "comment" | "preamble" | "string") {
                self.skip_balanced(close_delim);
                continue;
            }
            self.skip_ws();
            let key_start = self.pos;
            while let Some(kb) = self.peek_byte() {
                if kb == b',' || kb == close_delim || kb.is_ascii_whitespace() {
                    break;
                }
                self.next_char();
            }
            let key = self.src[key_start..self.pos].trim().to_string();
            self.skip_ws();
            let fields = match self.peek_byte() {
                Some(b',') => {
                    self.advance_ascii();
                    self.parse_fields(close_delim)
                }
                Some(c) if c == close_delim => {
                    self.advance_ascii();
                    Vec::new()
                }
                _ => self.parse_fields(close_delim),
            };
            if !key.is_empty() {
                entries.push(BibEntry {
                    kind,
                    key,
                    line: entry_line,
                    fields,
                });
            }
        }
        entries
    }

    fn parse_fields(&mut self, close_delim: u8) -> Vec<BibField> {
        let mut fields = Vec::new();
        loop {
            loop {
                self.skip_ws();
                match self.peek_byte() {
                    Some(b',') => self.advance_ascii(),
                    Some(b'%') => self.skip_to_eol(),
                    _ => break,
                }
            }
            match self.peek_byte() {
                None | Some(b'@') => break,
                Some(c) if c == close_delim => {
                    self.advance_ascii();
                    break;
                }
                _ => {}
            }
            let field_line = self.line;
            let name_start = self.pos;
            while let Some(nb) = self.peek_byte() {
                if nb.is_ascii_alphanumeric() || nb == b'_' || nb == b'-' {
                    self.advance_ascii();
                } else {
                    break;
                }
            }
            let name = self.src[name_start..self.pos].to_ascii_lowercase();
            self.skip_ws();
            if name.is_empty() || self.peek_byte() != Some(b'=') {
                if self.pos == name_start {
                    self.next_char();
                }
                self.skip_until_field_boundary(close_delim);
                continue;
            }
            self.advance_ascii(); // consume '='
            let value = self.parse_field_value(close_delim);
            let is_empty = value
                .trim_matches(|c: char| c.is_whitespace() || c == '{' || c == '}')
                .is_empty();
            fields.push(BibField {
                name,
                line: field_line,
                value,
                is_empty,
            });
        }
        fields
    }

    fn skip_until_field_boundary(&mut self, close_delim: u8) {
        let mut depth = 0usize;
        while let Some(b) = self.peek_byte() {
            if b == b'\\' {
                self.advance_ascii();
                self.next_char();
                continue;
            }
            if b == b'{' {
                depth += 1;
                self.advance_ascii();
            } else if b == b'}' {
                if depth == 0 && close_delim == b'}' {
                    break;
                }
                depth = depth.saturating_sub(1);
                self.advance_ascii();
            } else if depth == 0 && (b == b',' || b == close_delim || b == b'@') {
                break;
            } else {
                self.next_char();
            }
        }
    }

    fn parse_field_value(&mut self, close_delim: u8) -> String {
        let mut value = String::new();
        loop {
            self.skip_ws();
            match self.peek_byte() {
                Some(b'{') => {
                    self.advance_ascii();
                    let mut depth = 1usize;
                    while depth > 0 {
                        let Some(b) = self.peek_byte() else {
                            break;
                        };
                        if b == b'\\' {
                            self.advance_ascii();
                            value.push('\\');
                            if let Some(ch) = self.next_char() {
                                value.push(ch);
                            }
                            continue;
                        }
                        if b == b'{' {
                            depth += 1;
                            self.advance_ascii();
                            value.push('{');
                        } else if b == b'}' {
                            depth -= 1;
                            self.advance_ascii();
                            if depth > 0 {
                                value.push('}');
                            }
                        } else if let Some(ch) = self.next_char() {
                            value.push(ch);
                        }
                    }
                }
                Some(b'"') => {
                    self.advance_ascii();
                    let mut brace_depth = 0usize;
                    while let Some(b) = self.peek_byte() {
                        if b == b'\\' {
                            self.advance_ascii();
                            value.push('\\');
                            if let Some(ch) = self.next_char() {
                                value.push(ch);
                            }
                            continue;
                        }
                        if b == b'{' {
                            brace_depth += 1;
                            self.advance_ascii();
                            value.push('{');
                        } else if b == b'}' {
                            brace_depth = brace_depth.saturating_sub(1);
                            self.advance_ascii();
                            value.push('}');
                        } else if b == b'"' && brace_depth == 0 {
                            self.advance_ascii();
                            break;
                        } else if let Some(ch) = self.next_char() {
                            value.push(ch);
                        }
                    }
                }
                Some(b) if b == b',' || b == close_delim || b == b'@' => break,
                Some(_) => {
                    while let Some(b) = self.peek_byte() {
                        if b == b','
                            || b == close_delim
                            || b == b'#'
                            || b == b'@'
                            || b.is_ascii_whitespace()
                        {
                            break;
                        }
                        if let Some(ch) = self.next_char() {
                            value.push(ch);
                        }
                    }
                }
                None => break,
            }
            self.skip_ws();
            if self.peek_byte() == Some(b'#') {
                self.advance_ascii();
            } else {
                break;
            }
        }
        value
    }
}

fn has_unescaped_ampersand(value: &str) -> bool {
    let bytes = value.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'&' {
            let mut backslashes = 0usize;
            let mut j = i;
            while j > 0 && bytes[j - 1] == b'\\' {
                backslashes += 1;
                j -= 1;
            }
            if backslashes & 1 == 0 {
                return true;
            }
        }
    }
    false
}

/// Check brace balance in a `.bib` file while ignoring `%` line comments and
/// `@comment{...}` blocks so prose comments containing `{`/`}` never false-fire.
fn check_bib_braces(content: &str) -> Option<String> {
    let bytes = content.as_bytes();
    let mut i = 0;
    let mut depth: i32 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 1;
            if i < bytes.len() {
                i += content[i..].chars().next().map_or(1, char::len_utf8);
            }
            continue;
        }
        if b == b'%' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'@' && depth == 0 {
            let after_at = &content[i + 1..];
            if after_at
                .get(..7)
                .is_some_and(|s| s.eq_ignore_ascii_case("comment"))
            {
                let mut j = i + 8;
                while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                    j += 1;
                }
                if bytes.get(j) == Some(&b'{') || bytes.get(j) == Some(&b'(') {
                    let close_delim = if bytes[j] == b'{' { b'}' } else { b')' };
                    let mut scanner = BibScanner::new(&content[j + 1..]);
                    scanner.skip_balanced(close_delim);
                    i = j + 1 + scanner.pos;
                    continue;
                }
            }
        }
        match b {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth -= 1;
                if depth < 0 {
                    return Some("BibTeX brace mismatch: unexpected closing `}`".into());
                }
                i += 1;
            }
            _ => {
                i += content[i..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }
    if depth > 0 {
        Some(format!(
            "BibTeX brace mismatch: {depth} unclosed `{{` brace(s)"
        ))
    } else {
        None
    }
}

fn inspect_bib(content: &str) -> Vec<String> {
    let mut issues = Vec::new();
    let entries = BibScanner::new(content).parse_entries();

    let mut seen: HashMap<String, usize> = HashMap::new();
    for entry in &entries {
        if let Some(prev) = seen.insert(entry.key.clone(), entry.line) {
            issues.push(format!(
                "Line {}: duplicate BibTeX key `{}` (first defined at line {prev})",
                entry.line, entry.key
            ));
        }
    }
    if let Some(brace_err) = check_bib_braces(content) {
        issues.push(brace_err);
    }

    for entry in entries {
        let mut present: HashSet<&str> = HashSet::new();
        for field in &entry.fields {
            present.insert(field.name.as_str());
            if field.is_empty {
                issues.push(format!(
                    "Line {}: BibTeX entry `{}` has empty `{}` field",
                    field.line, entry.key, field.name
                ));
            } else if matches!(
                field.name.as_str(),
                "title" | "booktitle" | "journal" | "journaltitle"
            ) && has_unescaped_ampersand(&field.value)
            {
                issues.push(format!(
                    "Line {}: BibTeX entry `{}` has unescaped `&` in `{}` (escape as `\\&` for LaTeX)",
                    field.line, entry.key, field.name
                ));
            }
        }

        let has_year_or_date = present.contains("year") || present.contains("date");
        let mut missing: Vec<&str> = Vec::new();
        match entry.kind.as_str() {
            "article" => {
                for req in ["title", "author"] {
                    if !present.contains(req) {
                        missing.push(req);
                    }
                }
                if !has_year_or_date {
                    missing.push("year");
                }
                if !missing.is_empty() {
                    issues.push(format!(
                        "Line {}: BibTeX @article `{}` missing required field(s): {}",
                        entry.line,
                        entry.key,
                        missing.join(", ")
                    ));
                }
                if !present.contains("journal") && !present.contains("journaltitle") {
                    issues.push(format!(
                        "Line {}: BibTeX @article `{}` missing `journal` / `journaltitle` field",
                        entry.line, entry.key
                    ));
                }
            }
            "inproceedings" | "incollection" | "conference" => {
                for req in ["title", "author"] {
                    if !present.contains(req) {
                        missing.push(req);
                    }
                }
                if !has_year_or_date {
                    missing.push("year");
                }
                if !missing.is_empty() {
                    issues.push(format!(
                        "Line {}: BibTeX @{} `{}` missing required field(s): {}",
                        entry.line,
                        entry.kind,
                        entry.key,
                        missing.join(", ")
                    ));
                }
                if !present.contains("booktitle") {
                    issues.push(format!(
                        "Line {}: BibTeX @{} `{}` missing `booktitle` field",
                        entry.line, entry.kind, entry.key
                    ));
                }
            }
            "book" => {
                if !present.contains("title") {
                    missing.push("title");
                }
                if !has_year_or_date {
                    missing.push("year");
                }
                if !present.contains("author") && !present.contains("editor") {
                    missing.push("author or editor");
                }
                if !missing.is_empty() {
                    issues.push(format!(
                        "Line {}: BibTeX @book `{}` missing required field(s): {}",
                        entry.line,
                        entry.key,
                        missing.join(", ")
                    ));
                }
            }
            "misc" | "techreport" | "phdthesis" => {
                if !present.contains("title") {
                    missing.push("title");
                }
                if !present.contains("author")
                    && !present.contains("howpublished")
                    && !present.contains("url")
                {
                    missing.push("author, howpublished, or url");
                }
                if !missing.is_empty() {
                    issues.push(format!(
                        "Line {}: BibTeX @{} `{}` missing required field(s): {}",
                        entry.line,
                        entry.kind,
                        entry.key,
                        missing.join(", ")
                    ));
                }
            }
            _ => {}
        }
    }

    issues
}

enum YamlQuoteCheck {
    Closed,
    Unclosed,
    TrailingGarbage,
}

fn is_yaml_block_scalar_indicator(raw_val: &str) -> bool {
    let mut trimmed = raw_val.trim_start();
    // Skip optional leading YAML `&anchor` and `!tag` / `!!str` tokens.
    for _ in 0..2 {
        if trimmed.starts_with('&') || trimmed.starts_with('!') {
            let token_end = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
            trimmed = trimmed[token_end..].trim_start();
        } else {
            break;
        }
    }
    let Some(rest) = trimmed
        .strip_prefix('|')
        .or_else(|| trimmed.strip_prefix('>'))
    else {
        return false;
    };
    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut saw_chomp = false;
    let mut saw_indent = false;
    while i < bytes.len() {
        match bytes[i] {
            b'-' | b'+' if !saw_chomp => {
                saw_chomp = true;
                i += 1;
            }
            b'1'..=b'9' if !saw_indent => {
                saw_indent = true;
                i += 1;
            }
            _ => break,
        }
    }
    let rem = rest[i..].trim_start();
    rem.is_empty() || (i < bytes.len() && bytes[i].is_ascii_whitespace() && rem.starts_with('#'))
}

fn split_yaml_mapping_value(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut i = 0;
    if bytes[0] == b'"' {
        i = 1;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i += 1;
                if i < bytes.len() {
                    i += s[i..].chars().next().map_or(1, char::len_utf8);
                }
                continue;
            }
            if bytes[i] == b'"' {
                i += 1;
                break;
            }
            i += s[i..].chars().next().map_or(1, char::len_utf8);
        }
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if bytes.get(i) == Some(&b':')
            && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t')
        {
            return Some(&s[i + 1..]);
        }
        return None;
    }
    if bytes[0] == b'\'' {
        i = 1;
        while i < bytes.len() {
            if bytes[i] == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                i += 1;
                break;
            }
            i += s[i..].chars().next().map_or(1, char::len_utf8);
        }
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if bytes.get(i) == Some(&b':')
            && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t')
        {
            return Some(&s[i + 1..]);
        }
        return None;
    }
    if bytes[0] == b'{' || bytes[0] == b'[' {
        return None;
    }
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' && i > 0 && (bytes[i - 1] == b' ' || bytes[i - 1] == b'\t') {
            return None;
        }
        if b == b':' && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t') {
            return Some(&s[i + 1..]);
        }
        i += s[i..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

fn extract_yaml_value_part(trimmed: &str) -> Option<&str> {
    if let Some(after_dash) = trimmed.strip_prefix("- ") {
        let after_dash = after_dash.trim_start();
        if is_yaml_block_scalar_indicator(after_dash) {
            return Some(after_dash);
        }
        return Some(split_yaml_mapping_value(after_dash).unwrap_or(after_dash));
    }
    if trimmed == "-" {
        return None;
    }
    split_yaml_mapping_value(trimmed)
}

fn check_yaml_quoted_line(val: &str, quote: u8) -> YamlQuoteCheck {
    let bytes = val.as_bytes();
    let mut i = 1;
    let mut close_pos = None;
    if quote == b'"' {
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i += 1;
                if i < bytes.len() {
                    i += val[i..].chars().next().map_or(1, char::len_utf8);
                }
                continue;
            }
            if bytes[i] == b'"' {
                close_pos = Some(i);
                break;
            }
            i += val[i..].chars().next().map_or(1, char::len_utf8);
        }
    } else {
        while i < bytes.len() {
            if bytes[i] == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                close_pos = Some(i);
                break;
            }
            i += val[i..].chars().next().map_or(1, char::len_utf8);
        }
    }
    let Some(end) = close_pos else {
        return YamlQuoteCheck::Unclosed;
    };
    let after = &val[end + 1..];
    let after_trimmed = after.trim_start();
    let valid_trailer = after_trimmed.is_empty()
        || (after_trimmed.starts_with('#') && after.len() > after_trimmed.len())
        || after_trimmed.starts_with(',')
        || after_trimmed == "}"
        || after_trimmed == "]";
    if !valid_trailer && after_trimmed.as_bytes().contains(&quote) {
        YamlQuoteCheck::TrailingGarbage
    } else {
        YamlQuoteCheck::Closed
    }
}

fn find_yaml_multiline_quote_close(
    lines: &[&str],
    start_idx: usize,
    key_indent: usize,
    quote: u8,
) -> Option<usize> {
    for (offset, &line) in lines[start_idx + 1..].iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let line_indent = line.bytes().take_while(|&b| b == b' ').count();
        if line_indent <= key_indent {
            return None;
        }
        let bytes = line.as_bytes();
        let mut i = line_indent;
        while i < bytes.len() {
            if quote == b'"' && bytes[i] == b'\\' {
                i += 1;
                if i < bytes.len() {
                    i += line[i..].chars().next().map_or(1, char::len_utf8);
                }
                continue;
            }
            if bytes[i] == quote {
                if quote == b'\'' && bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                let rest = &line[i + 1..];
                let rest_trimmed = rest.trim_start();
                if rest_trimmed.is_empty()
                    || (rest_trimmed.starts_with('#') && rest.len() > rest_trimmed.len())
                {
                    return Some(start_idx + 1 + offset);
                }
                return None;
            }
            i += line[i..].chars().next().map_or(1, char::len_utf8);
        }
    }
    None
}

fn inspect_yaml(content: &str) -> Vec<String> {
    let mut issues = Vec::new();
    let lines: Vec<&str> = content.lines().collect();
    let mut block_scalar_indent: Option<usize> = None;
    let mut skip_until_idx: usize = 0;

    for (idx, &raw_line) in lines.iter().enumerate() {
        if idx < skip_until_idx {
            continue;
        }
        let line_no = idx + 1;

        if let Some(parent_indent) = block_scalar_indent {
            if raw_line.bytes().all(|b| b == b' ' || b == b'\t') {
                continue;
            }
            let leading_spaces = raw_line.bytes().take_while(|&b| b == b' ').count();
            if leading_spaces > parent_indent {
                continue;
            }
            block_scalar_indent = None;
        }

        let ws_len = raw_line
            .bytes()
            .take_while(|&b| b == b' ' || b == b'\t')
            .count();
        let leading_ws = &raw_line[..ws_len];
        let trimmed = &raw_line[ws_len..];

        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if leading_ws.contains('\t') {
            issues.push(format!(
                "Line {line_no}: YAML forbids tab indentation (replace leading tabs with spaces)"
            ));
        }
        if trimmed == "---" || trimmed == "..." {
            continue;
        }

        let indent = leading_ws.bytes().take_while(|&b| b == b' ').count();
        let Some(raw_val) = extract_yaml_value_part(trimmed) else {
            continue;
        };
        if is_yaml_block_scalar_indicator(raw_val) {
            block_scalar_indent = Some(indent);
            continue;
        }

        let val = raw_val.trim_start();
        if val.starts_with('"') || val.starts_with('\'') {
            let quote = val.as_bytes()[0];
            match check_yaml_quoted_line(val, quote) {
                YamlQuoteCheck::Closed => {}
                YamlQuoteCheck::TrailingGarbage => {
                    let kind = if quote == b'"' { "double" } else { "single" };
                    issues.push(format!(
                        "Line {line_no}: unbalanced {kind} quote in YAML value"
                    ));
                }
                YamlQuoteCheck::Unclosed => {
                    if let Some(close_idx) =
                        find_yaml_multiline_quote_close(&lines, idx, indent, quote)
                    {
                        skip_until_idx = close_idx + 1;
                    } else {
                        let kind = if quote == b'"' { "double" } else { "single" };
                        issues.push(format!(
                            "Line {line_no}: unbalanced {kind} quote in YAML value"
                        ));
                    }
                }
            }
        }
    }

    issues
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TomlMultiline {
    None,
    Basic,
    Literal,
}

fn normalize_toml_table_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in raw.chars() {
        if in_double {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            out.push(ch);
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => {
                in_double = true;
                out.push(ch);
            }
            '\'' => {
                in_single = true;
                out.push(ch);
            }
            c if c.is_ascii_whitespace() => {}
            other => out.push(other),
        }
    }
    out
}

fn inspect_toml_header(
    trimmed: &str,
    line_no: usize,
    seen_tables: &mut HashMap<String, usize>,
    issues: &mut Vec<String>,
) {
    let (is_array, open_len, rest) = if let Some(r) = trimmed.strip_prefix("[[") {
        (true, 2usize, r)
    } else if let Some(r) = trimmed.strip_prefix('[') {
        (false, 1usize, r)
    } else {
        return;
    };
    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut close_idx = None;

    while i < bytes.len() {
        let b = bytes[i];
        if in_double {
            if b == b'\\' {
                i += 1;
                if i < bytes.len() {
                    i += rest[i..].chars().next().map_or(1, char::len_utf8);
                }
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
            i += rest[i..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += rest[i..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        match b {
            b'"' => {
                in_double = true;
                i += 1;
            }
            b'\'' => {
                in_single = true;
                i += 1;
            }
            b'#' => break,
            b']' => {
                if is_array {
                    if bytes.get(i + 1) == Some(&b']') {
                        close_idx = Some(i);
                    }
                    break;
                }
                close_idx = Some(i);
                break;
            }
            _ => {
                i += rest[i..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }

    let Some(end) = close_idx else {
        let kind = if is_array {
            "array-of-tables"
        } else {
            "section"
        };
        issues.push(format!(
            "Line {line_no}: unclosed TOML {kind} header `{trimmed}`"
        ));
        return;
    };

    let after = rest[end + open_len..].trim_start();
    if !after.is_empty() && !after.starts_with('#') {
        issues.push(format!(
            "Line {line_no}: unexpected trailing content after TOML header `{}`",
            &trimmed[..open_len + end + open_len]
        ));
    }

    let normalized = normalize_toml_table_name(&rest[..end]);
    if normalized.is_empty() {
        issues.push(format!("Line {line_no}: empty TOML section header"));
        return;
    }

    if is_array {
        let prefix = format!("{normalized}.");
        seen_tables.retain(|k, _| !k.starts_with(&prefix));
    } else if let Some(&prev) = seen_tables.get(&normalized) {
        issues.push(format!(
            "Line {line_no}: duplicate TOML section `[{normalized}]` (first defined at line {prev})"
        ));
    } else {
        seen_tables.insert(normalized, line_no);
    }
}

fn inspect_toml_body_line(
    line: &str,
    line_no: usize,
    multiline: &mut TomlMultiline,
    bracket_depth: &mut usize,
    issues: &mut Vec<String>,
) {
    let bytes = line.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        match *multiline {
            TomlMultiline::Basic => {
                if bytes[i] == b'\\' {
                    i += 1;
                    if i < bytes.len() {
                        i += line[i..].chars().next().map_or(1, char::len_utf8);
                    }
                    continue;
                }
                if line[i..].starts_with("\"\"\"") {
                    let run = bytes[i..].iter().take_while(|&&b| b == b'"').count();
                    i += run.min(5);
                    *multiline = TomlMultiline::None;
                    continue;
                }
                i += line[i..].chars().next().map_or(1, char::len_utf8);
            }
            TomlMultiline::Literal => {
                if line[i..].starts_with("'''") {
                    let run = bytes[i..].iter().take_while(|&&b| b == b'\'').count();
                    i += run.min(5);
                    *multiline = TomlMultiline::None;
                    continue;
                }
                i += line[i..].chars().next().map_or(1, char::len_utf8);
            }
            TomlMultiline::None => {
                let b = bytes[i];
                if b == b'#' {
                    break;
                }
                if line[i..].starts_with("\"\"\"") {
                    *multiline = TomlMultiline::Basic;
                    i += 3;
                    continue;
                }
                if line[i..].starts_with("'''") {
                    *multiline = TomlMultiline::Literal;
                    i += 3;
                    continue;
                }
                if b == b'\'' {
                    i += 1;
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == b'\'' {
                            i += 1;
                            closed = true;
                            break;
                        }
                        i += line[i..].chars().next().map_or(1, char::len_utf8);
                    }
                    if !closed {
                        issues.push(format!(
                            "Line {line_no}: unclosed single-quoted literal string in TOML"
                        ));
                    }
                    continue;
                }
                if b == b'"' {
                    i += 1;
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == b'\\' {
                            i += 1;
                            if i < bytes.len() {
                                i += line[i..].chars().next().map_or(1, char::len_utf8);
                            }
                            continue;
                        }
                        if bytes[i] == b'"' {
                            i += 1;
                            closed = true;
                            break;
                        }
                        i += line[i..].chars().next().map_or(1, char::len_utf8);
                    }
                    if !closed {
                        issues.push(format!(
                            "Line {line_no}: unclosed double-quoted string in TOML"
                        ));
                    }
                    continue;
                }
                if b == b'[' {
                    *bracket_depth += 1;
                    i += 1;
                } else if b == b']' {
                    *bracket_depth = bracket_depth.saturating_sub(1);
                    i += 1;
                } else {
                    i += line[i..].chars().next().map_or(1, char::len_utf8);
                }
            }
        }
    }
}

fn inspect_toml(content: &str) -> Vec<String> {
    let mut issues = Vec::new();
    let mut multiline = TomlMultiline::None;
    let mut bracket_depth: usize = 0;
    let mut seen_tables: HashMap<String, usize> = HashMap::new();

    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim_start();

        if multiline == TomlMultiline::None {
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if bracket_depth == 0 && trimmed.starts_with('[') {
                inspect_toml_header(trimmed, line_no, &mut seen_tables, &mut issues);
                continue;
            }
        }

        inspect_toml_body_line(
            line,
            line_no,
            &mut multiline,
            &mut bracket_depth,
            &mut issues,
        );
    }

    match multiline {
        TomlMultiline::Basic => {
            issues.push("Unclosed multiline basic string (`\"\"\"`) at end of TOML file".into());
        }
        TomlMultiline::Literal => {
            issues.push("Unclosed multiline literal string (`'''`) at end of TOML file".into());
        }
        TomlMultiline::None => {}
    }

    issues
}

fn is_tex_line_context(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("l.") else {
        return false;
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0 && (digits == rest.len() || rest.as_bytes()[digits].is_ascii_whitespace())
}

fn is_tex_file_line_error(line: &str) -> bool {
    let candidate = line.strip_prefix("error: ").unwrap_or(line);
    let Some(tex_idx) = candidate.find(".tex:") else {
        return false;
    };
    if tex_idx == 0
        || candidate[..tex_idx]
            .bytes()
            .any(|b| b.is_ascii_whitespace())
    {
        return false;
    }
    let after_colon = &candidate[tex_idx + 5..];
    let digits = after_colon.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0 && after_colon[digits..].starts_with(": ")
}

fn contains_file_not_found(line: &str) -> bool {
    let mut rest = line;
    while let Some(idx) = rest.find("File ") {
        let after = &rest[idx + 5..];
        if let Some(quoted) = after.strip_prefix('\'').or_else(|| after.strip_prefix('`')) {
            if let Some(end_q) = quoted.find('\'') {
                if end_q > 0 && quoted[end_q + 1..].starts_with(" not found") {
                    return true;
                }
            }
        }
        rest = after;
    }
    false
}

fn find_paired_tex_line_context(lines: &[&str], err_idx: usize) -> Option<String> {
    let end = (err_idx + 9).min(lines.len());
    for candidate in &lines[err_idx + 1..end] {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_tex_line_context(trimmed) {
            return Some(trimmed.to_string());
        }
        if (trimmed.starts_with("! ") && trimmed.len() > 2)
            || is_tex_file_line_error(trimmed)
            || trimmed.starts_with("LaTeX Warning:")
            || trimmed.starts_with("Package natbib Warning:")
            || trimmed.starts_with("Latexmk:")
        {
            break;
        }
    }
    None
}

fn match_latex_citation_or_ref_warning(lines: &[&str], idx: usize) -> Option<String> {
    let line = lines[idx].trim();
    let is_latex_warn = line.starts_with("LaTeX Warning:");
    let is_natbib_warn = line.starts_with("Package natbib Warning:");
    if !is_latex_warn && !is_natbib_warn {
        return None;
    }
    let relevant = if is_latex_warn {
        line.contains("Citation ") || line.contains("Reference ")
    } else {
        line.contains("Citation ")
    };
    if !relevant {
        return None;
    }
    if line.contains("undefined") {
        return Some(line.to_string());
    }
    if let Some(next) = lines.get(idx + 1) {
        let next_trimmed = next.trim();
        if !next_trimmed.is_empty() && next_trimmed.contains("undefined") {
            return Some(format!("{line} {next_trimmed}"));
        }
    }
    None
}

/// Extract high-signal academic LaTeX compilation failures and undefined
/// citation/reference warnings from `pdflatex` / `xelatex` / `lualatex` /
/// `latexmk` / `tectonic` / `bibtex` / `biber` output. Deduplicates entries
/// across multi-pass runs, ignores Pass-1 citation/reference warnings resolved
/// in later `latexmk` passes, and caps the summary at 15 concise lines.
pub fn extract_latex_log_errors(output: &str) -> Vec<String> {
    let lines: Vec<&str> = output.lines().collect();
    // In multi-pass `latexmk` output, Pass 1 naturally emits undefined
    // citation/reference warnings that disappear once bibtex/biber runs. Only
    // report those warnings from the final TeX engine pass.
    let warning_start_idx = lines
        .iter()
        .enumerate()
        .rev()
        .find_map(|(idx, line)| {
            let t = line.trim();
            (t.starts_with("Latexmk: Run number ")
                && (t.contains("pdflatex")
                    || t.contains("xelatex")
                    || t.contains("lualatex")
                    || t.contains("latex")))
            .then_some(idx)
        })
        .unwrap_or(0);

    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for (i, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let extracted = if (trimmed.starts_with("! ") && trimmed.len() > 2)
            || is_tex_file_line_error(trimmed)
        {
            Some(match find_paired_tex_line_context(&lines, i) {
                Some(ctx) => format!("{trimmed} ({ctx})"),
                None => trimmed.to_string(),
            })
        } else if i >= warning_start_idx {
            if let Some(warn) = match_latex_citation_or_ref_warning(&lines, i) {
                Some(warn)
            } else if contains_file_not_found(trimmed)
                || trimmed.starts_with("Warning--I didn't find a database entry")
                || trimmed.starts_with("ERROR - ")
            {
                Some(trimmed.to_string())
            } else {
                None
            }
        } else if contains_file_not_found(trimmed)
            || trimmed.starts_with("Warning--I didn't find a database entry")
            || trimmed.starts_with("ERROR - ")
        {
            Some(trimmed.to_string())
        } else {
            None
        };
        let Some(msg) = extracted else {
            continue;
        };
        if seen.insert(msg.clone()) {
            out.push(msg);
            if out.len() >= MAX_LATEX_LOG_ERRORS {
                break;
            }
        }
    }

    out
}

fn inspect_json(content: &str) -> Vec<String> {
    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(_) => Vec::new(),
        Err(e) => vec![format!(
            "Line {}, col {}: invalid JSON ({})",
            e.line(),
            e.column(),
            e
        )],
    }
}

/// Safe, non-executing Python syntax check using `ast.parse` with an 800ms timeout.
async fn inspect_python_ast(path: &Path) -> Vec<String> {
    if !path.is_file() {
        return Vec::new();
    }
    let mut cmd = tokio::process::Command::new("python3");
    cmd.args([
        "-I",
        "-c",
        "import ast, sys\ntry:\n    src = open(sys.argv[1], encoding='utf-8').read()\n    ast.parse(src, filename=sys.argv[1])\nexcept SyntaxError as e:\n    print(f'Line {e.lineno}: {e.msg}')\n    sys.exit(2)\n",
    ])
    .arg(path)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    agentero_core::process::hide_console_window_tokio(&mut cmd);
    let Ok(Ok(output)) = tokio::time::timeout(PY_AST_TIMEOUT, cmd.output()).await else {
        return Vec::new();
    };
    if output.status.code() == Some(2) {
        let msg = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !msg.is_empty() {
            return vec![format!("Python syntax error: {msg}")];
        }
    }
    Vec::new()
}

fn inspect_markdown(vault: Option<&Path>, content: &str) -> Vec<String> {
    let Some(vault) = vault else {
        return Vec::new();
    };
    let mut issues = Vec::new();

    // 1. Validate every `agentero://cite/…` URI in prose against the Vault.
    for uri in crate::agent::citations::extract_prose_citations(content) {
        let base = uri.split_once("#excerpt=").map_or(uri.as_str(), |(b, _)| b);
        if agentero_core::features::evidence::resolve_citation(vault, base).is_err() {
            issues.push(format!(
                "Invalid or stale citation URI `{uri}` (cannot be resolved in this Vault)"
            ));
        }
    }

    // 2. Check `[[wikilinks]]` outside code fences/spans against Vault files.
    let links = extract_wikilinks(content);
    if !links.is_empty() {
        let known = collect_vault_wiki_targets(vault);
        for (line_no, target) in links {
            let normalized = target.trim().to_ascii_lowercase();
            if !known.contains(&normalized) {
                issues.push(format!(
                    "Line {line_no}: unresolved wikilink `[[{target}]]` (no matching note or folder in Vault)"
                ));
            }
        }
    }
    issues
}

fn collect_vault_wiki_targets(vault: &Path) -> HashSet<String> {
    let mut targets = HashSet::new();
    let walker = walkdir::WalkDir::new(vault)
        .follow_links(false)
        .max_depth(5)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || !e.file_type().is_dir()
                || !is_skipped_walk_dir(&e.file_name().to_string_lossy())
        });
    for (visited, entry) in walker.flatten().enumerate() {
        if visited >= MAX_VAULT_WIKI_ENTRIES {
            break;
        }
        let Ok(rel) = entry.path().strip_prefix(vault) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() {
            continue;
        }
        let lower_rel = rel_str.to_ascii_lowercase();
        targets.insert(lower_rel.clone());
        if let Some(stem) = lower_rel.strip_suffix(".md") {
            targets.insert(stem.to_string());
        }
        if let Some(name) = entry.path().file_name().and_then(|n| n.to_str()) {
            let lower_name = name.to_ascii_lowercase();
            targets.insert(lower_name.clone());
            if let Some(stem) = lower_name.strip_suffix(".md") {
                targets.insert(stem.to_string());
            }
        }
    }
    targets
}

fn extract_wikilinks(markdown: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for (idx, line) in markdown.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        // Strip inline code spans on this line before scanning `[[...]]`.
        let mut clean = String::with_capacity(line.len());
        let mut in_tick = false;
        for ch in line.chars() {
            if ch == '`' {
                in_tick = !in_tick;
                continue;
            }
            if !in_tick {
                clean.push(ch);
            }
        }
        let mut rest = clean.as_str();
        while let Some(open) = rest.find("[[") {
            let after = &rest[open + 2..];
            let Some(close) = after.find("]]") else {
                break;
            };
            let raw = &after[..close];
            let target = raw
                .split('|')
                .next()
                .unwrap_or("")
                .split('#')
                .next()
                .unwrap_or("")
                .trim();
            if !target.is_empty() {
                out.push((idx + 1, target.to_string()));
            }
            rest = &after[close + 2..];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tex_diagnostics_catch_undefined_cite_ref_and_unclosed_env() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("refs.bib"),
            "@article{he2022mae,\n  title={Masked Autoencoders}\n}\n",
        )
        .unwrap();
        let tex_path = dir.path().join("paper.tex");
        let tex = r"\begin{document}
See \cite{he2022mae,fake2026} and Section~\ref{sec:missing}.
\section{Intro}\label{sec:intro}
Refer to \ref{sec:intro}.
\begin{equation}
E = mc^2
\end{document}
";
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let diag = inspect_written_file(&ctx, &tex_path, tex)
            .await
            .expect("diagnostics");
        assert!(diag.contains("fake2026"), "{diag}");
        assert!(!diag.contains("he2022mae"), "{diag}");
        assert!(diag.contains("sec:missing"), "{diag}");
        assert!(!diag.contains("sec:intro"), "{diag}");
        assert!(
            diag.contains("mismatched") || diag.contains("unclosed"),
            "{diag}"
        );
    }

    #[tokio::test]
    async fn multi_file_tex_resolves_root_labels_bib_graphics_and_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let paper = dir.path().join("paper");
        std::fs::create_dir_all(paper.join("sections")).unwrap();
        std::fs::create_dir_all(paper.join("figures")).unwrap();
        std::fs::write(
            paper.join("main.tex"),
            "\\documentclass{article}\n\\graphicspath{{figures/}}\n\\begin{document}\n\\label{sec:intro}\n\\input{sections/method}\n\\end{document}\n",
        )
        .unwrap();
        std::fs::write(
            paper.join("refs.bib"),
            "@inproceedings{vaswani2017,\n  title={Attention Is All You Need}\n}\n",
        )
        .unwrap();
        std::fs::write(paper.join("figures/arch.pdf"), b"%PDF-1.4").unwrap();

        let method_path = paper.join("sections/method.tex");
        let method = r"\section{Method}\label{sec:method}
As shown in \cref{sec:intro} and \citep{vaswani2017}, Figure~\ref{fig:arch}:
\includegraphics[width=\linewidth]{arch}
\includegraphics{missing_plot}
\label{sec:intro}
";
        std::fs::write(&method_path, method).unwrap();

        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let diag = inspect_written_file(&ctx, &method_path, method)
            .await
            .expect("diagnostics");
        // Cross-file `\cref{sec:intro}`, `\citep{vaswani2017}`, and `arch` (via graphicspath + implicit .pdf) have ZERO false positives!
        assert!(!diag.contains("undefined BibTeX"), "{diag}");
        assert!(
            !diag.contains("undefined LaTeX reference `sec:intro`"),
            "{diag}"
        );
        assert!(!diag.contains("missing figure file `arch`"), "{diag}");
        // Genuine issues ARE caught!
        assert!(
            diag.contains("missing figure file `missing_plot`"),
            "{diag}"
        );
        assert!(diag.contains("duplicate LaTeX label `sec:intro`"), "{diag}");
    }

    #[tokio::test]
    async fn bib_and_json_diagnostics_catch_syntax_and_duplicate_keys() {
        let dir = tempfile::tempdir().unwrap();
        let bib_path = dir.path().join("refs.bib");
        let bib = "@article{k1, title={A}}\n@article{k1, title={B}\n";
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let diag = inspect_written_file(&ctx, &bib_path, bib)
            .await
            .expect("diagnostics");
        assert!(diag.contains("duplicate BibTeX key `k1`"), "{diag}");
        assert!(diag.contains("unclosed `{`"), "{diag}");

        let json_path = dir.path().join("config.json");
        let bad_json = "{\n  \"lr\": 1e-4,\n}\n";
        let jdiag = inspect_written_file(&ctx, &json_path, bad_json)
            .await
            .expect("json diag");
        assert!(jdiag.contains("invalid JSON"), "{jdiag}");
    }

    #[tokio::test]
    async fn markdown_diagnostics_check_vault_wikilinks_and_citations() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".agentero")).unwrap();
        std::fs::write(dir.path().join("existing.md"), "# Ok\n").unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), Some(dir.path().to_path_buf()));
        let md = "Link [[existing]] is ok, [[ghost-note]] is broken, and [bad](agentero://cite/fake/abc).\n";
        let diag = inspect_written_file(&ctx, &dir.path().join("draft.md"), md)
            .await
            .expect("diag");
        assert!(!diag.contains("existing"), "{diag}");
        assert!(diag.contains("ghost-note"), "{diag}");
        assert!(diag.contains("agentero://cite/fake/abc"), "{diag}");
    }

    #[tokio::test]
    async fn bib_diagnostics_check_required_fields_empty_values_and_unescaped_amp() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        // Clean BibTeX with @string/@preamble/@comment, escaped `\&`, and `&` in URLs/DOIs.
        let clean_bib = r#"
@string{neurips = {NeurIPS}}
@preamble{"\newcommand{\noop}[1]{}"}
@comment{
  @article{ignored_comment_entry, title = {Missing Everything}}
}
@article{he2022,
  Title = {Masked Autoencoders: {R\&D} Scaling},
  Author = {He, Kaiming and Chen, Xinlei},
  JournalTitle = {IEEE TPAMI},
  Year = 2022,
  url = {https://example.org/paper?id=1&v=2},
  doi = {10.1109/TPAMI&2022}
}
@book{bishop2006,
  title = {Pattern Recognition and Machine Learning},
  editor = {Bishop, Christopher M.},
  year = {2006}
}
@misc{pytorch2024,
  title = {PyTorch Framework},
  url = {https://pytorch.org/?a=1&b=2}
}
"#;
        let clean_path = dir.path().join("clean.bib");
        assert!(
            inspect_written_file(&ctx, &clean_path, clean_bib)
                .await
                .is_none(),
            "clean BibTeX should have zero diagnostics"
        );

        // Problematic BibTeX exercising required fields, empty values, and unescaped `&`.
        let bad_bib = r#"@article{art_incomplete,
  title = {Sparse Attention}
}
@inproceedings{conf_bad,
  title = {Vision & Language Pretraining},
  author = {Doe, Jane},
  year = {2025}
}
@book{book_missing,
  title = {Statistical Learning}
}
@misc{misc_empty,
  title = {},
  author = "",
  url = {https://example.com/search?q=ml&page=2}
}
@inproceedings{conf_escaped_ok,
  title = {R\&D for Foundation Models},
  author = {Smith, Alex},
  booktitle = {ICML \& NeurIPS Workshop},
  year = {2025},
  url = {https://proceedings.mlr.press/v1?a=1&b=2}
}
@incollection{incoll_bad_amp,
  title = {Survey Chapter},
  author = {Lin, Wei},
  booktitle = {Handbook of Vision & Robotics},
  year = {2024}
}
@techreport{tr_missing_source,
  title = {Internal Benchmark Report}
}
"#;
        let bad_path = dir.path().join("refs.bib");
        let diag = inspect_written_file(&ctx, &bad_path, bad_bib)
            .await
            .expect("bib diagnostics");
        assert!(
            diag.contains("art_incomplete")
                && diag.contains("author")
                && diag.contains("year")
                && diag.contains("journal"),
            "{diag}"
        );
        assert!(
            diag.contains("conf_bad") && diag.contains("booktitle"),
            "{diag}"
        );
        assert!(
            diag.contains("conf_bad") && diag.contains("unescaped `&` in `title`"),
            "{diag}"
        );
        assert!(
            diag.contains("book_missing")
                && diag.contains("year")
                && diag.contains("author or editor"),
            "{diag}"
        );
        assert!(
            diag.contains("misc_empty") && diag.contains("empty `title`"),
            "{diag}"
        );
        assert!(
            diag.contains("misc_empty") && diag.contains("empty `author`"),
            "{diag}"
        );
        assert!(
            diag.contains("incoll_bad_amp") && diag.contains("unescaped `&` in `booktitle`"),
            "{diag}"
        );
        assert!(
            diag.contains("tr_missing_source") && diag.contains("author, howpublished, or url"),
            "{diag}"
        );
        assert!(!diag.contains("in `url`"), "{diag}");
        assert!(!diag.contains("conf_escaped_ok"), "{diag}");
    }

    #[tokio::test]
    async fn yaml_diagnostics_catch_tabs_and_unbalanced_quotes_without_false_positives() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        let clean_yaml = concat!(
            "defaults:\n",
            "  - model: resnet50\n",
            "trainer:\n",
            "  lr: ${optimizer.lr}\n",
            "  note: Don't normalize target labels\n",
            "  title: \"Attention \\\"Is\\\" All You Need\" # comment with '\n",
            "  author: 'O''Connor, Jane'\n",
            "  description: \"This is a valid\n",
            "    multiline double-quoted string\"\n",
            "  script: |\n",
            "    echo \"unclosed quote inside literal block\n",
            "    \tindented_tab_inside_literal_block\n",
            "  folded: >-\n",
            "    Don't flag \"quotes inside folded block\n",
            "    continued cleanly\n",
        );
        assert!(
            inspect_written_file(&ctx, &dir.path().join("train.yaml"), clean_yaml)
                .await
                .is_none(),
            "valid YAML should have zero diagnostics"
        );

        let bad_yaml = concat!(
            "trainer:\n",
            "\tmax_epochs: 100\n",
            "  \tbatch_size: 32\n",
            "  name: \"resnet50_ablation\n",
            "  tag: 'v1_experiment\n",
            "  seed: 42\n",
        );
        let diag = inspect_written_file(&ctx, &dir.path().join("exp.yml"), bad_yaml)
            .await
            .expect("yaml diagnostics");
        assert!(
            diag.contains("Line 2: YAML forbids tab indentation"),
            "{diag}"
        );
        assert!(
            diag.contains("Line 3: YAML forbids tab indentation"),
            "{diag}"
        );
        assert!(diag.contains("Line 4: unbalanced double quote"), "{diag}");
        assert!(diag.contains("Line 5: unbalanced single quote"), "{diag}");
    }

    #[tokio::test]
    async fn toml_diagnostics_catch_unclosed_headers_duplicates_and_unclosed_strings() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        let clean_toml = r#"[package]
name = "exp-runner" # comment with "unclosed and [broken
pattern = 'literal with "double" quotes'
prompt = """
[not_a_section]
line with stray " quote
"""
raw = '''
[also_not_a_section]
'''
grid = [
  [1, 2],
  [3, 4],
]

[[experiments]]
name = "baseline"

[experiments.hyperparams]
lr = 0.001

[[experiments]]
name = "ablation"

[experiments.hyperparams]
lr = 0.0005
"#;
        assert!(
            inspect_written_file(&ctx, &dir.path().join("clean.toml"), clean_toml)
                .await
                .is_none(),
            "valid TOML should have zero diagnostics"
        );

        let bad_toml = r#"[model]
arch = "vit_base"

[training
epochs = 50
name = "unclosed_run_name

[model]
arch = "resnet50"

[[runs]]
id = 1

[[runs]]
id = 2
"#;
        let diag = inspect_written_file(&ctx, &dir.path().join("config.toml"), bad_toml)
            .await
            .expect("toml diagnostics");
        assert!(
            diag.contains("Line 4: unclosed TOML section header `[training`"),
            "{diag}"
        );
        assert!(
            diag.contains("Line 6: unclosed double-quoted string in TOML"),
            "{diag}"
        );
        assert!(
            diag.contains("Line 8: duplicate TOML section `[model]` (first defined at line 1)"),
            "{diag}"
        );
        assert!(!diag.contains("runs"), "{diag}");
    }

    #[test]
    fn extract_latex_log_errors_parses_pdflatex_and_latexmk_output() {
        // Single-pass pdflatex output extracts fatal errors, wrapped citation/ref
        // warnings, natbib warnings, and missing files.
        let single_pass = r#"This is pdfTeX, Version 3.141592653-2.6-1.40.25 (TeX Live 2023)
(./main.tex
! Undefined control sequence.
l.42 \badmacro
              {arg}
! Misplaced alignment tab character &.
<argument> Attention &
                       Transformers
l.55 \title{Attention & Transformers}

LaTeX Warning: Citation `vaswani2017' on page 2 undefined on input line 60.

LaTeX Warning: Reference `sec:ablation' on page 3 undefined on input line 78.

Package natbib Warning: Citation `smith2024' on page 4 undefined on input line 91.

LaTeX Warning: Citation `long_wrapped_key_2025' on page 5
undefined on input line 99.

! LaTeX Error: File `figures/missing_curve.pdf' not found.

See the LaTeX manual or LaTeX Companion for explanation.
Type  H <return>  for immediate help.
 ...

l.105 \includegraphics{figures/missing_curve.pdf}

Package pdftex.def Error: File 'figures/extra.png' not found: using draft setting.
"#;
        let errors = extract_latex_log_errors(single_pass);
        assert_eq!(errors.len(), 8, "{errors:#?}");
        assert_eq!(errors[0], "! Undefined control sequence. (l.42 \\badmacro)");
        assert_eq!(
            errors[1],
            "! Misplaced alignment tab character &. (l.55 \\title{Attention & Transformers})"
        );
        assert!(errors[2].contains("Citation `vaswani2017'") && errors[2].contains("undefined"));
        assert!(errors[3].contains("Reference `sec:ablation'") && errors[3].contains("undefined"));
        assert!(
            errors[4].contains("Package natbib Warning: Citation `smith2024'")
                && errors[4].contains("undefined")
        );
        assert!(
            errors[5].contains("long_wrapped_key_2025") && errors[5].contains("undefined"),
            "{}",
            errors[5]
        );
        assert!(
            errors[6].contains("figures/missing_curve.pdf") && errors[6].contains("l.105"),
            "{}",
            errors[6]
        );
        assert!(errors[7].contains("figures/extra.png"), "{}", errors[7]);

        // Multi-pass `latexmk`: Pass-1 citation/ref warnings resolved in Pass 2 are
        // suppressed, while persistent Pass-2 warnings, fatal errors, and bibtex/biber
        // errors are reported.
        let multi_pass = r#"Latexmk: Run number 1 of rule 'pdflatex'
LaTeX Warning: Citation `resolved_after_bibtex' on page 1 undefined on input line 10.
LaTeX Warning: Reference `sec:resolved' on page 2 undefined on input line 20.
Latexmk: Run number 1 of rule 'bibtex main'
Warning--I didn't find a database entry for "vaswani2017"
Latexmk: Run number 2 of rule 'pdflatex'
LaTeX Warning: Citation `vaswani2017' on page 2 undefined on input line 60.
"#;
        let mp_errors = extract_latex_log_errors(multi_pass);
        assert_eq!(mp_errors.len(), 2, "{mp_errors:#?}");
        assert!(mp_errors[0].contains("Warning--I didn't find a database entry"));
        assert!(mp_errors[1].contains("vaswani2017"));
        assert!(mp_errors
            .iter()
            .all(|e| !e.contains("resolved_after_bibtex")));
        assert!(mp_errors.iter().all(|e| !e.contains("sec:resolved")));

        // Also handles `-file-line-error` / `tectonic` style diagnostics.
        let fl_log = "./sections/method.tex:18: Undefined control sequence.\nl.18 \\unknowncmd\n";
        let fl_errors = extract_latex_log_errors(fl_log);
        assert_eq!(
            fl_errors,
            vec!["./sections/method.tex:18: Undefined control sequence. (l.18 \\unknowncmd)"]
        );

        // Verify cap at 15 distinct entries.
        let many: String = (1..=25)
            .map(|n| format!("! Error number {n}.\nl.{n} \\cmd{n}\n"))
            .collect();
        let capped = extract_latex_log_errors(&many);
        assert_eq!(capped.len(), 15);
        assert_eq!(capped[0], "! Error number 1. (l.1 \\cmd1)");
        assert_eq!(capped[14], "! Error number 15. (l.15 \\cmd15)");

        // Clean compilation log returns empty.
        let clean = "This is pdfTeX\nOutput written on main.pdf (8 pages, 210432 bytes).\n";
        assert!(extract_latex_log_errors(clean).is_empty());
    }
}
