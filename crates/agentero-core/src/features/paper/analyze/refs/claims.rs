//! Claim entailment inputs (#1366, tier 2): extract the in-text claims that
//! carry citations, and assemble the cited paper's full text as evidence.
//!
//! A claim is the sentence containing a `\cite{…}` command (LaTeX sources)
//! or a `[N]` marker (PAPER.md); each cited reference of that sentence
//! becomes one claim/reference pair to verify. Evidence comes from a
//! matched library paper's `PAPER.md` or the open-access PDF the tier-1
//! match recorded; without full text the verdict stays honest
//! ("no full text") instead of guessing.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::error::AppError;
use crate::features::paper::analyze::refs::latex;
use crate::features::paper::analyze::refs::{Citation, CiteSidecar};
use crate::features::paper::analyze::refs::{CitationCheckSidecar, MatchedRecord};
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

/// One in-text claim attributed to one reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCandidate {
    /// Stable id within the paper (`claim-1`, …).
    pub claim_id: String,
    /// The claim sentence, cite commands stripped.
    pub sentence: String,
    /// Sidecar citation id of the reference this claim is attributed to.
    pub citation_id: String,
}

/// Where a claim's evidence text came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvidenceSource {
    /// The matched library paper's `PAPER.md`.
    Library,
    /// The open-access PDF recorded by the tier-1 match.
    OpenAccessPdf,
    /// A full text the user attached for this reference.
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

/// Cite commands whose `{…}` holds bibliography keys. Checked longest-first
/// and verified against a non-alphabetic boundary so `\citeauthor` is never
/// partially eaten by `\cite`.
const CITE_COMMANDS: &[&str] = &[
    "citeyearpar",
    "citeauthor",
    "parencite",
    "textcite",
    "autocite",
    "fullcite",
    "footcite",
    "citeyear",
    "citealt",
    "citealp",
    "Citealt",
    "Citealp",
    "citep",
    "citet",
    "cites",
    "Citep",
    "Citet",
    "cite",
    "Cite",
];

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

/// Maximum claims verified per run: the LLM tier is expensive, and long
/// bibliographies rarely need every sentence checked at once.
pub const MAX_CLAIMS: usize = 60;
/// Hard cap on evidence full text retained for passage retrieval (kept high so
/// experiments, ablations and conclusions on later pages are not chopped off
/// before `top_passages` scores them).
const MAX_EVIDENCE_CHARS: usize = 150_000;
/// PDFs above this size are skipped (open-access links occasionally point
/// at scanned monographs).
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_PDF_BYTES: u64 = 20 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const UNPAYWALL_EMAIL: &str = "agentero@users.noreply.github.com";

/// Extract claim/reference pairs from the paper's TeX sources (preferred),
/// `PAPER.md`, or the paper's local PDF text (fallback when neither TeX nor
/// `PAPER.md` exists). Deduplicates repeated sentences; the order follows the
/// document.
pub fn extract_claims(
    vault: &Path,
    paper_path: &str,
    sidecar: &CiteSidecar,
) -> Vec<ClaimCandidate> {
    let paper_dir = vault.join(paper_path);
    let tex = collect_tex_sources(&paper_dir);
    let mut claims = if !tex.is_empty() {
        extract_claims_from_tex(&tex, sidecar)
    } else {
        Vec::new()
    };
    if claims.is_empty() {
        claims = extract_claims_from_paper_md(&paper_dir, sidecar);
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if claims.is_empty() {
        claims = extract_claims_from_local_pdf(&paper_dir, sidecar);
    }
    // Keep the first occurrence of an identical (sentence, citation) pair:
    // templates and conditionals can repeat a sentence verbatim.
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

/// `.tex` / `.ltx` sources of the paper (recursively across subdirectories
/// like `source/sections/`), main file first by `\documentclass` heuristic.
fn collect_tex_sources(paper_dir: &Path) -> Vec<String> {
    let source = paper_dir.join("source");
    let root = if source.is_dir() {
        source
    } else {
        paper_dir.to_path_buf()
    };
    let mut paths = Vec::new();
    for entry in WalkDir::new(&root)
        .max_depth(12)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !name.starts_with('.') && !name.starts_with("agentero-")
        })
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let is_tex = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("tex") || e.eq_ignore_ascii_case("ltx"));
        if is_tex {
            paths.push(path.to_path_buf());
        }
    }
    paths.sort();
    let mut files: Vec<String> = paths
        .into_iter()
        .filter_map(|path| std::fs::read_to_string(path).ok())
        .collect();
    // Main file first so claims follow document order.
    files.sort_by_key(|text| !text.contains("\\documentclass"));
    files
}

/// Strip `% …` line comments (preserving `\%`), float/table environments
/// (`table`, `figure`, `algorithm`), `\label{…}` commands, and any inline
/// `\begin{thebibliography}…\end{thebibliography}` block so commented drafts,
/// LaTeX table specs, and reference lists never generate phantom claims.
/// Section/paragraph headings are replaced with a sentence break so headings do
/// not glue onto the opening sentence of a paragraph.
fn preprocess_tex_for_claims(text: &str) -> String {
    let body = match text.find("\\begin{thebibliography}") {
        Some(pos) => &text[..pos],
        None => text,
    };
    let mut uncommented = String::with_capacity(body.len());
    for line in body.lines() {
        let mut escaped = false;
        let mut cut = line.len();
        for (idx, ch) in line.char_indices() {
            if ch == '%' && !escaped {
                cut = idx;
                break;
            }
            escaped = ch == '\\' && !escaped;
        }
        uncommented.push_str(&line[..cut]);
        uncommented.push('\n');
    }
    let without_floats = strip_tex_environments(
        &uncommented,
        &[
            "table",
            "table*",
            "figure",
            "figure*",
            "algorithm",
            "algorithm*",
            "tabular",
            "tabular*",
            "tabularx",
        ],
    );
    strip_tex_structural_commands(&without_floats)
}

