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

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::features::paper::analyze::refs::latex;
use crate::features::paper::analyze::refs::{Citation, CiteSidecar};
use crate::features::paper::analyze::refs::{CitationCheckSidecar, MatchedRecord};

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

/// Cite commands whose `{…}` holds bibliography keys. Order matters only
/// for the longest-match rule in [`find_cite_commands`].
const CITE_COMMANDS: &[&str] = &["citep", "citet", "citealt", "citealp", "cite"];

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
/// Hard cap on evidence text handed to the model.
const MAX_EVIDENCE_CHARS: usize = 24_000;
/// PDFs above this size are skipped (open-access links occasionally point
/// at scanned monographs).
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_PDF_BYTES: u64 = 20 * 1024 * 1024;

/// Extract claim/reference pairs from the paper's TeX sources (preferred)
/// or `PAPER.md` (`[N]` markers). Deduplicates repeated sentences; the
/// order follows the document.
pub fn extract_claims(
    vault: &Path,
    paper_path: &str,
    sidecar: &CiteSidecar,
) -> Vec<ClaimCandidate> {
    let paper_dir = vault.join(paper_path);
    let tex = collect_tex_sources(&paper_dir);
    let claims = if !tex.is_empty() {
        extract_claims_from_tex(&tex, sidecar)
    } else {
        extract_claims_from_paper_md(&paper_dir, sidecar)
    };
    // Keep the first occurrence of an identical (sentence, citation) pair:
    // templates and conditionals can repeat a sentence verbatim.
    let mut seen = HashSet::new();
    claims
        .into_iter()
        .enumerate()
        .filter(|(_, claim)| seen.insert((claim.sentence.clone(), claim.citation_id.clone())))
        .map(|(index, mut claim)| {
            claim.claim_id = format!("claim-{}", index + 1);
            claim
        })
        .take(MAX_CLAIMS)
        .collect()
}

