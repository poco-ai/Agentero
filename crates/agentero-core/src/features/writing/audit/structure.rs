//! Local bibliography hygiene and lossless BibTeX entry patching.
//!
//! Scans `.tex` and `.bib` files for:
//! - `missing-key` (`error`): `\cite{key}` with no matching bibliography entry.
//! - `duplicate-key` (`warning`): the same key defined more than once, even
//!   across separate `.bib` files.
//! - `unused-entry` (`info`): `.bib` entry never cited (nor `\nocite`d) by the
//!   manuscript (skipped for standalone `.bib` files or when `\nocite{*}` is used).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use serde::Serialize;

use crate::error::AppError;
use crate::features::paper::analyze::refs::Citation;

use super::source::{blank_comments, blank_span, line_at, AuditProject};

/// One local bibliography hygiene issue (no network needed).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StructureFinding {
    /// `"missing-key"` | `"duplicate-key"` | `"unused-entry"`.
    pub kind: String,
    /// `"error"` | `"warning"` | `"info"`.
    pub severity: String,
    pub key: String,
    /// Vault-relative path of the `.tex` or `.bib` file holding the site.
    pub path: String,
    /// 1-based line number.
    pub line: usize,
    pub message: String,
}

/// Location of a bibliography entry in its `.bib` file, for jump-to-source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BibEntrySite {
    pub key: String,
    pub path: String,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct ScannedBibEntry {
    pub key: String,
    /// Byte offset of `@`.
    pub start: usize,
    /// Byte offset immediately after the closing `}` or `)`.
    pub end: usize,
    /// Byte offset immediately after the comma following the key (start of fields).
    pub fields_start: usize,
    /// Closing delimiter (`b'}'` or `b')'`).
    pub closer: u8,
    /// 1-based line number of `@`.
    pub line: usize,
}

/// Brace- and quote-aware BibTeX entry scanner with full parity with `bib::parse`:
/// handles both `{...}` and `(...)` entries, skips `@comment`/`@preamble`/`@string`
/// balanced bodies, and respects `"..."` strings and `\`-escaped delimiters.
pub(crate) fn scan_bib_entries(input: &str) -> Vec<ScannedBibEntry> {
    let bytes = input.as_bytes();
    let mut entries = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'@' {
            i += 1;
            continue;
        }
        let at_pos = i;
        i += 1;
        let kind_start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let kind = input[kind_start..i].to_ascii_lowercase();
        if kind.is_empty() {
            continue;
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'{' && bytes[i] != b'(') {
            continue;
        }
        let opener = bytes[i];
        let closer = if opener == b'{' { b'}' } else { b')' };
        let body_start = i + 1;
        let close_pos = find_entry_close(input, body_start, opener, closer);
        let entry_end = if close_pos < bytes.len() {
            close_pos + 1
        } else {
            bytes.len()
        };
        if matches!(kind.as_str(), "comment" | "preamble" | "string") {
            i = entry_end;
            continue;
        }
        // Extract entry key up to first `,` or closer.
        let mut k = body_start;
        while k < close_pos && bytes[k] != b',' {
            k += 1;
        }
        let key = input[body_start..k].trim().to_string();
        let fields_start = if k < close_pos && bytes[k] == b',' {
            k + 1
        } else {
            k
        };
        if !key.is_empty() {
            entries.push(ScannedBibEntry {
                key,
                start: at_pos,
                end: entry_end,
                fields_start,
                closer,
                line: line_at(input, at_pos),
            });
        }
        i = entry_end;
    }
    entries
}