fn strip_tex_environments(text: &str, envs: &[&str]) -> String {
    let mut out = text.to_string();
    for env in envs {
        let begin_pat = format!("\\begin{{{env}}}");
        let end_pat = format!("\\end{{{env}}}");
        while let Some(start) = out.find(&begin_pat) {
            let end = out[start..]
                .find(&end_pat)
                .map(|rel| start + rel + end_pat.len())
                .unwrap_or(out.len());
            out.replace_range(start..end, ".\n");
        }
    }
    out
}

/// Remove sectioning/label commands (`\section{…}`, `\paragraph{…}`,
/// `\label{…}`) and leave a sentence boundary so titles do not bleed into the
/// first claim of a section.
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
        if bytes[i] == b'\\' {
            let rest = &text[i + 1..];
            if let Some(cmd) = STRUCTURAL.iter().find(|cmd| {
                rest.starts_with(**cmd)
                    && !rest
                        .as_bytes()
                        .get(cmd.len())
                        .is_some_and(u8::is_ascii_alphabetic)
            }) {
                let mut j = i + 1 + cmd.len();
                if j < bytes.len() && bytes[j] == b'*' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'[' {
                    if let Some(close) = text[j..].find(']') {
                        j += close + 1;
                    }
                }
                if j < bytes.len() && bytes[j] == b'{' {
                    let mut depth = 1usize;
                    let mut k = j + 1;
                    while k < bytes.len() && depth > 0 {
                        if bytes[k] == b'\\' {
                            k = (k + 2).min(bytes.len());
                            continue;
                        }
                        if bytes[k] == b'{' {
                            depth += 1;
                        } else if bytes[k] == b'}' {
                            depth -= 1;
                        }
                        k += 1;
                    }
                    if *cmd != "label" {
                        out.push_str(".\n");
                    }
                    i = k;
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

/// All `\cite*{keys}` occurrences with their `{}` key lists.
struct CiteOccurrence {
    keys: Vec<String>,
    /// Byte offset of the command inside the concatenated text.
    at: usize,
}

fn find_cite_commands(text: &str) -> Vec<CiteOccurrence> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let rest = &text[i + 1..];
        let Some(command) = match_cite_command(rest) else {
            i += 1;
            continue;
        };
        let mut j = i + 1 + command.len();
        // Optional `*` and up to two `[…]` optional arguments.
        if j < bytes.len() && bytes[j] == b'*' {
            j += 1;
        }
        for _ in 0..2 {
            if j < bytes.len() && bytes[j] == b'[' {
                let Some(close) = text[j..].find(']') else {
                    break;
                };
                j += close + 1;
            }
        }
        if j >= bytes.len() || bytes[j] != b'{' {
            i = j;
            continue;
        }
        let Some(close_rel) = text[j..].find('}') else {
            break;
        };
        let keys = text[j + 1..j + close_rel]
            .split(',')
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .map(str::to_string)
            .collect::<Vec<_>>();
        out.push(CiteOccurrence { keys, at: i });
        i = j + close_rel + 1;
    }
    out
}

/// The sentence containing byte offset `at`, cite commands stripped.
fn sentence_around(text: &str, at: usize) -> String {
    let bytes = text.as_bytes();
    let start = (0..at.min(bytes.len()))
        .rev()
        .find(|&i| bytes[i] == b'.' && ends_sentence(text, i))
        .map(|i| i + 1)
        .unwrap_or(0);
    let end = (at..bytes.len())
        .find(|&i| bytes[i] == b'.' && ends_sentence(text, i))
        .map(|i| i + 1)
        .unwrap_or(bytes.len());
    let raw = &text[start..end.max(start)];
    strip_cite_commands(raw).trim().to_string()
}

/// True when the period at `dot` closes a sentence. TeX sources end sentences
/// at a line break as often as at a space, and abbreviations ("w.r.t.", "et
/// al.", "Fig.") and initials ("A. Vaswani") must not cut a claim short.
fn ends_sentence(text: &str, dot: usize) -> bool {
    let bytes = text.as_bytes();
    // A sentence can end inside a markup group (`\textbf{Datasets.}`).
    let mut next = dot + 1;
    while bytes.get(next) == Some(&b'}') {
        next += 1;
    }
    match bytes.get(next) {
        None => {}
        Some(byte) if byte.is_ascii_whitespace() => {}
        Some(_) => return false,
    }
    let word_start = text[..dot]
        .rfind(char::is_whitespace)
        .map(|p| p + 1)
        .unwrap_or(0);
    let word = &text[word_start..dot];
    if word.chars().count() <= 1 || word.contains('.') {
        return false; // An initial, or a dotted abbreviation.
    }
    const ABBREVIATIONS: &[&str] = &[
        "al", "approx", "cf", "dr", "eq", "etc", "fig", "figs", "inc", "ltd", "no", "pp", "prof",
        "resp", "sec", "vs",
    ];
    !ABBREVIATIONS
        .iter()
        .any(|abbreviation| word.eq_ignore_ascii_case(abbreviation))
}

/// Replace `\cite*[…]{keys}` with `[key1; key2]` so the sentence stays
/// readable, then strip remaining TeX.
fn strip_cite_commands(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            let rest = &text[i + 1..];
            if let Some(command) = match_cite_command(rest) {
                let mut j = i + 1 + command.len();
                if j < bytes.len() && bytes[j] == b'*' {
                    j += 1;
                }
                for _ in 0..2 {
                    if j < bytes.len() && bytes[j] == b'[' {
                        let Some(close) = text[j..].find(']') else {
                            break;
                        };
                        j += close + 1;
                    }
                }
                if j < bytes.len() && bytes[j] == b'{' {
                    if let Some(close) = text[j..].find('}') {
                        let keys = &text[j + 1..j + close];
                        let pretty: String = keys
                            .split(',')
                            .map(str::trim)
                            .filter(|k| !k.is_empty())
                            .collect::<Vec<_>>()
                            .join("; ");
                        out.push_str(&format!("[{pretty}]"));
                        i = j + close + 1;
                        continue;
                    }
                }
            }
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    latex::strip_tex(&out)
}

/// TeX path: every `\cite{key}` maps to the sidecar citation with that
/// `raw_key` (the same key hyperref destinations use).
fn extract_claims_from_tex(sources: &[String], sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let by_key: HashMap<&str, &Citation> = sidecar
        .citations
        .iter()
        .filter_map(|c| c.raw_key.as_deref().map(|k| (k, c)))
        .collect();
    let mut claims = Vec::new();
    // One file at a time: a sentence never spans two files, and the tail of
    // one file must not leak into a claim that opens the next.
    for raw_text in sources {
        let text = preprocess_tex_for_claims(raw_text);
        for occurrence in find_cite_commands(&text) {
            let sentence = sentence_around(&text, occurrence.at);
            if sentence.chars().count() < 20 {
                continue; // Fragments and section titles are not claims.
            }
            for key in &occurrence.keys {
                let Some(citation) = by_key.get(key.as_str()) else {
                    continue;
                };
                claims.push(ClaimCandidate {
                    claim_id: String::new(),
                    sentence: sentence.clone(),
                    citation_id: citation.id.clone(),
                });
            }
        }
    }
    claims
}

/// Cut off the References / Bibliography section near the tail of a document
/// so bibliography entries (`[1] A. Vaswani…`) are never extracted as claims.
fn truncate_at_references_section(text: &str) -> &str {
    let min_offset = text.len() / 3;
    let mut offset = 0usize;
    for line in text.split_inclusive('\n') {
        if offset >= min_offset {
            let trimmed = line
                .trim()
                .trim_start_matches('#')
                .trim()
                .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
                .trim();
            if matches!(
                trimmed.to_ascii_lowercase().as_str(),
                "references" | "bibliography" | "works cited" | "参考文献"
            ) {
                return &text[..offset];
            }
        }
        offset += line.len();
    }
    text
}

/// Extract claims from plain/Markdown body text: tries numbered markers
/// (`[12]`, `[12, 15]`, `[12–15]`) first, then author-year markers
/// (`(Vaswani et al., 2017)` / `Vaswani et al. (2017)`) for unnumbered papers.
fn extract_claims_from_body_text(text: &str, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let body = truncate_at_references_section(text);
    let mut claims = extract_numbered_claims(body, sidecar);
    if claims.is_empty() {
        claims = extract_author_year_claims(body, sidecar);
    }
    claims
}

/// PAPER.md path: numbered `[N]` or author-year markers in `PAPER.md`.
fn extract_claims_from_paper_md(paper_dir: &Path, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let Ok(text) = std::fs::read_to_string(paper_dir.join("PAPER.md")) else {
        return Vec::new();
    };
    extract_claims_from_body_text(&text, sidecar)
}

/// Fallback when neither TeX nor `PAPER.md` exists: extract text directly from
/// the paper's local PDF and scan it for in-text citations.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn extract_claims_from_local_pdf(paper_dir: &Path, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let Some(pdf_path) = find_local_pdf(paper_dir) else {
        return Vec::new();
    };
    let Ok(bytes) = std::fs::read(&pdf_path) else {
        return Vec::new();
    };
    let Some(raw) = extract_pdf_text(&bytes) else {
        return Vec::new();
    };
    let reflowed = reflow_pdf_text(&raw);
    extract_claims_from_body_text(&reflowed, sidecar)
}

