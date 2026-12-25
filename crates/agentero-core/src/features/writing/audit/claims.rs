//! Claim entailment inputs (#1366, tier 2 for writing): extract in-text claims
//! carrying LaTeX citations from the user's manuscript, and assemble the cited
//! work's full text as evidence (user-attached file → matched library paper's
//! `PAPER.md` / PDF → open-access PDF via arXiv / tier-1 `pdf_url` / OpenAlex /
//! Unpaywall).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::features::paper::analyze::refs::latex;
use crate::features::paper::analyze::refs::{Citation, CiteSidecar};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::features::paper::capabilities::find_local_pdf;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::features::paper::scholar_api::sources::openalex::OpenAlexApi;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::features::paper::scholar_api::sources::unpaywall::UnpaywallApi;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::features::paper::scholar_api::traits::{AcademicApi, PdfUrlSource};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::features::paper::scholar_api::ApiQuery;

use super::check::MatchedRecord;
use super::source::{blank_comments, blank_span, line_at, AuditProject, BOUNDARY_SENTINEL};

/// One in-text claim attributed to one bibliography reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCandidate {
    /// Stable id within the manuscript run (`claim-1`, …).
    pub claim_id: String,
    /// Claim sentence with cite commands rendered as `[key1; key2]`.
    pub sentence: String,
    /// Sidecar citation id of the reference this claim is attributed to.
    pub citation_id: String,
    /// Vault-relative `.tex` file holding the `\cite` site.
    pub path: String,
    /// 1-based line number of the `\cite` command in `path`.
    pub line: usize,
}

/// Where a claim's evidence text came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvidenceSource {
    /// The matched library paper's `PAPER.md` (or local PDF).
    Library,
    /// An open-access PDF resolved via arXiv, tier-1 `pdf_url`, OpenAlex, or Unpaywall.
    OpenAccessPdf,
    /// A full text the user attached directly for this reference.
    Attached,
}

impl EvidenceSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Library => "library",
            Self::OpenAccessPdf => "open-access-pdf",
            Self::Attached => "attached",
        }
    }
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

/// Words too generic to drive passage selection.
const STOPWORDS: &[&str] = &[
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "have",
    "has",
    "are",
    "was",
    "were",
    "which",
    "such",
    "into",
    "their",
    "these",
    "those",
    "been",
    "also",
    "than",
    "then",
    "when",
    "where",
    "while",
    "using",
    "used",
    "use",
    "based",
    "can",
    "may",
    "more",
    "most",
    "other",
    "however",
    "therefore",
    "thus",
    "hence",
    "between",
    "both",
    "each",
    "some",
    "any",
    "all",
    "not",
    "but",
    "our",
    "its",
    "his",
    "her",
    "they",
    "them",
    "we",
    "as",
    "at",
    "by",
    "in",
    "on",
    "of",
    "to",
    "is",
    "it",
    "an",
    "or",
    "be",
];

/// Maximum claims verified per run.
pub const MAX_CLAIMS: usize = 60;
const MAX_EVIDENCE_CHARS: usize = 150_000;
const MAX_ATTACHED_PDF_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ATTACHED_TEXT_BYTES: u64 = 5 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_PDF_BYTES: u64 = 20 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const UNPAYWALL_EMAIL: &str = "agentero@users.noreply.github.com";

/// Extract claim/reference pairs for a resolved [`AuditProject`], preserving
/// manuscript `\input` order and deduplicating identical `(sentence, citation)`
/// pairs.
pub fn extract_claims_for_project(
    project: &AuditProject,
    sidecar: &CiteSidecar,
) -> Vec<ClaimCandidate> {
    if project.standalone_bib || project.tex.is_empty() {
        return Vec::new();
    }
    let sources: Vec<(String, String)> = project
        .tex
        .iter()
        .filter_map(|path| {
            let text = std::fs::read_to_string(path).ok()?;
            Some((project.rel(path), text))
        })
        .collect();
    let claims = extract_claims_from_tex(&sources, sidecar);
    let mut seen = HashSet::new();
    claims
        .into_iter()
        .filter(|claim| seen.insert((claim.sentence.clone(), claim.citation_id.clone())))
        .enumerate()
        .map(|(index, mut claim)| {
            claim.claim_id = format!("claim-{}", index + 1);
            claim
        })
        .take(MAX_CLAIMS)
        .collect()
}

/// Convenience wrapper that resolves `target_rel` and extracts its claims.
pub fn extract_claims(
    vault: &Path,
    target_rel: &str,
    sidecar: &CiteSidecar,
) -> Vec<ClaimCandidate> {
    let Ok(project) = AuditProject::resolve(vault, target_rel) else {
        return Vec::new();
    };
    extract_claims_for_project(&project, sidecar)
}