/// Find the byte offset of the matching entry closer (`}` or `)`) starting right
/// after the opening delimiter, honoring nested braces, `"..."` strings, and
/// backslash escapes.
fn find_entry_close(input: &str, start: usize, opener: u8, closer: u8) -> usize {
    let mut depth = 1usize;
    let mut brace_depth = usize::from(opener == b'{');
    let mut in_quote = false;
    let mut chars = input[start..].char_indices();
    while let Some((offset, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
            continue;
        }
        if ch == '"' && brace_depth == usize::from(opener == b'{') {
            in_quote = !in_quote;
            continue;
        }
        if in_quote {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                brace_depth = brace_depth.saturating_sub(1);
            }
            continue;
        }
        if ch == '{' {
            brace_depth += 1;
            if opener == b'{' {
                depth += 1;
            }
        } else if ch == '}' {
            brace_depth = brace_depth.saturating_sub(1);
            if closer == b'}' {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return start + offset;
                }
            }
        } else if opener == b'(' {
            if ch == '(' && brace_depth == 0 {
                depth += 1;
            } else if ch == ')' && brace_depth == 0 {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return start + offset;
                }
            }
        }
    }
    input.len()
}

/// First `.bib` occurrence of every bibliography key, for card jump-to-source.
pub fn entry_sites(project: &AuditProject) -> Vec<BibEntrySite> {
    let mut sites = Vec::new();
    let mut seen = HashSet::new();
    for file in &project.bib {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let rel = project.rel(file);
        for entry in scan_bib_entries(&text) {
            if seen.insert(entry.key.to_ascii_lowercase()) {
                sites.push(BibEntrySite {
                    key: entry.key,
                    path: rel.clone(),
                    line: entry.line,
                });
            }
        }
    }
    sites
}

/// First `.bib` file declaring `key` (case-insensitive).
pub fn bib_file_for<'a>(project: &'a AuditProject, key: &str) -> Option<&'a PathBuf> {
    let needle = key.to_ascii_lowercase();
    for file in &project.bib {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        if scan_bib_entries(&text)
            .into_iter()
            .any(|e| e.key.to_ascii_lowercase() == needle)
        {
            return Some(file);
        }
    }
    None
}

/// Exact byte range `(start, end)` of the first BibTeX entry matching `key`.
pub fn entry_span(text: &str, key: &str) -> Option<(usize, usize)> {
    let needle = key.to_ascii_lowercase();
    scan_bib_entries(text)
        .into_iter()
        .find(|e| e.key.to_ascii_lowercase() == needle)
        .map(|e| (e.start, e.end))
}

#[derive(Debug, Clone)]
struct RawBibField {
    name: String,
    raw: String,
}

/// Parse raw `name = value` field assignments inside a single scanned entry so
/// [`merge_bib_entry`] can preserve user-authored fields verbatim.
fn parse_raw_fields(input: &str, entry: &ScannedBibEntry) -> Vec<RawBibField> {
    let close_pos = entry.end.saturating_sub(1);
    if entry.fields_start >= close_pos {
        return Vec::new();
    }
    let bytes = input.as_bytes();
    let mut fields = Vec::new();
    let mut i = entry.fields_start;
    while i < close_pos {
        while i < close_pos && (bytes[i].is_ascii_whitespace() || bytes[i] == b',') {
            i += 1;
        }
        if i >= close_pos {
            break;
        }
        let field_start = i;
        let name_start = i;
        while i < close_pos && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        if i >= close_pos || bytes[i] != b'=' {
            while i < close_pos && bytes[i] != b',' {
                i += 1;
            }
            continue;
        }
        let name = input[name_start..i].trim().to_ascii_lowercase();
        i += 1; // skip '='
                // Advance to end of this field's value (unquoted/depth-0 `,` or close_pos).
        let mut brace_depth = 0usize;
        let mut in_quote = false;
        while i < close_pos {
            let b = bytes[i];
            if b == b'\\' {
                let ch_len = input[i + 1..].chars().next().map_or(0, char::len_utf8);
                i = (i + 1 + ch_len).min(close_pos);
                continue;
            }
            if b == b'"' && brace_depth == 0 {
                in_quote = !in_quote;
                i += 1;
                continue;
            }
            if b == b'{' {
                brace_depth += 1;
                i += 1;
                continue;
            }
            if b == b'}' {
                brace_depth = brace_depth.saturating_sub(1);
                i += 1;
                continue;
            }
            if !in_quote && brace_depth == 0 && b == b',' {
                break;
            }
            let ch_len = input[i..].chars().next().map_or(1, char::len_utf8);
            i += ch_len;
        }
        let raw = input[field_start..i].trim().trim_end_matches(',').trim();
        if !name.is_empty() && !raw.is_empty() {
            fields.push(RawBibField {
                name,
                raw: raw.to_string(),
            });
        }
        if i < close_pos && bytes[i] == b',' {
            i += 1;
        }
    }
    fields
}