fn extract_numbered_claims(text: &str, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let by_number: HashMap<usize, &Citation> = sidecar
        .citations
        .iter()
        .filter_map(|c| {
            c.display
                .as_deref()
                .and_then(|d| d.trim_matches(['[', ']']).parse::<usize>().ok())
                .map(|n| (n, c))
        })
        .collect();
    if by_number.is_empty() {
        return Vec::new();
    }
    let mut claims = Vec::new();
    let mut rest = text;
    let mut offset = 0usize;
    while let Some(rel) = find_bracket_marker(rest) {
        let at = offset + rel;
        let sentence = sentence_around(text, at);
        let marker_end = text[at..].find(']').map(|p| at + p).unwrap_or(at);
        let numbers = parse_marker_numbers(&text[at..=marker_end.min(text.len() - 1)]);
        if sentence.chars().count() >= 20 {
            for number in numbers {
                if let Some(citation) = by_number.get(&number) {
                    claims.push(ClaimCandidate {
                        claim_id: String::new(),
                        sentence: sentence.clone(),
                        citation_id: citation.id.clone(),
                    });
                }
            }
        }
        let next = marker_end + 1;
        rest = &text[next.min(text.len())..];
        offset = next;
    }
    claims
}

/// Author-year in-text citations: `(Vaswani et al., 2017)`, `(He & Zhang, 2016)`,
/// `Devlin et al. (2019)` — used by NeurIPS/ICML/ICLR/ACL/Nature papers when
/// bibliography entries carry no `[12]` numbers.
fn extract_author_year_claims(text: &str, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    static AUTHOR_YEAR_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"\b([A-Z][A-Za-z\u{00C0}-\u{024F}'-]{1,24})(?:\s+et\s+al\.?|\s+(?:and|&)\s+[A-Z][A-Za-z\u{00C0}-\u{024F}'-]{1,24})?,?\s*\(?((?:19|20)\d{2})[a-z]?\)?",
        )
        .expect("author-year regex")
    });

    // Map (normalized_first_author_family, year) -> Vec<&Citation>. Only match
    // unambiguous citations (single candidate for that author+year pair).
    let mut by_author_year: HashMap<(String, i32), Vec<&Citation>> = HashMap::new();
    for citation in &sidecar.citations {
        let Some(year) = citation.metadata.year else {
            continue;
        };
        let Some(first) = citation.metadata.authors.first() else {
            continue;
        };
        let Some(family) = author_family_key(first) else {
            continue;
        };
        by_author_year
            .entry((family, year))
            .or_default()
            .push(citation);
    }
    if by_author_year.is_empty() {
        return Vec::new();
    }

    let mut claims = Vec::new();
    for cap in AUTHOR_YEAR_RE.captures_iter(text) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        let Some(author_m) = cap.get(1) else {
            continue;
        };
        let Some(year_m) = cap.get(2) else {
            continue;
        };
        let Ok(year) = year_m.as_str().parse::<i32>() else {
            continue;
        };
        let Some(family) = author_family_key(author_m.as_str()) else {
            continue;
        };
        // Require either a parenthesized year (`Vaswani et al. (2017)`) or a
        // comma/paren context (`(Vaswani et al., 2017)`) so prose phrases
        // like "In 2020" are never confused with citations.
        let matched_str = full.as_str();
        let in_parens = text[..full.start()]
            .rfind(['(', ')'])
            .is_some_and(|pos| text.as_bytes()[pos] == b'(');
        if !matched_str.contains('(') && !matched_str.contains(',') && !in_parens {
            continue;
        }
        let Some(cands) = by_author_year.get(&(family, year)) else {
            continue;
        };
        if cands.len() != 1 {
            continue;
        }
        let sentence = sentence_around(text, full.start());
        if sentence.chars().count() < 20 {
            continue;
        }
        claims.push(ClaimCandidate {
            claim_id: String::new(),
            sentence,
            citation_id: cands[0].id.clone(),
        });
    }
    claims
}