/// Blank comments, preamble, inline `thebibliography`, verbatim/math/float
/// environments, and sectioning/label commands while preserving exact byte
/// offsets and line numbers. Every removed structural block writes a
/// [`BOUNDARY_SENTINEL`] so prose never bleeds across sections or tables.
fn preprocess_tex_for_claims(raw: &str) -> String {
    // 1. Blank `% …` comments FIRST so a commented `% \begin{thebibliography}`
    //    or `% \begin{document}` never misleads later steps.
    let mut text = blank_comments(raw);

    // 2. Blank inline `\begin{thebibliography}…` tail.
    if let Some(pos) = text.find("\\begin{thebibliography}") {
        let mut out = String::with_capacity(text.len());
        out.push_str(&text[..pos]);
        blank_span(&mut out, &text[pos..], true);
        text = out;
    }

    // 3. Blank preamble up to `\begin{document}` when present in this file.
    if let Some(doc_pos) = text.find("\\begin{document}") {
        let end = doc_pos + "\\begin{document}".len();
        let mut out = String::with_capacity(text.len());
        blank_span(&mut out, &text[..end], true);
        out.push_str(&text[end..]);
        text = out;
    }

    // 4. Blank display math `\[ … \]` and non-prose environments.
    let without_display_math = blank_display_math(&text);
    let without_envs = blank_tex_environments(
        &without_display_math,
        &[
            "verbatim",
            "verbatim*",
            "lstlisting",
            "minted",
            "comment",
            "table",
            "table*",
            "longtable",
            "sidewaystable",
            "wraptable",
            "figure",
            "figure*",
            "wrapfigure",
            "subfigure",
            "algorithm",
            "algorithm*",
            "algorithm2e",
            "tabular",
            "tabular*",
            "tabularx",
            "equation",
            "equation*",
            "align",
            "align*",
            "gather",
            "gather*",
            "multline",
            "multline*",
        ],
        true,
    );

    // 5. Blank section headings (with sentence boundary) and `\label{…}`.
    strip_tex_structural_commands(&without_envs)
}

fn blank_display_math(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if i + 1 < bytes.len()
            && bytes[i] == b'\\'
            && bytes[i + 1] == b'['
            && !is_escaped_bs(bytes, i)
        {
            let mut j = i + 2;
            let mut end = bytes.len();
            while j + 1 < bytes.len() {
                if bytes[j] == b'\\' && bytes[j + 1] == b']' && !is_escaped_bs(bytes, j) {
                    end = j + 2;
                    break;
                }
                j += 1;
            }
            blank_span(&mut out, &text[i..end], false);
            i = end;
            continue;
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Blank matching `\begin{env}…\end{env}` blocks while preserving exact byte
/// length and line breaks.
pub(crate) fn blank_tex_environments(text: &str, envs: &[&str], boundary: bool) -> String {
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
            blank_span(&mut replacement, &current[start..end], boundary);
            current.replace_range(start..end, &replacement);
            search_from = end;
        }
    }
    current
}