/// Strictly validate `replacement` as a single self-contained BibTeX entry
/// keeping `expected_key`, preserve any extra user-authored fields from
/// `existing` (`pages`, `volume`, `number`, `month`, `note`, etc.), and match
/// `existing`'s line-ending convention (`\r\n` vs `\n`).
pub(crate) fn merge_bib_entry(
    existing: &str,
    replacement: &str,
    expected_key: &str,
) -> Result<String, AppError> {
    let trimmed = replacement.trim();
    let scanned = scan_bib_entries(trimmed);
    let [rep] = scanned.as_slice() else {
        return Err(AppError::message(
            "the correction must be exactly one bibliography entry",
        ));
    };
    if rep.start != 0 || rep.end != trimmed.len() {
        return Err(AppError::message(
            "the correction must not contain text outside the single bibliography entry",
        ));
    }
    if !rep.key.eq_ignore_ascii_case(expected_key) {
        return Err(AppError::message(
            "the correction must keep the original bibliography key",
        ));
    }

    let rep_fields = parse_raw_fields(trimmed, rep);
    let rep_names: HashSet<String> = rep_fields.iter().map(|f| f.name.clone()).collect();
    let rep_sets_venue = rep_names.contains("journal")
        || rep_names.contains("booktitle")
        || rep_names.contains("journaltitle");
    let rep_sets_year = rep_names.contains("year") || rep_names.contains("date");

    // Preserve any extra user-authored fields from the original entry that the
    // corrected record does not replace (e.g., pages, volume, number, note,
    // month, publisher, keywords, local annotations).
    let extra_fields: Vec<RawBibField> = scan_bib_entries(existing)
        .first()
        .map(|orig| {
            parse_raw_fields(existing, orig)
                .into_iter()
                .filter(|f| {
                    if rep_names.contains(&f.name) {
                        return false;
                    }
                    if rep_sets_venue
                        && matches!(f.name.as_str(), "journal" | "booktitle" | "journaltitle")
                    {
                        return false;
                    }
                    if rep_sets_year && matches!(f.name.as_str(), "year" | "date") {
                        return false;
                    }
                    true
                })
                .collect()
        })
        .unwrap_or_default();

    let merged = if extra_fields.is_empty() {
        trimmed.to_string()
    } else {
        let close_idx = rep.end - 1;
        let closer_ch = rep.closer as char;
        let head = trimmed[..close_idx].trim_end();
        let needs_comma = !head.ends_with(',') && !head.ends_with('{') && !head.ends_with('(');
        let mut out = String::with_capacity(trimmed.len() + 128);
        out.push_str(head);
        if needs_comma {
            out.push(',');
        }
        out.push('\n');
        for (idx, field) in extra_fields.iter().enumerate() {
            out.push_str("  ");
            out.push_str(&field.raw);
            if idx + 1 < extra_fields.len() {
                out.push(',');
            }
            out.push('\n');
        }
        out.push(closer_ch);
        out
    };

    if existing.contains("\r\n") {
        Ok(merged.replace("\r\n", "\n").replace('\n', "\r\n"))
    } else {
        Ok(merged.replace("\r\n", "\n"))
    }
}