fn author_family_key(author: &str) -> Option<String> {
    let head = author
        .trim()
        .split_once(',')
        .map_or(author.trim(), |(f, _)| f);
    let last = head.split_whitespace().last()?;
    let norm: String = last
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
    (norm.len() >= 2).then_some(norm)
}

/// Byte offset of the first `[N…]`-shaped marker in `text`. A marker must
/// not directly follow a word character, so `array[10]` is not a citation.
fn find_bracket_marker(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'[' {
            i += 1;
            continue;
        }
        if i > 0 && bytes[i - 1].is_ascii_alphanumeric() {
            // Skip this bracket and keep scanning.
            if let Some(close) = text[i..].find(']') {
                i += close + 1;
                continue;
            }
            return None;
        }
        let rest = &text[i..];
        let close = rest.find(']')?;
        let inner = &rest[1..close];
        let looks_like_marker = !inner.is_empty()
            && inner.chars().all(|c| {
                c.is_ascii_digit() || matches!(c, ',' | ';' | ' ' | '-' | '\u{2013}' | '\u{2014}')
            })
            && inner.chars().any(|c| c.is_ascii_digit());
        if looks_like_marker {
            return Some(i);
        }
        i += close + 1;
    }
    None
}

fn parse_marker_numbers(marker: &str) -> Vec<usize> {
    let inner = marker.trim_matches(['[', ']']);
    let mut numbers = Vec::new();
    for part in inner.split([',', ';']) {
        let part = part.trim();
        let range = part
            .split_once('-')
            .or_else(|| part.split_once('\u{2013}'))
            .or_else(|| part.split_once('\u{2014}'));
        if let Some((from, to)) = range {
            if let (Ok(from), Ok(to)) = (from.trim().parse::<usize>(), to.trim().parse::<usize>()) {
                // Expanding a huge range would be nonsense: cap at 10.
                for n in from..=to.min(from + 9) {
                    numbers.push(n);
                }
            }
        } else if let Ok(n) = part.parse::<usize>() {
            numbers.push(n);
        }
    }
    numbers
}

/// What a claim's evidence lookup produced.
#[derive(Debug, Clone)]
pub enum EvidenceOutcome {
    /// Full text was found: `(text, source)`.
    Text(String, EvidenceSource),
    /// The cited paper has no usable full text.
    NoText,
    /// The full text exists but sits behind a paywall or a login wall.
    Paywalled,
    /// The lookup itself failed (network, oversized body, ...) with a
    /// concise reason surfaced to the user.
    Failed(String),
}