/// `.tex` / `.ltx` sources of the paper, main file first by name heuristic.
fn collect_tex_sources(paper_dir: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let source = paper_dir.join("source");
    let root = if source.is_dir() {
        source
    } else {
        paper_dir.to_path_buf()
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_tex = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("tex") || e.eq_ignore_ascii_case("ltx"));
        if !is_tex {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(&path) {
            files.push(text);
        }
    }
    // Main file first so claims follow document order.
    files.sort_by_key(|text| !text.contains("\\documentclass"));
    files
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
        // Skip \cite-style commands; other commands advance cheaply. Match
        // the longest command so `citep`/`citet` are not eaten by `cite`.
        let rest = &text[i + 1..];
        let command = CITE_COMMANDS
            .iter()
            .filter(|cmd| rest.starts_with(**cmd))
            .max_by_key(|cmd| cmd.len())
            .copied();
        let Some(command) = command else {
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
            if let Some(command) = CITE_COMMANDS
                .iter()
                .find(|cmd| rest.starts_with(**cmd))
                .copied()
            {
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
    for text in sources {
        for occurrence in find_cite_commands(text) {
            let sentence = sentence_around(text, occurrence.at);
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

/// PAPER.md path: `[12]`, `[12, 15]` and `[12-15]` markers map to numbered
/// citations (`display == "[12]"`).
fn extract_claims_from_paper_md(paper_dir: &Path, sidecar: &CiteSidecar) -> Vec<ClaimCandidate> {
    let Ok(text) = std::fs::read_to_string(paper_dir.join("PAPER.md")) else {
        return Vec::new();
    };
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
    let mut claims = Vec::new();
    let mut rest = text.as_str();
    let mut offset = 0usize;
    while let Some(rel) = find_bracket_marker(rest) {
        let at = offset + rel;
        let sentence = sentence_around(&text, at);
        // All numbers inside the marker become claim/reference pairs.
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
            && inner
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, ',' | ' ' | '-'))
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
    for part in inner.split(',') {
        let part = part.trim();
        if let Some((from, to)) = part.split_once('-') {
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
pub enum EvidenceOutcome {
    /// Full text was found: `(text, source)`.
    Text(String, EvidenceSource),
    /// The cited paper has no usable full text.
    NoText,
    /// The full text exists but sits behind a paywall or a login wall.
    Paywalled,
    /// The lookup itself failed (network, oversized body, ...).
    Failed,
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
/// for this reference, else a matched library paper's `PAPER.md`, else the
/// open-access PDF recorded by the tier-1 match.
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
    // Library paper: PAPER.md is the derived body text.
    if let Some(local) = citation.local_match.as_ref() {
        let paper_md = vault.join(&local.paper_path).join("PAPER.md");
        if let Ok(text) = std::fs::read_to_string(&paper_md) {
            let trimmed = text.trim();
            if trimmed.chars().count() > 500 {
                return EvidenceOutcome::Text(
                    cap_chars(trimmed, MAX_EVIDENCE_CHARS),
                    EvidenceSource::Library,
                );
            }
        }
    }
    // Mobile builds lack PDFium. Keep local PAPER.md evidence there and
    // avoid fetching a PDF that we cannot read.
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = matched;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if let Some(url) = matched
        .and_then(|m| m.pdf_url.as_deref())
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        match download_pdf(url).await {
            Ok(bytes) => {
                if let Some(text) = extract_pdf_text(&bytes) {
                    let trimmed = text.trim();
                    if trimmed.chars().count() > 500 {
                        return EvidenceOutcome::Text(
                            cap_chars(trimmed, MAX_EVIDENCE_CHARS),
                            EvidenceSource::OpenAccessPdf,
                        );
                    }
                }
            }
            Err(DownloadError::Paywalled) => return EvidenceOutcome::Paywalled,
            Err(DownloadError::Other(message)) => {
                log::warn!(target: "agentero::paper", "claim evidence download failed: {message}");
                return EvidenceOutcome::Failed;
            }
        }
    }
    EvidenceOutcome::NoText
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
enum DownloadError {
    /// The publisher answered with an auth wall.
    Paywalled,
    Other(String),
}

/// Plain GET with a size cap. Network failures, non-2xx responses and
/// oversized bodies return `Err` so callers can tell "could not fetch" from
/// "the cited paper has no full text"; an auth wall is reported separately.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
async fn download_pdf(url: &str) -> Result<Vec<u8>, DownloadError> {
    let client = crate::http::client_with(
        std::time::Duration::from_secs(60),
        4,
        crate::http::USER_AGENT,
    )
    .map_err(|e| DownloadError::Other(e.to_string()))?;
    let mut response = client
        .get(url)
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
    Ok(bytes)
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
                .join("\n")
        })
}

fn cap_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// The passages of `text` most relevant to `claim`, by content-token
/// overlap (cheap, deterministic, no index needed). Empty when nothing
/// overlaps — the model then answers "inconclusive" honestly.
pub fn top_passages(claim: &str, text: &str, max_passages: usize) -> Vec<String> {
    let claim_tokens: HashSet<String> = tokenize(claim).into_iter().collect();
    if claim_tokens.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(usize, &str)> = text
        .split('\n')
        .map(|p| p.trim())
        .filter(|p| p.chars().count() > 60)
        .map(|p| {
            let score = tokenize(p)
                .into_iter()
                .filter(|t| claim_tokens.contains(t))
                .count();
            (score, p)
        })
        .filter(|(score, _)| *score >= 3)
        .collect();
    scored.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let mut out: Vec<String> = Vec::new();
    let mut total = 0usize;
    for (_, passage) in scored {
        if out.len() >= max_passages || total > 6000 {
            break;
        }
        let len = passage.chars().count();
        if total + len > 7500 && !out.is_empty() {
            break;
        }
        total += len;
        out.push(passage.to_string());
    }
    out
}

fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .map(|t| t.trim().to_lowercase())
        .filter(|t| t.chars().count() > 3 && !STOPWORDS.contains(&t.as_str()))
        .collect()
}

/// Whether a model-quoted evidence passage really occurs in the passages we
/// handed the model. Re-wrapping, case and soft-hyphen drift is tolerated so a
/// re-flowed quote still counts; anything else counts as not grounded.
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
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        // Soft hyphens and zero-width spaces appear in PDF text extraction.
        if ch == '\u{00ad}' || ch == '\u{200b}' {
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
}