/// Run local bibliography hygiene across `project`.
pub fn scan(project: &AuditProject, citations: &[Citation]) -> Vec<StructureFinding> {
    let mut findings = Vec::new();

    // 1. Cross-file duplicate keys across all `.bib` files.
    let mut first_def: HashMap<String, (String, usize)> = HashMap::new();
    let mut defined_keys: HashSet<String> = HashSet::new();
    for file in &project.bib {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let rel = project.rel(file);
        for entry in scan_bib_entries(&text) {
            let lower = entry.key.to_ascii_lowercase();
            defined_keys.insert(lower.clone());
            if let Some((first_path, first_line)) = first_def.get(&lower) {
                let message = if first_path == &rel {
                    format!(
                        "Duplicate key `{}` (first defined on line {first_line})",
                        entry.key
                    )
                } else {
                    format!(
                        "Duplicate key `{}` (first defined in {first_path}:{first_line})",
                        entry.key
                    )
                };
                findings.push(StructureFinding {
                    kind: "duplicate-key".into(),
                    severity: "warning".into(),
                    key: entry.key,
                    path: rel.clone(),
                    line: entry.line,
                    message,
                });
            } else {
                first_def.insert(lower, (rel.clone(), entry.line));
            }
        }
    }

    // Standalone `.bib` has no `.tex` manuscript to compare cite keys against.
    if project.standalone_bib {
        return findings;
    }

    // Include inline `\bibitem` keys as defined when no `.bib` files are used.
    for c in citations {
        if let Some(k) = c.raw_key.as_deref() {
            defined_keys.insert(k.to_ascii_lowercase());
        }
    }

    // 2. Scan manuscript `.tex` files for cited keys & `\nocite{...}`.
    let mut cited_keys: HashSet<String> = HashSet::new();
    let mut nocite_all = false;
    let mut missing_seen: HashSet<(String, usize, String)> = HashSet::new();

    for file in &project.tex {
        let Ok(raw) = fs::read_to_string(file) else {
            continue;
        };
        let cleaned = clean_tex_for_structure(&raw);
        let rel = project.rel(file);

        for occ in find_cite_commands(&cleaned) {
            let line = line_at(&raw, occ.at);
            for key in occ.keys {
                let lower = key.to_ascii_lowercase();
                cited_keys.insert(lower.clone());
                if !defined_keys.contains(&lower) && missing_seen.insert((rel.clone(), line, lower))
                {
                    findings.push(StructureFinding {
                        kind: "missing-key".into(),
                        severity: "error".into(),
                        key: key.clone(),
                        path: rel.clone(),
                        line,
                        message: format!("Citation key `{key}` is not defined in the bibliography"),
                    });
                }
            }
        }

        for nocite in find_nocite_keys(&cleaned) {
            if nocite == "*" {
                nocite_all = true;
            } else {
                cited_keys.insert(nocite.to_ascii_lowercase());
            }
        }
    }

    // 3. Flag `.bib` entries never cited or `\nocite`d (unless `\nocite{*}`).
    if !nocite_all {
        let mut seen_unused: HashSet<String> = HashSet::new();
        for file in &project.bib {
            let Ok(text) = fs::read_to_string(file) else {
                continue;
            };
            let rel = project.rel(file);
            for entry in scan_bib_entries(&text) {
                let lower = entry.key.to_ascii_lowercase();
                if !cited_keys.contains(&lower) && seen_unused.insert(lower) {
                    findings.push(StructureFinding {
                        kind: "unused-entry".into(),
                        severity: "info".into(),
                        key: entry.key.clone(),
                        path: rel.clone(),
                        line: entry.line,
                        message: format!("Bibliography entry `{}` is never cited", entry.key),
                    });
                }
            }
        }
    }

    findings
}