/// Directory under a paper's `source/` holding full texts the user attached
/// for individual references (`{citation_id}.pdf|txt|md`).
pub const ATTACHED_EVIDENCE_DIR: &str = "agentero-claim-evidence";

/// File name for a citation's attached full text. Citation ids come from the
/// sidecar and reach this from the renderer, so anything outside a
/// conservative alphabet becomes an underscore — refusing instead would lock
/// out every reference whose key carries a colon (DBLP-style
/// `DBLP:journals-corr-…`). Path separators are still refused outright.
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

/// Store a full text the user supplies for one cited reference. Returns the
/// stored file name.
pub fn attach_claim_evidence(
    vault: &Path,
    paper_path: &str,
    citation_id: &str,
    source: &Path,
) -> Result<String, AppError> {
    let stem = attached_evidence_stem(citation_id)
        .ok_or_else(|| AppError::message("invalid citation id"))?;
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "pdf" | "txt" | "md"))
        .ok_or_else(|| AppError::message("attach a PDF, TXT or Markdown file"))?;
    let dir = vault
        .join(paper_path)
        .join("source")
        .join(ATTACHED_EVIDENCE_DIR);
    std::fs::create_dir_all(&dir)?;
    let file_name = format!("{stem}.{ext}");
    std::fs::copy(source, dir.join(&file_name))?;
    Ok(file_name)
}

/// The attached full text for this reference: `(path, extension)`.
fn attached_evidence_file(
    vault: &Path,
    paper_path: &str,
    citation_id: &str,
) -> Option<(std::path::PathBuf, &'static str)> {
    let stem = attached_evidence_stem(citation_id)?;
    let dir = vault
        .join(paper_path)
        .join("source")
        .join(ATTACHED_EVIDENCE_DIR);
    for ext in ["pdf", "txt", "md"] {
        let path = dir.join(format!("{stem}.{ext}"));
        if path.is_file() {
            return Some((path, ext));
        }
    }
    None
}

/// Vault-relative path of the full text attached for this reference, so the
/// panel can open it next to the claim it settles.
pub fn attached_evidence_rel_path(
    vault: &Path,
    paper_path: &str,
    citation_id: &str,
) -> Option<String> {
    let (path, _) = attached_evidence_file(vault, paper_path, citation_id)?;
    let name = path.file_name()?.to_str()?;
    Some(format!(
        "{}/source/{ATTACHED_EVIDENCE_DIR}/{name}",
        paper_path.trim_matches('/')
    ))
}

/// Text of a full text the user attached for this reference, when there is one.
fn attached_evidence_text(vault: &Path, paper_path: &str, citation_id: &str) -> Option<String> {
    let (path, ext) = attached_evidence_file(vault, paper_path, citation_id)?;
    {
        let Ok(bytes) = std::fs::read(path) else {
            return None;
        };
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
        if let Some(text) = text {
            let trimmed = text.trim();
            if trimmed.chars().count() > 500 {
                return Some(cap_chars(trimmed, MAX_EVIDENCE_CHARS));
            }
        }
    }
    None
}

/// The cited paper's full text for one claim: a full text the user attached
/// for this reference, else a matched library paper's `PAPER.md` (or local
/// PDF), else an open-access PDF (tier-1 `pdf_url`, arXiv PDF, or OpenAlex /
/// Unpaywall OA lookup by DOI).
pub async fn claim_evidence(
    vault: &Path,
    paper_path: &str,
    citation: &Citation,
    matched: Option<&MatchedRecord>,
) -> EvidenceOutcome {
    // A full text the user attached for this reference wins over everything
    // else: it is the one they vouched for.
    if let Some(text) = attached_evidence_text(vault, paper_path, &citation.id) {
        return EvidenceOutcome::Text(text, EvidenceSource::Attached);
    }
    // Library paper: PAPER.md is the derived body text; fall back to extracting
    // the library paper's local PDF when PAPER.md has not been parsed yet.
    if let Some(local) = citation.local_match.as_ref() {
        let local_dir = vault.join(&local.paper_path);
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
    // Mobile builds lack PDFium. Keep local PAPER.md evidence there and
    // avoid fetching a PDF that we cannot read.
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = matched;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let mut saw_paywall = false;
        let mut last_error: Option<String> = None;
        let mut tried: std::collections::HashSet<String> = std::collections::HashSet::new();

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
                    log::warn!(target: "agentero::paper", "claim evidence download failed ({url}): {msg}");
                    last_error = Some(msg);
                }
                PdfAttempt::Empty => {}
            }
        }

        // Only hit OpenAlex / Unpaywall DOI discovery when direct URLs (arXiv
        // PDF, tier-1 matched pdf_url) were absent or failed.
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
                    log::warn!(target: "agentero::paper", "claim evidence download failed ({url}): {msg}");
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

/// Ordered candidate OA PDF URLs known without extra API calls. Prefer the
/// direct arXiv PDF first whenever an arXiv ID is available because conference
/// mirrors (ICLR/NeurIPS/EURASIP) frequently throttle, serve HTML wrappers, or
/// drop streams mid-download.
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
    /// The publisher answered with an auth wall.
    Paywalled,
    Other(String),
}