/// Blank sectioning/label commands (`\section{…}`, `\paragraph{…}`, `\label{…}`)
/// preserving byte offsets; section headings emit [`BOUNDARY_SENTINEL`] so they
/// never glue onto surrounding claims.
fn strip_tex_structural_commands(text: &str) -> String {
    const STRUCTURAL: &[&str] = &[
        "subsubsection",
        "subsection",
        "subparagraph",
        "section",
        "paragraph",
        "chapter",
        "label",
    ];
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && !is_escaped_bs(bytes, i) {
            let rest = &text[i + 1..];
            if let Some(cmd) = STRUCTURAL.iter().find(|cmd| {
                rest.starts_with(**cmd)
                    && !rest
                        .as_bytes()
                        .get(cmd.len())
                        .is_some_and(u8::is_ascii_alphabetic)
            }) {
                let mut j = skip_ws(bytes, i + 1 + cmd.len());
                if j < bytes.len() && bytes[j] == b'*' {
                    j = skip_ws(bytes, j + 1);
                }
                if j < bytes.len() && bytes[j] == b'[' {
                    if let Some(next_j) = skip_balanced_brackets(text, j) {
                        j = skip_ws(bytes, next_j);
                    }
                }
                if j < bytes.len() && bytes[j] == b'{' {
                    let end = skip_balanced_braces(text, j).unwrap_or(bytes.len());
                    blank_span(&mut out, &text[i..end], *cmd != "label");
                    i = end;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// True when the backslash at `pos` is preceded by an odd number of backslashes
/// (e.g. `\\cite` is a LaTeX line break followed by literal text `cite`).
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

/// Given `text.as_bytes()[open] == b'['`, return the byte offset immediately
/// after its matching `]`, handling nested `[...]`, `{...}`, and `\` escapes.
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

/// Given `text.as_bytes()[open] == b'{'`, return the byte offset immediately
/// after its matching `}`, handling nested `{...}` and `\` escapes safely on
/// UTF-8 char boundaries.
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

/// One `\cite*{keys}` (or multi-group `\cites{k1}{k2}`) occurrence.
pub(crate) struct CiteOccurrence {
    pub keys: Vec<String>,
    /// Byte offset of the leading `\` inside `text`.
    pub at: usize,
}

/// Parse a single cite command starting at backslash offset `i`, returning
/// `(keys, end_offset)`. Supports optional `*`, optional whitespace, up to two
/// nested `[...]` optional arguments per group, and BibLaTeX multi-cite
/// sequences (`\cites[p.1]{k1}[p.2]{k2}`).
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

    // For multi-cite commands, optional global `(pre)(post)` groups may precede
    // the first `[pre][post]{key}` group.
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

pub(crate) fn find_cite_commands(text: &str) -> Vec<CiteOccurrence> {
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

/// Extract the sentence containing byte offset `at`, stopping at:
/// - structural [`BOUNDARY_SENTINEL`] markers (`\section`, `\begin{table}`, …)
/// - blank-line paragraph breaks (`\n\n`)
/// - ASCII sentence terminators `.` (with abbreviation guard), `?`, `!`
/// - CJK sentence terminators `。`, `！`, `？`
fn sentence_around(text: &str, at: usize) -> String {
    let clamped = at.min(text.len());
    let start = find_sentence_start(text, clamped);
    let end = find_sentence_end(text, clamped);
    let raw = &text[start..end.max(start)];
    let cleaned = raw.replace(BOUNDARY_SENTINEL as char, " ");
    strip_cite_commands(&cleaned).trim().to_string()
}

fn find_sentence_start(text: &str, at: usize) -> usize {
    let bytes = text.as_bytes();
    let mut boundary: Option<usize> = None;
    for (idx, ch) in text[..at].char_indices() {
        let next = idx + ch.len_utf8();
        if ch as u32 == u32::from(BOUNDARY_SENTINEL)
            || matches!(ch, '。' | '！' | '？' | '?' | '!')
            || (ch == '.' && ends_sentence(text, idx))
        {
            boundary = Some(next);
        } else if ch == '\n' {
            if let Some(after_blank) = blank_line_break_end(bytes, idx) {
                if after_blank <= at {
                    boundary = Some(after_blank);
                }
            }
        }
    }
    boundary.unwrap_or(0)
}

fn find_sentence_end(text: &str, at: usize) -> usize {
    let bytes = text.as_bytes();
    for (rel, ch) in text[at..].char_indices() {
        let idx = at + rel;
        let next = idx + ch.len_utf8();
        if ch as u32 == u32::from(BOUNDARY_SENTINEL) {
            return idx;
        }
        if matches!(ch, '。' | '！' | '？' | '?' | '!') {
            return next;
        }
        if ch == '.' && ends_sentence(text, idx) {
            return next;
        }
        if ch == '\n' && blank_line_break_end(bytes, idx).is_some() {
            return idx;
        }
    }
    text.len()
}

/// If `bytes[nl]` (`\n`) starts a blank-line paragraph break (`\n[ \t\r]*\n`),
/// return the byte offset after the blank line(s).
fn blank_line_break_end(bytes: &[u8], nl: usize) -> Option<usize> {
    let mut j = nl + 1;
    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\r') {
        j += 1;
    }
    if j < bytes.len() && bytes[j] == b'\n' {
        let mut end = j + 1;
        while end < bytes.len() && matches!(bytes[end], b' ' | b'\t' | b'\r' | b'\n') {
            end += 1;
        }
        return Some(end);
    }
    None
}

/// True when the ASCII period at `dot` closes a sentence. Abbreviations
/// (`w.r.t.`, `et al.`, `Fig.`) and initials (`A. Vaswani`) do not cut a claim.
fn ends_sentence(text: &str, dot: usize) -> bool {
    let bytes = text.as_bytes();
    let mut next = dot + 1;
    while bytes.get(next) == Some(&b'}') {
        next += 1;
    }
    match bytes.get(next) {
        None => {}
        Some(&b) if b.is_ascii_whitespace() || b == BOUNDARY_SENTINEL => {}
        Some(_) => return false,
    }
    let word_start = text[..dot]
        .rfind(|c: char| c.is_whitespace() || c as u32 == u32::from(BOUNDARY_SENTINEL))
        .map(|p| {
            let ch = text[p..].chars().next().unwrap_or(' ');
            p + ch.len_utf8()
        })
        .unwrap_or(0);
    let word = &text[word_start..dot];
    if word.chars().count() <= 1 || word.contains('.') {
        return false;
    }
    const ABBREVIATIONS: &[&str] = &[
        "al", "approx", "cf", "dr", "eq", "etc", "fig", "figs", "inc", "ltd", "no", "pp", "prof",
        "resp", "sec", "vs",
    ];
    !ABBREVIATIONS
        .iter()
        .any(|abbreviation| word.eq_ignore_ascii_case(abbreviation))
}

/// Replace `\cite*[…]{keys}` (including multi-cite `\cites{k1}{k2}`) with
/// `[key1; key2]` so the sentence stays readable, then strip remaining TeX.
fn strip_cite_commands(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if let Some((keys, end)) = parse_cite_at(text, i) {
                if !keys.is_empty() {
                    out.push('[');
                    out.push_str(&keys.join("; "));
                    out.push(']');
                }
                i = end;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    latex::strip_tex(&out)
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        )
    })
}

/// Extract claims from `(vault_rel_path, raw_tex)` pairs using case-insensitive
/// bibliography key matching.
fn extract_claims_from_tex(
    sources: &[(String, String)],
    sidecar: &CiteSidecar,
) -> Vec<ClaimCandidate> {
    let by_key: HashMap<String, &Citation> = sidecar
        .citations
        .iter()
        .filter_map(|c| c.raw_key.as_deref().map(|k| (k.to_ascii_lowercase(), c)))
        .collect();
    let mut claims = Vec::new();
    for (rel_path, raw_text) in sources {
        let text = preprocess_tex_for_claims(raw_text);
        for occurrence in find_cite_commands(&text) {
            let sentence = sentence_around(&text, occurrence.at);
            let min_chars = if has_cjk(&sentence) { 10 } else { 20 };
            if sentence.chars().count() < min_chars {
                continue;
            }
            let line = line_at(raw_text, occurrence.at);
            for key in &occurrence.keys {
                let Some(citation) = by_key.get(&key.to_ascii_lowercase()) else {
                    continue;
                };
                claims.push(ClaimCandidate {
                    claim_id: String::new(),
                    sentence: sentence.clone(),
                    citation_id: citation.id.clone(),
                    path: rel_path.clone(),
                    line,
                });
            }
        }
    }
    claims
}

/// What a claim's evidence lookup produced.
#[derive(Debug, Clone)]
pub enum EvidenceOutcome {
    Text(String, EvidenceSource),
    NoText,
    Paywalled,
    Failed(String),
}

fn attached_evidence_stem(citation_id: &str) -> Option<String> {
    let id = citation_id.trim();
    if id.is_empty() || id.len() > 120 {
        return None;
    }
    if id.contains('/') || id.contains('\\') || id == "." || id == ".." {
        return None;
    }
    Some(
        id.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                    c
                } else {
                    '_'
                }
            })
            .collect(),
    )
}