/// Blank comments, preamble macros before `\begin{document}`, verbatim/comment
/// blocks, and inline `thebibliography` while keeping exact byte offsets so
/// `line_at(&raw, occ.at)` stays accurate.
fn clean_tex_for_structure(raw: &str) -> String {
    let mut text = blank_comments(raw);
    // Strip preamble macros (e.g. `\newcommand{\mycite}[1]{\cite{#1}}`) when
    // `\begin{document}` is present in this file.
    if let Some(doc_pos) = text.find("\\begin{document}") {
        let end = doc_pos + "\\begin{document}".len();
        let mut out = String::with_capacity(text.len());
        blank_span(&mut out, &text[..end]);
        out.push_str(&text[end..]);
        text = out;
    }
    // Truncate inline `\begin{thebibliography}` (comments already blanked).
    if let Some(pos) = text.find("\\begin{thebibliography}") {
        let mut out = String::with_capacity(text.len());
        out.push_str(&text[..pos]);
        blank_span(&mut out, &text[pos..]);
        text = out;
    }
    blank_tex_environments(
        &text,
        &["verbatim", "verbatim*", "lstlisting", "minted", "comment"],
    )
}

/// Cite commands whose `{…}` holds bibliography keys (standard LaTeX, natbib,
/// and BibLaTeX including capitalized and plural multi-cite variants).
const CITE_COMMANDS: &[&str] = &[
    "citeyearpar",
    "citeauthor",
    "Citeauthor",
    "parencites",
    "Parencites",
    "textcites",
    "Textcites",
    "autocites",
    "Autocites",
    "footcites",
    "Footcites",
    "supercite",
    "smartcite",
    "parencite",
    "Parencite",
    "citeonline",
    "citetitle",
    "textcite",
    "Textcite",
    "autocite",
    "Autocite",
    "fullcite",
    "Fullcite",
    "footcite",
    "Footcite",
    "citeyear",
    "Citeyear",
    "citenum",
    "citealt",
    "Citealt",
    "citealp",
    "Citealp",
    "citen",
    "citep",
    "Citep",
    "citet",
    "Citet",
    "cites",
    "Cites",
    "cite",
    "Cite",
];

fn is_multi_cite_command(cmd: &str) -> bool {
    matches!(
        cmd,
        "cites"
            | "Cites"
            | "parencites"
            | "Parencites"
            | "textcites"
            | "Textcites"
            | "autocites"
            | "Autocites"
            | "footcites"
            | "Footcites"
    )
}

fn blank_tex_environments(text: &str, envs: &[&str]) -> String {
    let mut current = text.to_string();
    for env in envs {
        let begin_pat = format!("\\begin{{{env}}}");
        let end_pat = format!("\\end{{{env}}}");
        let mut search_from = 0usize;
        while let Some(rel_start) = current[search_from..].find(&begin_pat) {
            let start = search_from + rel_start;
            let end = current[start..]
                .find(&end_pat)
                .map(|rel| start + rel + end_pat.len())
                .unwrap_or(current.len());
            let mut replacement = String::with_capacity(end - start);
            blank_span(&mut replacement, &current[start..end]);
            current.replace_range(start..end, &replacement);
            search_from = end;
        }
    }
    current
}