/// Plain GET with a size cap. Network failures, non-2xx responses and
/// oversized bodies return `Err` so callers can tell "could not fetch" from
/// "the cited paper has no full text"; an auth wall (401/402/403/451 or an
/// HTML landing/login page returned with HTTP 200) is reported separately.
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
        // PDFs are already FlateDecode-compressed; requesting identity avoids
        // `error decoding response body` on servers that mis-frame gzip streams.
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| DownloadError::Other(format!("evidence download: {e}")))?;
    if !response.status().is_success() {
        let status = response.status();
        // 401/402/403/451 mean the paper needs a login or a subscription:
        // tell the user instead of retrying.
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

/// Reflow PDF-extracted line wraps into clean paragraphs (joining single-line
/// wraps and de-hyphenating `word-\nword`) while preserving blank-line
/// paragraph boundaries.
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

/// Split full text into coherent, overlapping passage chunks (~700 chars max)
/// so both Markdown (`PAPER.md`) and hard-wrapped PDF text score reliably
/// without losing sentences split across lines.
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
            // Prefer cutting at a sentence/word boundary near the target window.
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
            // Snap overlap start forward to a word boundary.
            start = (next_start..end)
                .find(|&i| chars[i].is_whitespace())
                .map(|i| i + 1)
                .unwrap_or(end);
        }
    }
    chunks
}

/// The passages of `text` most relevant to `claim`, by weighted distinct
/// content-token overlap (preserving short acronyms like `ViT`/`MAE` and
/// numbers like `75%`/`3.2`, and reflowing PDF line wraps). Empty when
/// nothing overlaps — the model then answers "inconclusive" honestly.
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
    text.split(|c: char| !c.is_alphanumeric())
        .map(|t| t.trim().to_lowercase())
        .filter(|t| {
            let len = t.chars().count();
            let has_digit = t.chars().any(|c| c.is_ascii_digit());
            ((len >= 2 && !STOPWORDS.contains(&t.as_str())) || has_digit)
                && !(len == 1 && !has_digit)
        })
        .collect()
}

/// Whether a model-quoted evidence passage really occurs in the passages we
/// handed the model. Re-wrapping, case, PDF ligatures (`ﬁ`/`ﬂ`), hyphenated
/// line breaks, curly quotes and dashes are tolerated so a cleaned quote still
/// counts; anything else counts as not grounded.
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
    // Expand common PDF ligatures and de-hyphenate hard line breaks before
    // whitespace folding.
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
        // Soft hyphens, zero-width spaces and BOM appear in PDF text extraction.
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