/// Store a user-supplied full text (PDF, TXT, or Markdown) for one cited
/// reference under `{vault}/.agentero/writing-audit/<key>/claim-evidence/`.
///
/// Replaces any previous attachment across all supported extensions (preventing
/// `.pdf` shadowing a newer `.md`), enforces file-size limits, writes
/// atomically, and invalidates cached tier-2 claim verdicts for `citation_id`
/// so the next incremental run re-verifies against the new file.
pub fn attach_claim_evidence(
    vault: &Path,
    target_rel: &str,
    citation_id: &str,
    source: &Path,
) -> Result<String, AppError> {
    let project = AuditProject::resolve(vault, target_rel)?;
    let stem = attached_evidence_stem(citation_id)
        .ok_or_else(|| AppError::message("invalid citation id"))?;
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "pdf" | "txt" | "md"))
        .ok_or_else(|| AppError::message("attach a PDF, TXT or Markdown file"))?;

    let meta = std::fs::metadata(source)
        .map_err(|e| AppError::message(format!("cannot read attachment: {e}")))?;
    if !meta.is_file() {
        return Err(AppError::message("attachment path is not a regular file"));
    }
    let cap = if ext == "pdf" {
        MAX_ATTACHED_PDF_BYTES
    } else {
        MAX_ATTACHED_TEXT_BYTES
    };
    if meta.len() > cap {
        return Err(AppError::message(format!(
            "attachment exceeds maximum size ({} MB)",
            cap / (1024 * 1024)
        )));
    }

    let _lock = project.lock()?;
    let dir = project.evidence_dir();
    std::fs::create_dir_all(&dir)?;

    let file_name = format!("{stem}.{ext}");
    let dest = dir.join(&file_name);
    if dest
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err(AppError::message(
            "refusing to overwrite symlink attachment",
        ));
    }
    let tmp = dir.join(format!(".{file_name}.tmp-{}", uuid::Uuid::new_v4()));
    if let Err(err) = std::fs::copy(source, &tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    if let Err(err) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    // Remove stale attachments with other extensions so an older `.pdf` can
    // never shadow a newly attached `.md` or `.txt`.
    for other_ext in ["pdf", "txt", "md"] {
        if other_ext != ext {
            let old = dir.join(format!("{stem}.{other_ext}"));
            let _ = std::fs::remove_file(old);
        }
    }

    // Invalidate existing tier-2 claims for this citation so re-running tier 2
    // evaluates against the newly attached full text.
    let _ = super::check::invalidate_claims_for_citation(&project.sidecar_path(), citation_id);
    Ok(file_name)
}

fn attached_evidence_file(
    project: &AuditProject,
    citation_id: &str,
) -> Option<(PathBuf, &'static str)> {
    let stem = attached_evidence_stem(citation_id)?;
    let dir = project.evidence_dir();
    for ext in ["pdf", "txt", "md"] {
        let path = dir.join(format!("{stem}.{ext}"));
        if path.is_file() {
            return Some((path, ext));
        }
    }
    None
}

/// Vault-relative path of the attached full text for this reference, if any.
pub fn attached_evidence_rel_path(project: &AuditProject, citation_id: &str) -> Option<String> {
    let (path, _) = attached_evidence_file(project, citation_id)?;
    Some(project.rel(&path))
}