fn is_escaped_bs(bytes: &[u8], pos: usize) -> bool {
    let mut count = 0usize;
    let mut p = pos;
    while p > 0 && bytes[p - 1] == b'\\' {
        count += 1;
        p -= 1;
    }
    count % 2 == 1
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_balanced_brackets(text: &str, open: usize) -> Option<usize> {
    let mut bracket_depth = 1usize;
    let mut brace_depth = 0usize;
    let mut chars = text[open + 1..].char_indices();
    while let Some((off, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
            continue;
        }
        match ch {
            '{' => brace_depth += 1,
            '}' => brace_depth = brace_depth.saturating_sub(1),
            '[' if brace_depth == 0 => bracket_depth += 1,
            ']' if brace_depth == 0 => {
                bracket_depth -= 1;
                if bracket_depth == 0 {
                    return Some(open + 1 + off + 1);
                }
            }
            _ => {}
        }
    }
    None
}

fn skip_balanced_braces(text: &str, open: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut chars = text[open + 1..].char_indices();
    while let Some((off, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
            continue;
        }
        if ch == '{' {
            depth += 1;
        } else if ch == '}' {
            depth -= 1;
            if depth == 0 {
                return Some(open + 1 + off + 1);
            }
        }
    }
    None
}

fn match_cite_command(rest: &str) -> Option<&'static str> {
    CITE_COMMANDS
        .iter()
        .filter(|cmd| {
            rest.starts_with(**cmd)
                && !rest
                    .as_bytes()
                    .get(cmd.len())
                    .is_some_and(u8::is_ascii_alphabetic)
        })
        .max_by_key(|cmd| cmd.len())
        .copied()
}

struct CiteOccurrence {
    keys: Vec<String>,
    at: usize,
}

fn parse_cite_at(text: &str, i: usize) -> Option<(Vec<String>, usize)> {
    let bytes = text.as_bytes();
    if i + 1 >= bytes.len() || bytes[i] != b'\\' || is_escaped_bs(bytes, i) {
        return None;
    }
    let command = match_cite_command(&text[i + 1..])?;
    let mut j = i + 1 + command.len();
    if j < bytes.len() && bytes[j] == b'*' {
        j += 1;
    }
    let multi = is_multi_cite_command(command);
    let mut keys = Vec::new();
    let mut final_end = None;

    if multi {
        for _ in 0..2 {
            let k = skip_ws(bytes, j);
            if k < bytes.len() && bytes[k] == b'(' {
                if let Some(close) = text[k + 1..].find(')') {
                    j = k + 1 + close + 1;
                    continue;
                }
            }
            break;
        }
    }

    loop {
        let mut cursor = skip_ws(bytes, j);
        for _ in 0..2 {
            if cursor < bytes.len() && bytes[cursor] == b'[' {
                let Some(next) = skip_balanced_brackets(text, cursor) else {
                    break;
                };
                cursor = skip_ws(bytes, next);
            } else {
                break;
            }
        }
        if cursor >= bytes.len() || bytes[cursor] != b'{' {
            break;
        }
        let Some(end) = skip_balanced_braces(text, cursor) else {
            break;
        };
        for raw in text[cursor + 1..end - 1].split(',') {
            let key = raw.trim();
            if !key.is_empty() {
                keys.push(key.to_string());
            }
        }
        final_end = Some(end);
        j = end;
        if !multi {
            break;
        }
    }

    final_end.map(|end| (keys, end))
}