/// Read the citation-check sidecar for tier-2 input (matched records).
pub fn read_check_sidecar_for_claims(
    vault: &Path,
    paper_path: &str,
) -> Option<CitationCheckSidecar> {
    let path = vault
        .join(paper_path)
        .join("source")
        .join(crate::features::paper::analyze::refs::CHECK_SIDECAR_FILE);
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEX: &str = r#"
\section{Introduction}
Deep models learn open-vocabulary segmentation well \cite{openseg, zsseg}.
Earlier work used fixed vocabularies.
CLIP provides strong features \citep{maskclip}.
We build on \citet[AlexNet]{early} and on the transformer of \cite{vit}.
"#;

    fn sidecar_with(keys: &[(&str, &str)]) -> CiteSidecar {
        CiteSidecar {
            schema_version: 1,
            source: crate::features::paper::analyze::refs::CiteSource {
                mode: "bbl".into(),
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
                    source: "bbl".into(),
                    status: "unresolved".into(),
                })
                .collect(),
            messages: Vec::new(),
        }
    }

    #[test]
    fn extracts_claims_from_tex_with_keys() {
        let sidecar = sidecar_with(&[
            ("cite-openseg", "openseg"),
            ("cite-zsseg", "zsseg"),
            ("cite-maskclip", "maskclip"),
            ("cite-vit", "vit"),
        ]);
        let claims = extract_claims_from_tex(&[TEX.to_string()], &sidecar);
        // \cite{openseg, zsseg} produces one claim per key; \citet[AlexNet]{early}
        // has no sidecar entry for "early" and is skipped.
        let pairs: Vec<(&str, &str)> = claims
            .iter()
            .map(|c| (c.citation_id.as_str(), c.sentence.as_str()))
            .collect();
        assert_eq!(claims.len(), 4);
        assert!(pairs.iter().any(|(id, s)| {
            *id == "cite-openseg" && s.contains("open-vocabulary segmentation")
        }));
        // Cite commands render as readable markers, not raw TeX.
        assert!(pairs.iter().any(|(_, s)| s.contains("[openseg; zsseg]")));
        assert!(pairs.iter().all(|(_, s)| !s.contains("\\cite")));
    }

    #[test]
    fn claim_sentences_stop_at_line_breaks_and_survive_abbreviations() {
        let tex = concat!(
            "\\subsection{Setup}\n\n\\textbf{Datasets.}\n",
            "We de-duplicate the pre-training datasets w.r.t. the test sets ",
            "following~\\citet{bit}.\n",
            "We transfer the models to several tasks \\citep{bit}."
        );
        let at = tex.find("\\citet{bit}").expect("first cite");
        let sentence = sentence_around(tex, at);
        assert!(
            sentence.starts_with("We de-duplicate"),
            "sentence started at {sentence:?}"
        );
        assert!(
            !sentence.contains("Setup"),
            "the heading leaked into the claim: {sentence:?}"
        );
        assert!(
            !sentence.contains("We transfer"),
            "sentence ran into the next one: {sentence:?}"
        );
        // "et al." and initials do not cut a sentence short.
        let tex = "A. Vaswani et al. showed that attention works \\cite{a}. Next.";
        let at = tex.find("\\cite{a}").expect("cite");
        assert!(sentence_around(tex, at).contains("attention works"));
    }

    #[test]
    fn a_claim_never_spans_two_source_files() {
        let sidecar = sidecar_with(&[("cite-a", "a")]);
        let first = "Earlier work used fixed vocabularies.".to_string();
        let second = "Deep models segment anything \\cite{a}.".to_string();
        let claims = extract_claims_from_tex(&[first, second], &sidecar);
        assert_eq!(claims.len(), 1);
        assert!(
            claims[0].sentence.starts_with("Deep models"),
            "the previous file leaked in: {:?}",
            claims[0].sentence
        );
    }

    #[test]
    fn bracket_marker_numbers_parse_ranges_and_lists() {
        assert_eq!(parse_marker_numbers("[12]"), vec![12]);
        assert_eq!(parse_marker_numbers("[12, 15]"), vec![12, 15]);
        assert_eq!(parse_marker_numbers("[12-14]"), vec![12, 13, 14]);
        assert!(parse_marker_numbers("[abc]").is_empty());
    }

    #[test]
    fn top_passages_scores_by_token_overlap() {
        let text = "irrelevant paragraph about cooking recipes and nothing else at all whatsoever here to pass length.\n\nOpen-vocabulary segmentation benefits from CLIP features and large-scale pretraining on image-text pairs.\n\nAnother unrelated paragraph discussing the weather in Copenhagen during winter months.";
        let passages = top_passages("CLIP features help open-vocabulary segmentation.", text, 2);
        assert_eq!(passages.len(), 1);
        assert!(passages[0].contains("Open-vocabulary segmentation"));
    }

    #[test]
    fn find_bracket_marker_skips_non_citations() {
        assert_eq!(find_bracket_marker("array[10] then [3]"), Some(15));
        assert_eq!(find_bracket_marker("no markers here"), None);
        // Markdown links and footnotes are not citation markers.
        assert_eq!(find_bracket_marker("[see figure] and [5]"), Some(17));
    }

    #[test]
    fn quote_is_grounded_tolerates_rewrapping_but_not_fabrication() {
        let passages = vec![
            "Open-vocabulary segmentation benefits from CLIP features and large-scale pretraining."
                .to_string(),
        ];
        // Re-wrapped and case-shifted quotes still count as grounded.
        assert!(quote_is_grounded(
            "benefits from CLIP features\nand large-scale pretraining",
            &passages
        ));
        assert!(quote_is_grounded("BENEFITS FROM CLIP FEATURES", &passages));
        // A quote that is not in the passages is not grounded.
        assert!(!quote_is_grounded(
            "benefits from diffusion features",
            &passages
        ));
        assert!(!quote_is_grounded("   ", &passages));
    }

    #[test]
    fn attached_evidence_is_stored_and_read_back() {
        let dir = tempfile::tempdir().expect("temp dir");
        let vault = dir.path();
        let source = vault.join("full-text.txt");
        std::fs::write(&source, "x".repeat(600)).expect("write source");

        let stored =
            attach_claim_evidence(vault, "papers/demo", "cite-doe2020", &source).expect("attach");
        assert_eq!(stored, "cite-doe2020.txt");
        assert!(vault
            .join("papers/demo/source/agentero-claim-evidence/cite-doe2020.txt")
            .is_file());
        let text = attached_evidence_text(vault, "papers/demo", "cite-doe2020").expect("text");
        assert_eq!(text.chars().count(), 600);

        // Path separators in the id and unsupported file types are refused.
        assert!(attach_claim_evidence(vault, "papers/demo", "../escape", &source).is_err());
        let docx = vault.join("paper.docx");
        std::fs::write(&docx, "x").expect("write docx");
        assert!(attach_claim_evidence(vault, "papers/demo", "cite-doe2020", &docx).is_err());
        // Nothing attached for another reference.
        assert!(attached_evidence_text(vault, "papers/demo", "cite-other").is_none());
    }

    #[test]
    fn a_colon_in_the_citation_id_does_not_block_an_attachment() {
        let dir = tempfile::tempdir().expect("temp dir");
        let vault = dir.path();
        let source = vault.join("full-text.md");
        std::fs::write(&source, "x".repeat(600)).expect("write source");

        let id = "cite-DBLP:journals-corr-BritzGLL17";
        let stored = attach_claim_evidence(vault, "papers/demo", id, &source).expect("attach");
        assert_eq!(stored, "cite-DBLP_journals-corr-BritzGLL17.md");
        assert_eq!(
            attached_evidence_rel_path(vault, "papers/demo", id).as_deref(),
            Some(
                "papers/demo/source/agentero-claim-evidence/cite-DBLP_journals-corr-BritzGLL17.md"
            )
        );
        assert!(attached_evidence_text(vault, "papers/demo", id).is_some());
    }

    #[test]
    fn skips_commented_tex_and_reads_nested_section_files() {
        let dir = tempfile::tempdir().expect("temp dir");
        let source = dir.path().join("papers/demo/source");
        std::fs::create_dir_all(source.join("sections")).expect("create sections");
        std::fs::write(
            source.join("main.tex"),
            "\\documentclass{article}\n% \\cite{ignored}\n\\input{sections/intro}\n",
        )
        .expect("write main");
        std::fs::write(
            source.join("sections/intro.tex"),
            "Masked autoencoders mask 75\\% of patches during pretraining \\parencite{mae}.\n",
        )
        .expect("write intro");
        let sidecar = sidecar_with(&[("cite-ignored", "ignored"), ("cite-mae", "mae")]);
        let claims = extract_claims(dir.path(), "papers/demo", &sidecar);
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].citation_id, "cite-mae");
    }

    #[test]
    fn bracket_markers_handle_unicode_dashes_and_stop_before_references() {
        assert_eq!(parse_marker_numbers("[12\u{2013}14]"), vec![12, 13, 14]);
        assert_eq!(parse_marker_numbers("[3; 7]"), vec![3, 7]);
        let mut sidecar = sidecar_with(&[("c1", "k1")]);
        sidecar.citations[0].display = Some("[1]".into());
        let body = format!(
            "{}\n\n## References\n\n[1] A. Vaswani et al. Attention Is All You Need. NeurIPS 2017.\n",
            "Introductory prose explaining why self-attention replaces recurrence cleanly [1]. ".repeat(3)
        );
        let claims = extract_claims_from_body_text(&body, &sidecar);
        assert!(claims.iter().all(|c| !c.sentence.contains("NeurIPS 2017")));
        assert!(!claims.is_empty());
    }

    #[test]
    fn extracts_author_year_claims_when_citations_are_unnumbered() {
        let mut sidecar = sidecar_with(&[("c-vaswani", "vaswani2017"), ("c-devlin", "devlin2019")]);
        sidecar.citations[0].metadata.authors = vec!["Ashish Vaswani".into()];
        sidecar.citations[0].metadata.year = Some(2017);
        sidecar.citations[1].metadata.authors = vec!["Jacob Devlin".into()];
        sidecar.citations[1].metadata.year = Some(2019);
        let text = "Transformers rely purely on attention mechanisms (Vaswani et al., 2017). Later, Devlin et al. (2019) showed bidirectional pre-training improves language tasks.";
        let claims = extract_claims_from_body_text(text, &sidecar);
        let ids: Vec<&str> = claims.iter().map(|c| c.citation_id.as_str()).collect();
        assert_eq!(ids, vec!["c-vaswani", "c-devlin"]);
    }

    #[test]
    fn top_passages_reflows_pdf_lines_and_keeps_acronyms_and_numbers() {
        let pdf_like = "Masked Autoencoders (MAE) mask\n75% of the input image patches\nand feed only the visible 49 tokens\ninto the ViT encoder during pre-\ntraining for high efficiency.\n\nUnrelated appendix discussing compiler flags and memory allocators in embedded systems.";
        let passages = top_passages("MAE masks 75% of patches for the ViT encoder.", pdf_like, 2);
        assert_eq!(passages.len(), 1);
        assert!(passages[0].contains("pretraining"));
        assert!(passages[0].contains("75%"));
    }

    #[test]
    fn quote_is_grounded_handles_pdf_ligatures_hyphens_and_smart_quotes() {
        let passages = vec![
            "Our \u{201c}ef\u{fb01}cient\u{201d} segmen-\ntation pipeline achieves a 3.2% gain\u{2014}outperforming prior work.".to_string(),
        ];
        assert!(quote_is_grounded(
            "\"efficient\" segmentation pipeline achieves a 3.2% gain-outperforming prior work",
            &passages
        ));
    }

    #[test]
    fn tex_preprocessing_strips_tables_figures_and_section_headings() {
        let tex = r#"
\section{Training Formulation and Supervision}
\label{sec:train}
Multi-task audio pretraining improves general audio understanding~\citep{gama}.
\begin{table}[!htbp]
\caption{Core Evaluation Datasets}
\label{tab:eval}
\begin{tabularx}{\linewidth}{@{}l X@{}}
Choice & CochlScene~\citep{cochl}, NSynth~\citep{nsynth}.
\end{tabularx}
\end{table}
"#;
        let sidecar = sidecar_with(&[
            ("cite-gama", "gama"),
            ("cite-cochl", "cochl"),
            ("cite-nsynth", "nsynth"),
        ]);
        let claims = extract_claims_from_tex(&[tex.to_string()], &sidecar);
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].citation_id, "cite-gama");
        assert!(!claims[0].sentence.contains("Training Formulation"));
        assert!(!claims[0].sentence.contains("tabularx"));
    }

    #[test]
    fn direct_oa_urls_prefer_arxiv_pdf_before_mirror_url() {
        let mut sidecar = sidecar_with(&[("cite-1", "k1")]);
        sidecar.citations[0].metadata.arxiv_id = Some("2204.09634".into());
        let matched = MatchedRecord {
            title: "Clotho-AQA".into(),
            authors: vec![],
            year: Some(2022),
            venue: Some("EUSIPCO".into()),
            doi: Some("10.23919/eusipco.2022".into()),
            arxiv_id: None,
            pdf_url: Some("https://eurasip.org/Proceedings/0001140.pdf".into()),
            source: "openalex".into(),
        };
        let urls = direct_open_access_pdf_urls(&sidecar.citations[0], Some(&matched));
        assert_eq!(
            urls,
            vec![
                "https://arxiv.org/pdf/2204.09634".to_string(),
                "https://eurasip.org/Proceedings/0001140.pdf".to_string(),
            ]
        );
    }
}