/// Lightweight `(len, mtime_nanos)` fingerprint of the attached evidence file
/// so replacing a `.pdf` with a new `.pdf` invalidates reused verdicts.
pub fn attached_evidence_fingerprint(project: &AuditProject, citation_id: &str) -> Option<String> {
    let (path, _) = attached_evidence_file(project, citation_id)?;
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{mtime}", meta.len()))
}

fn attached_evidence_text(project: &AuditProject, citation_id: &str) -> Option<String> {
    let (path, ext) = attached_evidence_file(project, citation_id)?;
    let bytes = std::fs::read(path).ok()?;
    let text = if ext == "pdf" {
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            extract_pdf_text(&bytes)
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            None
        }
    } else {
        String::from_utf8(bytes).ok()
    };
    let text = text?;
    let trimmed = text.trim();
    if trimmed.chars().count() > 500 {
        Some(cap_chars(trimmed, MAX_EVIDENCE_CHARS))
    } else {
        None
    }
}

/// The cited paper's full text for one claim: user attachment → matched
/// library paper (`PAPER.md` or local PDF) → open-access PDF (arXiv, tier-1
/// `pdf_url`, OpenAlex, Unpaywall).
pub async fn claim_evidence(
    project: &AuditProject,
    citation: &Citation,
    matched: Option<&MatchedRecord>,
) -> EvidenceOutcome {
    if let Some(text) = attached_evidence_text(project, &citation.id) {
        return EvidenceOutcome::Text(text, EvidenceSource::Attached);
    }
    if let Some(local) = citation.local_match.as_ref() {
        let local_dir = project.vault.join(&local.paper_path);
        let paper_md = local_dir.join("PAPER.md");
        if let Ok(text) = std::fs::read_to_string(&paper_md) {
            let trimmed = text.trim();
            if trimmed.chars().count() > 500 {
                return EvidenceOutcome::Text(
                    cap_chars(trimmed, MAX_EVIDENCE_CHARS),
                    EvidenceSource::Library,
                );
            }
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        if let Some(local_pdf) = find_local_pdf(&local_dir) {
            if let Ok(bytes) = std::fs::read(&local_pdf) {
                if let Some(text) = extract_pdf_text(&bytes) {
                    let trimmed = text.trim();
                    if trimmed.chars().count() > 500 {
                        return EvidenceOutcome::Text(
                            cap_chars(trimmed, MAX_EVIDENCE_CHARS),
                            EvidenceSource::Library,
                        );
                    }
                }
            }
        }
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = matched;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let mut saw_paywall = false;
        let mut last_error: Option<String> = None;
        let mut tried: HashSet<String> = HashSet::new();

        for url in direct_open_access_pdf_urls(citation, matched) {
            if !tried.insert(url.clone()) {
                continue;
            }
            match download_and_extract_pdf(&url).await {
                PdfAttempt::Text(text) => {
                    return EvidenceOutcome::Text(text, EvidenceSource::OpenAccessPdf);
                }
                PdfAttempt::Paywalled => saw_paywall = true,
                PdfAttempt::Failed(msg) => {
                    log::warn!(target: "agentero::writing", "claim evidence download failed ({url}): {msg}");
                    last_error = Some(msg);
                }
                PdfAttempt::Empty => {}
            }
        }

        for url in lookup_doi_open_access_pdf_urls(citation, matched).await {
            if !tried.insert(url.clone()) {
                continue;
            }
            match download_and_extract_pdf(&url).await {
                PdfAttempt::Text(text) => {
                    return EvidenceOutcome::Text(text, EvidenceSource::OpenAccessPdf);
                }
                PdfAttempt::Paywalled => saw_paywall = true,
                PdfAttempt::Failed(msg) => {
                    log::warn!(target: "agentero::writing", "claim evidence download failed ({url}): {msg}");
                    last_error = Some(msg);
                }
                PdfAttempt::Empty => {}
            }
        }

        if saw_paywall {
            return EvidenceOutcome::Paywalled;
        }
        if let Some(reason) = last_error {
            return EvidenceOutcome::Failed(reason);
        }
    }
    EvidenceOutcome::NoText
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
enum PdfAttempt {
    Text(String),
    Paywalled,
    Failed(String),
    Empty,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
async fn download_and_extract_pdf(url: &str) -> PdfAttempt {
    match download_pdf(url).await {
        Ok(bytes) => {
            if let Some(text) = extract_pdf_text(&bytes) {
                let trimmed = text.trim();
                if trimmed.chars().count() > 500 {
                    return PdfAttempt::Text(cap_chars(trimmed, MAX_EVIDENCE_CHARS));
                }
            }
            PdfAttempt::Empty
        }
        Err(DownloadError::Paywalled) => PdfAttempt::Paywalled,
        Err(DownloadError::Other(message)) => PdfAttempt::Failed(message),
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn direct_open_access_pdf_urls(
    citation: &Citation,
    matched: Option<&MatchedRecord>,
) -> Vec<String> {
    let mut urls = Vec::new();
    let arxiv = matched
        .and_then(|m| m.arxiv_id.as_deref())
        .or(citation.metadata.arxiv_id.as_deref())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(latex::strip_arxiv_version)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| {
            matched
                .and_then(|m| m.doi.as_deref())
                .or(citation.metadata.doi.as_deref())
                .and_then(|d| {
                    d.trim()
                        .to_ascii_lowercase()
                        .strip_prefix("10.48550/arxiv.")
                        .map(|bare| latex::strip_arxiv_version(bare).to_string())
                })
                .filter(|id| !id.is_empty())
        });
    if let Some(bare) = arxiv {
        urls.push(format!("https://arxiv.org/pdf/{bare}"));
    }
    if let Some(url) = matched
        .and_then(|m| m.pdf_url.as_deref())
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        if !urls.iter().any(|existing| existing == url) {
            urls.push(url.to_string());
        }
    }
    urls
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
async fn lookup_doi_open_access_pdf_urls(
    citation: &Citation,
    matched: Option<&MatchedRecord>,
) -> Vec<String> {
    let mut urls = Vec::new();
    let Some(doi) = matched
        .and_then(|m| m.doi.as_deref())
        .or(citation.metadata.doi.as_deref())
        .map(str::trim)
        .filter(|d| !d.is_empty())
    else {
        return urls;
    };
    if doi.to_ascii_lowercase().starts_with("10.48550/arxiv.") {
        return urls;
    }
    if let Ok(rows) = OpenAlexApi.fetch(&ApiQuery::Doi(doi.to_string())).await {
        if let Some(pdf) = rows.into_iter().next().and_then(|p| p.urls.pdf) {
            urls.push(pdf);
        }
    }
    if let Ok(Some(pdf)) = UnpaywallApi::new(UNPAYWALL_EMAIL)
        .pdf_url(&ApiQuery::Doi(doi.to_string()))
        .await
    {
        if !urls.iter().any(|existing| existing == &pdf) {
            urls.push(pdf);
        }
    }
    urls
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
enum DownloadError {
    Paywalled,
    Other(String),
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
async fn download_pdf(url: &str) -> Result<Vec<u8>, DownloadError> {
    let mut last_err: Option<DownloadError> = None;
    for attempt in 0..2 {
        match download_pdf_once(url).await {
            Ok(bytes) => return Ok(bytes),
            Err(DownloadError::Paywalled) => return Err(DownloadError::Paywalled),
            Err(DownloadError::Other(msg)) => {
                let retryable = attempt == 0
                    && !msg.contains("too large")
                    && !msg.contains("HTTP 404")
                    && !msg.contains("HTTP 410");
                last_err = Some(DownloadError::Other(msg));
                if retryable {
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    continue;
                }
                break;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| DownloadError::Other("evidence download failed".into())))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
async fn download_pdf_once(url: &str) -> Result<Vec<u8>, DownloadError> {
    let client = crate::http::client_with(
        std::time::Duration::from_secs(60),
        4,
        crate::http::USER_AGENT,
    )
    .map_err(|e| DownloadError::Other(e.to_string()))?;
    let mut response = client
        .get(url)
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| DownloadError::Other(format!("evidence download: {e}")))?;
    if !response.status().is_success() {
        let status = response.status();
        return Err(if matches!(status.as_u16(), 401 | 402 | 403 | 451) {
            DownloadError::Paywalled
        } else {
            DownloadError::Other(format!("evidence download HTTP {status}"))
        });
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("text/html") {
        return Err(DownloadError::Paywalled);
    }
    if let Some(len) = response.content_length() {
        if len > MAX_PDF_BYTES {
            return Err(DownloadError::Other("evidence PDF too large".into()));
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| DownloadError::Other(e.to_string()))?
    {
        if bytes.len() as u64 + chunk.len() as u64 > MAX_PDF_BYTES {
            return Err(DownloadError::Other("evidence PDF too large".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    if looks_like_html(&bytes) {
        return Err(DownloadError::Paywalled);
    }
    Ok(bytes)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn looks_like_html(bytes: &[u8]) -> bool {
    let prefix = std::str::from_utf8(&bytes[..bytes.len().min(256)])
        .unwrap_or("")
        .trim_start()
        .to_ascii_lowercase();
    prefix.starts_with("<!doctype html") || prefix.starts_with("<html")
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn extract_pdf_text(bytes: &[u8]) -> Option<String> {
    crate::features::pdf::text::extract_text(bytes, None, 120_000)
        .ok()
        .map(|pages| {
            pages
                .pages
                .into_iter()
                .map(|p| p.text)
                .collect::<Vec<_>>()
                .join("\n\n")
        })
}

fn cap_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn reflow_pdf_text(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current = String::new();
    for line in normalized.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !current.is_empty() {
                paragraphs.push(std::mem::take(&mut current));
            }
            continue;
        }
        if current.is_empty() {
            current.push_str(trimmed);
        } else if current.ends_with('-')
            && current
                .chars()
                .rev()
                .nth(1)
                .is_some_and(char::is_alphabetic)
            && trimmed.chars().next().is_some_and(char::is_lowercase)
        {
            current.pop();
            current.push_str(trimmed);
        } else {
            current.push(' ');
            current.push_str(trimmed);
        }
    }
    if !current.is_empty() {
        paragraphs.push(current);
    }
    paragraphs.join("\n\n")
}

fn build_passage_chunks(text: &str) -> Vec<String> {
    const TARGET_CHARS: usize = 700;
    const OVERLAP_CHARS: usize = 160;
    let reflowed = reflow_pdf_text(text);
    let mut chunks = Vec::new();
    for para in reflowed.split("\n\n") {
        let para = para.trim();
        let char_len = para.chars().count();
        if char_len <= 60 {
            continue;
        }
        if char_len <= TARGET_CHARS + 150 {
            chunks.push(para.to_string());
            continue;
        }
        let chars: Vec<char> = para.chars().collect();
        let mut start = 0usize;
        while start < chars.len() {
            let hard_end = (start + TARGET_CHARS).min(chars.len());
            let mut end = hard_end;
            if hard_end < chars.len() {
                if let Some(pos) = (start + TARGET_CHARS / 2..hard_end)
                    .rev()
                    .find(|&i| chars[i] == '.' && chars.get(i + 1) == Some(&' '))
                {
                    end = pos + 1;
                } else if let Some(pos) = (start + TARGET_CHARS / 2..hard_end)
                    .rev()
                    .find(|&i| chars[i].is_whitespace())
                {
                    end = pos;
                }
            }
            let slice: String = chars[start..end].iter().collect();
            let trimmed = slice.trim();
            if trimmed.chars().count() > 60 {
                chunks.push(trimmed.to_string());
            }
            if end >= chars.len() {
                break;
            }
            let next_start = end.saturating_sub(OVERLAP_CHARS);
            start = (next_start..end)
                .find(|&i| chars[i].is_whitespace())
                .map(|i| i + 1)
                .unwrap_or(end);
        }
    }
    chunks
}

/// Passages of `text` most relevant to `claim`, by weighted distinct content
/// token overlap (English words, acronyms, numbers, and CJK bigrams).
pub fn top_passages(claim: &str, text: &str, max_passages: usize) -> Vec<String> {
    let claim_tokens: HashSet<String> = tokenize(claim).into_iter().collect();
    if claim_tokens.is_empty() {
        return Vec::new();
    }
    let min_distinct = if claim_tokens.len() <= 2 { 1 } else { 2 };
    let chunks = build_passage_chunks(text);
    let mut scored: Vec<(usize, usize, String)> = chunks
        .into_iter()
        .filter_map(|chunk| {
            let chunk_tokens: HashSet<String> = tokenize(&chunk).into_iter().collect();
            let mut distinct_hits = 0usize;
            let mut weighted_score = 0usize;
            for tok in &claim_tokens {
                if chunk_tokens.contains(tok) {
                    distinct_hits += 1;
                    let has_digit = tok.chars().any(|c| c.is_ascii_digit());
                    weighted_score += if has_digit || tok.chars().count() >= 7 {
                        2
                    } else {
                        1
                    };
                }
            }
            (distinct_hits >= min_distinct).then_some((weighted_score, distinct_hits, chunk))
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut out: Vec<String> = Vec::new();
    let mut total = 0usize;
    for (_, _, passage) in scored {
        if out.len() >= max_passages || total > 6000 {
            break;
        }
        let len = passage.chars().count();
        if total + len > 7500 && !out.is_empty() {
            break;
        }
        total += len;
        out.push(passage);
    }
    out
}

fn tokenize(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| {
            let len = t.chars().count();
            let has_digit = t.chars().any(|c| c.is_ascii_digit());
            ((len >= 2 && !STOPWORDS.contains(&t.as_str())) || has_digit)
                && !(len == 1 && !has_digit)
        })
        .collect();

    // Add CJK character bigrams so Chinese claims can match Chinese full texts.
    let mut cjk_run: Vec<char> = Vec::new();
    for ch in text.chars() {
        if matches!(
            ch as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        ) {
            cjk_run.push(ch);
        } else if cjk_run.len() >= 2 {
            for w in cjk_run.windows(2) {
                tokens.push(w.iter().collect());
            }
            cjk_run.clear();
        } else {
            cjk_run.clear();
        }
    }
    if cjk_run.len() >= 2 {
        for w in cjk_run.windows(2) {
            tokens.push(w.iter().collect());
        }
    }
    tokens
}

pub fn quote_is_grounded(quote: &str, passages: &[String]) -> bool {
    let needle = normalize_for_match(quote);
    if needle.is_empty() {
        return false;
    }
    passages
        .iter()
        .any(|passage| normalize_for_match(passage).contains(&needle))
}

fn normalize_for_match(text: &str) -> String {
    let dehyphenated = text
        .replace("-\r\n", "")
        .replace("-\n", "")
        .replace('\u{fb00}', "ff")
        .replace('\u{fb01}', "fi")
        .replace('\u{fb02}', "fl")
        .replace('\u{fb03}', "ffi")
        .replace('\u{fb04}', "ffl");
    let mut out = String::with_capacity(dehyphenated.len());
    let mut pending_space = false;
    for ch in dehyphenated.chars() {
        if matches!(ch, '\u{00ad}' | '\u{200b}' | '\u{feff}') {
            continue;
        }
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        let ch = match ch {
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{201c}' | '\u{201d}' => '"',
            '\u{2013}' | '\u{2014}' | '\u{2212}' => '-',
            other => other,
        };
        for lower in ch.to_lowercase() {
            out.push(lower);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sidecar_with(keys: &[(&str, &str)]) -> CiteSidecar {
        CiteSidecar {
            schema_version: 1,
            source: crate::features::paper::analyze::refs::CiteSource {
                mode: "bib".into(),
                generated_at: String::new(),
                fingerprint: String::new(),
            },
            citations: keys
                .iter()
                .map(|(id, key)| Citation {
                    id: id.to_string(),
                    raw_key: Some(key.to_string()),
                    display: None,
                    raw: None,
                    metadata: Default::default(),
                    local_match: None,
                    source: "bib".into(),
                    status: "resolved".into(),
                })
                .collect(),
            messages: Vec::new(),
        }
    }

    #[test]
    fn splits_chinese_sentences_and_stops_at_section_boundaries() {
        let tex = concat!(
            "\\documentclass{article}\n",
            "\\begin{document}\n",
            "无句号的前导碎片\n",
            "\\section{方法}\n",
            "第一句没有引用。\n",
            "掩码自编码器在预训练阶段掩盖了75\\%的图像块\\citep{MAE}。\n",
            "第三句讨论后续实验。\n",
            "\\end{document}\n",
        );
        let sidecar = sidecar_with(&[("cite-mae", "mae")]);
        let claims = extract_claims_from_tex(&[("thesis/p/main.tex".into(), tex.into())], &sidecar);
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].citation_id, "cite-mae");
        assert!(claims[0].sentence.contains("掩码自编码器"));
        assert!(!claims[0].sentence.contains("前导碎片"));
        assert!(!claims[0].sentence.contains("第一句"));
        assert!(!claims[0].sentence.contains("第三句"));
        assert_eq!(claims[0].line, 6);
    }

    #[test]
    fn handles_multi_cite_whitespace_nested_brackets_and_escaped_linebreak() {
        let tex = concat!(
            "\\documentclass{article}\n",
            "\\begin{document}\n",
            "Line break before literal\\\\cite{notakey} text.\n",
            "Transformers scale cleanly across vision tasks \\cites[p. 1]{a}[e.g. [2]]{b} and \\Parencite {c}.\n",
            "% \\begin{thebibliography}{1}\n",
            "Trailing verified claim about scaling laws \\cite{a}.\n",
            "\\end{document}\n",
        );
        let sidecar = sidecar_with(&[
            ("cite-a", "a"),
            ("cite-b", "b"),
            ("cite-c", "c"),
            ("cite-notakey", "notakey"),
        ]);
        let claims = extract_claims_from_tex(&[("thesis/p/main.tex".into(), tex.into())], &sidecar);
        let ids: Vec<&str> = claims.iter().map(|c| c.citation_id.as_str()).collect();
        assert_eq!(ids, vec!["cite-a", "cite-b", "cite-c", "cite-a"]);
        assert!(claims.iter().all(|c| c.citation_id != "cite-notakey"));
    }

    #[test]
    fn section_boundary_never_bleeds_preceding_unpunctuated_text() {
        let tex = concat!(
            "Unpunctuated bullet tail\n",
            "\\section{Results}\n",
            "Deep models achieve strong transfer performance across benchmarks \\cite{vit}.\n",
        );
        let sidecar = sidecar_with(&[("cite-vit", "vit")]);
        let claims = extract_claims_from_tex(&[("thesis/p/main.tex".into(), tex.into())], &sidecar);
        assert_eq!(claims.len(), 1);
        assert!(!claims[0].sentence.contains("Unpunctuated"));
        assert!(!claims[0].sentence.contains("Results"));
    }

    #[test]
    fn replacing_attached_evidence_clears_old_extension_and_updates_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        std::fs::create_dir_all(vault.join("thesis/p")).unwrap();
        std::fs::write(
            vault.join("thesis/p/main.tex"),
            "\\documentclass{article}\n",
        )
        .unwrap();
        let pdf_src = vault.join("orig.pdf");
        let md_src = vault.join("better.md");
        std::fs::write(&pdf_src, b"%PDF-1.4 dummy").unwrap();
        std::fs::write(&md_src, "x".repeat(600)).unwrap();

        let f1 = attach_claim_evidence(vault, "thesis/p/main.tex", "cite-a", &pdf_src).unwrap();
        assert_eq!(f1, "cite-a.pdf");

        // Attaching `.md` removes the older `.pdf` so it cannot shadow `.md`.
        let f2 = attach_claim_evidence(vault, "thesis/p/main.tex", "cite-a", &md_src).unwrap();
        assert_eq!(f2, "cite-a.md");
        let project = AuditProject::resolve(vault, "thesis/p/main.tex").unwrap();
        assert!(!project.evidence_dir().join("cite-a.pdf").exists());
        assert!(project.evidence_dir().join("cite-a.md").is_file());
        assert!(attached_evidence_rel_path(&project, "cite-a")
            .unwrap()
            .starts_with(".agentero/writing-audit/"));
        assert!(attached_evidence_fingerprint(&project, "cite-a").is_some());
    }
}