fn find_cite_commands(text: &str) -> Vec<CiteOccurrence> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' {
            if let Some((keys, end)) = parse_cite_at(text, i) {
                out.push(CiteOccurrence { keys, at: i });
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Extract keys inside `\nocite{k1, k2}` or `\nocite{*}`.
fn find_nocite_keys(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut keys = Vec::new();
    let mut i = 0usize;
    while i + 7 < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        // Ignore literal `\\nocite` (even number of preceding backslashes).
        let mut backslashes = 0usize;
        let mut p = i;
        while p > 0 && bytes[p - 1] == b'\\' {
            backslashes += 1;
            p -= 1;
        }
        if backslashes % 2 == 1 {
            i += 1;
            continue;
        }
        let rest = &text[i + 1..];
        if !rest.starts_with("nocite")
            || rest.as_bytes().get(6).is_some_and(u8::is_ascii_alphabetic)
        {
            i += 1;
            continue;
        }
        let mut j = i + 7;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'{' {
            if let Some(close_rel) = text[j..].find('}') {
                for raw in text[j + 1..j + close_rel].split(',') {
                    let k = raw.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                }
                i = j + close_rel + 1;
                continue;
            }
        }
        i = j;
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_parenthesis_entries_comments_and_escaped_braces() {
        let bib = r#"
@comment{ @article{ghost, title={Ignored}} }
@article(paren2020,
  title = "Quote with \} and unbalanced } inside",
  year = 2020
)
@inproceedings{brace2021,
  title = {Real \{Title\}},
  year = {2021}
}
"#;
        let scanned = scan_bib_entries(bib);
        let keys: Vec<&str> = scanned.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, vec!["paren2020", "brace2021"]);
        let (s, e) = entry_span(bib, "paren2020").unwrap();
        assert!(bib[s..e].starts_with("@article(paren2020,"));
        assert!(bib[s..e].ends_with(')'));
    }

    #[test]
    fn detects_cross_file_duplicates_honors_nocite_and_ignores_preamble_macros() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        fs::create_dir_all(vault.join("thesis/p")).unwrap();
        fs::write(
            vault.join("thesis/p/main.tex"),
            concat!(
                "\\documentclass{article}\n",
                "\\newcommand{\\mycite}[1]{\\cite{#1}}\n",
                "\\begin{document}\n",
                "\\begin{verbatim}\n\\cite{ignored_verbatim}\n\\end{verbatim}\n",
                "Text \\cite{a} and \\cite{missing_one}.\n",
                "\\nocite{b}\n",
                "\\bibliography{r1,r2}\n",
                "\\end{document}\n",
            ),
        )
        .unwrap();
        fs::write(
            vault.join("thesis/p/r1.bib"),
            "@article{a, title={A}}\n@article{b, title={B}}\n",
        )
        .unwrap();
        fs::write(
            vault.join("thesis/p/r2.bib"),
            "@article{a, title={Duplicate A}}\n@article{unused_c, title={C}}\n",
        )
        .unwrap();

        let project = AuditProject::resolve(vault, "thesis/p/main.tex").unwrap();
        let citations = project.cite_sidecar().citations;
        let findings = scan(&project, &citations);

        assert!(findings
            .iter()
            .any(|f| f.kind == "duplicate-key" && f.key == "a" && f.path.ends_with("r2.bib")));
        assert!(findings
            .iter()
            .any(|f| f.kind == "missing-key" && f.key == "missing_one"));
        assert!(findings
            .iter()
            .all(|f| f.key != "#1" && f.key != "ignored_verbatim"));
        assert!(findings
            .iter()
            .all(|f| !(f.kind == "unused-entry" && f.key == "b")));
        assert!(findings
            .iter()
            .any(|f| f.kind == "unused-entry" && f.key == "unused_c"));
    }

    #[test]
    fn merge_bib_entry_preserves_extra_user_fields_and_crlf() {
        let existing = "@inproceedings{he2022mae,\r\n  title = {Old Title},\r\n  author = {He},\r\n  booktitle = {Old Conf},\r\n  year = {2021},\r\n  pages = {16000--16009},\r\n  note = {Key baseline}\r\n}";
        let replacement = "@inproceedings{he2022mae,\n  title = {Masked Autoencoders Are Scalable Vision Learners},\n  author = {He, Kaiming},\n  booktitle = {CVPR},\n  year = {2022},\n  doi = {10.1109/CVPR52688.2022.01553}\n}";
        let merged = merge_bib_entry(existing, replacement, "he2022mae").unwrap();
        assert!(merged.contains("\r\n"));
        assert!(merged.contains("Masked Autoencoders Are Scalable Vision Learners"));
        assert!(merged.contains("pages = {16000--16009}"));
        assert!(merged.contains("note = {Key baseline}"));
        assert!(!merged.contains("Old Conf"));
    }

    #[test]
    fn merge_bib_entry_rejects_trailing_garbage() {
        let existing = "@article{k, title = {A}}";
        let bad = "@article{k, title = {B}}\nrandom junk";
        assert!(merge_bib_entry(existing, bad, "k").is_err());
    }
}
