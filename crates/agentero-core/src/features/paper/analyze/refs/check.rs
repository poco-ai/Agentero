//! Citation existence checking (#1366, tier 1 of the Antigravity-style
//! two-tier audit): every reference in the cite sidecar is resolved against
//! Semantic Scholar → Crossref → OpenAlex and compared field by field,
//! flagging likely hallucinated references and minor attribute drift.
//! Results persist to the rebuildable sidecar
//! `{paper}/source/agentero-citation-check.json`.
//!
//! The claim-entailment tier (LLM reading the cited full texts) is future
//! work and will extend the same sidecar schema.

use std::path::Path;

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::error::AppError;
use crate::features::paper::scholar_api::scoring::{title_similarity, title_similarity_key};
use crate::features::paper::scholar_api::sources::crossref::CrossrefApi;
use crate::features::paper::scholar_api::sources::openalex::OpenAlexApi;
use crate::features::paper::scholar_api::sources::semantic_scholar::SemanticScholarApi;
use crate::features::paper::scholar_api::traits::AcademicApi;
use crate::features::paper::scholar_api::{ApiError, ApiPaper, ApiQuery};

pub const CHECK_SIDECAR_FILE: &str = "agentero-citation-check.json";
pub const CHECK_SCHEMA_VERSION: u32 = 1;

/// How many references are resolved concurrently. The scholar_api client
/// already polices total HTTP concurrency (global semaphore of 4); this only
/// keeps the pipeline moving while one lookup waits on the network.
const RESOLVE_CONCURRENCY: usize = 3;

/// The authoritative record a reference matched, for "use the correct
/// reference" fixes, deep links and (tier 2) evidence full texts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MatchedRecord {
    pub title: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    /// Open-access PDF, when the source knows one; tier-2 claim checks
    /// download it as evidence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_url: Option<String>,
    /// `s2` | `crossref` | `openalex`.
    pub source: String,
}

/// One finding on a reference: a machine field code (`title`, `year`,
/// `venue`, `authors`, `doi`, `not-found`, `error`) plus a human sentence.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckIssue {
    pub field: String,
    pub message: String,
}

/// Verdict for one reference: `verified` (matched, fields agree),
/// `minor` (matched, attributes drift), `major` (no match / conflicting
/// identity) or `error` (lookup failed, retryable).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckEntry {
    /// Matches `Citation.id` in the cite sidecar.
    pub citation_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<CitationCheckIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<MatchedRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckSummary {
    pub total: usize,
    pub verified: usize,
    pub minor: usize,
    pub major: usize,
    /// References whose lookups failed (network / rate limit); retryable.
    pub failed: usize,
}

/// Verdict for one in-text claim's attribution to a reference (tier 2):
/// `supported` | `contradicted` | `inconclusive` | `no-text` | `error`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCheckEntry {
    pub claim_id: String,
    /// The in-text claim sentence, cite markers rendered as `[key]`.
    pub sentence: String,
    /// Sidecar citation id the claim is attributed to.
    pub citation_id: String,
    pub verdict: String,
    /// Verbatim passage from the cited paper that settles the verdict.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    /// `library` (the matched paper's PAPER.md), `open-access-pdf` or
    /// `attached` (a full text the user supplied for this reference).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_source: Option<String>,
    /// Vault-relative path of the full text the evidence came from, when the
    /// user attached one; the panel opens it at the quoted passage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCheckSummary {
    pub total: usize,
    pub supported: usize,
    pub contradicted: usize,
    /// The model could not tell from the available text.
    pub inconclusive: usize,
    /// No full text was available for the cited reference.
    pub no_text: usize,
    /// Verification requests that failed (network / provider).
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckSidecar {
    pub schema_version: u32,
    pub generated_at: String,
    pub summary: CitationCheckSummary,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<CitationCheckEntry>,
    /// Tier-2 claim verdicts, filled by the claim-check job.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub claims: Vec<ClaimCheckEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_summary: Option<ClaimCheckSummary>,
}

/// Cancellation + progress hooks for the job runner. Owned (`Arc`) so the
/// checking future can be `'static`.
pub struct CheckHooks {
    pub cancelled: Option<std::sync::Arc<dyn Fn() -> bool + Send + Sync>>,
    /// `(done, total)` after each settled reference.
    pub progress: Option<std::sync::Arc<dyn Fn(usize, usize) + Send + Sync>>,
}

/// Read the persisted check sidecar; `None` when the check has not run yet.
pub fn read_check_sidecar(path: &Path) -> Option<CitationCheckSidecar> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_check_sidecar(path: &Path, sidecar: &CitationCheckSidecar) -> Result<(), AppError> {
    // Plain write, matching the cite sidecar: rebuildable state, and a
    // tmp+rename would surface as an unverified-rename watcher toast.
    std::fs::write(path, serde_json::to_string_pretty(sidecar)?)?;
    Ok(())
}

/// Merge tier-2 claim verdicts into the check sidecar, creating an empty
/// tier-1 sidecar when the reference check has not run yet.
pub fn merge_claims_into_sidecar(
    path: &Path,
    claims: Vec<ClaimCheckEntry>,
    summary: &ClaimCheckSummary,
) -> Result<CitationCheckSidecar, AppError> {
    let mut sidecar = read_check_sidecar(path).unwrap_or_else(|| CitationCheckSidecar {
        schema_version: CHECK_SCHEMA_VERSION,
        generated_at: crate::time::now_rfc3339_millis(),
        summary: CitationCheckSummary::default(),
        entries: Vec::new(),
        claims: Vec::new(),
        claim_summary: None,
    });
    sidecar.claims = claims;
    sidecar.claim_summary = Some(summary.clone());
    write_check_sidecar(path, &sidecar)?;
    Ok(sidecar)
}

/// Which identifier produced the authoritative match. DOI / arXiv matches
/// establish identity outright; title matches leave room for a conflicting
/// DOI, which then escalates to a major finding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MatchBasis {
    Doi,
    Arxiv,
    Title,
}

/// Best-effort title extracted from a raw bibliography entry — the middle
/// sentence of `"Authors. Title. In Venue, year."`. Good enough to search
/// with **and to verify a match against**, which a full raw citation is not.
fn raw_title_guess(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let mut sentences = raw.split(". ").filter(|part| !part.trim().is_empty());
    // Leading author sentence ("N. Author and F. Author").
    sentences.next()?;
    for candidate in sentences {
        let candidate = candidate.trim().trim_end_matches('.');
        if candidate.chars().count() < 8 {
            continue; // initials / stray fragments
        }
        let lower = candidate.to_lowercase();
        if lower == "et al" || lower.ends_with(" et al") {
            continue; // Author list continuation, not a title.
        }
        if lower.starts_with("in ")
            || lower.starts_with("proceedings ")
            || lower.starts_with("proc ")
        {
            // The venue sentence started: no title follows.
            return None;
        }
        return Some(candidate.to_string());
    }
    None
}

/// Resolve one reference against Semantic Scholar → Crossref → OpenAlex.
/// Returns the matched record (plus which identifier matched) or `None`
/// when no source knows the reference; `Err` only when every source that
/// could answer failed (network / rate limit).
async fn resolve_reference(
    citation: &super::Citation,
) -> Result<Option<(ApiPaper, &'static str, MatchBasis)>, ResolveFailure> {
    let m = &citation.metadata;
    let doi = m.doi.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let arxiv = m
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let s2 = SemanticScholarApi;
    // Track whether any source actually answered: "all calls errored" must
    // surface as a retryable lookup failure, not as "reference not found".
    let mut answered = false;
    let mut last_error: Option<ApiError> = None;

    if let Some(doi) = doi {
        for (api, source) in [
            (&s2 as &dyn AcademicApi, "s2"),
            (&CrossrefApi as &dyn AcademicApi, "crossref"),
            (&OpenAlexApi as &dyn AcademicApi, "openalex"),
        ] {
            match api.fetch(&ApiQuery::Doi(doi.to_string())).await {
                Ok(rows) => {
                    answered = true;
                    if let Some(first) = rows.into_iter().next() {
                        return Ok(Some((first, source, MatchBasis::Doi)));
                    }
                }
                // "No such identifier" is an answer: when every source says
                // so, the reference is not a lookup failure but a fake.
                Err(ApiError::NotFound) => answered = true,
                Err(e) => last_error = Some(e),
            }
        }
    } else if let Some(arxiv) = arxiv {
        // Semantic Scholar is the only source that fetches by arXiv id.
        match s2.fetch(&ApiQuery::ArxivId(arxiv.to_string())).await {
            Ok(rows) => {
                answered = true;
                if let Some(first) = rows.into_iter().next() {
                    return Ok(Some((first, "s2", MatchBasis::Arxiv)));
                }
            }
            Err(ApiError::NotFound) => answered = true,
            Err(e) => last_error = Some(e),
        }
    }

    // Title match. The verification title is the metadata title, or the
    // middle sentence of a raw bibliography entry; without one, search
    // results cannot be verified and only an identifier-backed
    // Semantic Scholar match is trustworthy.
    let comparison_title: Option<String> = m
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| citation.raw.as_deref().and_then(raw_title_guess));
    let query = comparison_title.clone().or_else(|| {
        citation
            .raw
            .as_deref()
            .map(|raw| raw.trim().chars().take(300).collect::<String>())
            .filter(|s| !s.is_empty())
    });
    let Some(query) = query else {
        return Ok(None);
    };

    // A same-titled record by a different first author is a different work —
    // the databases return book chapters, repository copies and citing papers
    // for a famous title. Keep looking, and remember that we saw one so the
    // verdict can say the reference could not be confirmed instead of
    // reporting drift against a paper the author never cited.
    let mut unconfirmed: Option<String> = None;
    let mut s2_title_done = false;
    // The first acceptable record is not always the right one: repositories
    // and book chapters carry the same title and authors. Keep it, but keep
    // looking for a record whose venue is the one the author cited.
    let mut venue_mismatch: Option<(ApiPaper, &'static str)> = None;

    match SemanticScholarApi.search_match(&query).await {
        Ok(Some(paper)) => {
            answered = true;
            s2_title_done = true;
            // Acceptance: with a verification title, S2's best match must clear
            // the similarity gate — identifiers alone cannot excuse a wrong
            // match. Without one, require identifiers so an unrelated match
            // cannot silently verify a raw-only reference.
            let solid = paper.identifiers.doi.is_some() || paper.identifiers.arxiv_id.is_some();
            let accept = match comparison_title.as_deref() {
                Some(title) => {
                    title_similarity(
                        &title_similarity_key(title),
                        &title_similarity_key(&paper.title),
                    ) >= 70
                }
                None => solid,
            };
            if accept {
                match unconfirmed_reason(citation, &paper) {
                    None if venue_agrees(citation, &paper) => {
                        return Ok(Some((paper, "s2", MatchBasis::Title)));
                    }
                    None => {
                        venue_mismatch.get_or_insert((paper, "s2"));
                    }
                    Some(reason) => unconfirmed = Some(unconfirmed_note(&paper, reason)),
                }
            }
        }
        // The match endpoint answers 404 when it knows no such title: that is
        // an answer, and a second S2 title search only spends rate-limit budget.
        Ok(None) | Err(ApiError::NotFound) => {
            answered = true;
            s2_title_done = true;
        }
        Err(e) => last_error = Some(e),
    }

    // Search-result fallbacks are only meaningful with a verification title
    // to score against; a bare raw-citation query returns loosely related
    // records that must never be accepted unverified.
    if let Some(title) = comparison_title.as_deref() {
        let local_key = title_similarity_key(title);
        for (api, source) in [
            (&s2 as &dyn AcademicApi, "s2"),
            (&CrossrefApi as &dyn AcademicApi, "crossref"),
            (&OpenAlexApi as &dyn AcademicApi, "openalex"),
        ] {
            if source == "s2" && s2_title_done {
                continue;
            }
            match api.fetch(&ApiQuery::Title(query.clone())).await {
                Ok(rows) => {
                    answered = true;
                    if source == "s2" {
                        s2_title_done = true;
                    }
                    let best = rows
                        .into_iter()
                        .filter(|paper| {
                            title_similarity(&local_key, &title_similarity_key(&paper.title)) >= 80
                        })
                        .max_by_key(|paper| {
                            title_similarity(&local_key, &title_similarity_key(&paper.title))
                        });
                    if let Some(paper) = best {
                        match unconfirmed_reason(citation, &paper) {
                            None if venue_agrees(citation, &paper) => {
                                return Ok(Some((paper, source, MatchBasis::Title)));
                            }
                            None => {
                                venue_mismatch.get_or_insert((paper, source));
                            }
                            Some(reason) => {
                                unconfirmed.get_or_insert_with(|| unconfirmed_note(&paper, reason));
                            }
                        }
                    }
                }
                Err(ApiError::NotFound) => answered = true,
                Err(e) => last_error = Some(e),
            }
        }
    }
    if let Some((paper, source)) = venue_mismatch {
        return Ok(Some((paper, source, MatchBasis::Title)));
    }
    // A source that asked us to come back later means "unknown", not "not
    // found": surface a retryable failure instead of a red verdict.
    if last_error.as_ref().is_some_and(is_transient) {
        return Err(ResolveFailure::Transient(
            last_error.expect("checked").into(),
        ));
    }
    if let Some(note) = unconfirmed {
        return Err(ResolveFailure::Unconfirmed(note));
    }
    if !answered {
        if let Some(error) = last_error {
            return Err(ResolveFailure::Other(error.into()));
        }
    }
    Ok(None)
}

/// True when a source asked us to come back later instead of answering.
fn is_transient(error: &ApiError) -> bool {
    matches!(error, ApiError::RateLimited | ApiError::Unavailable(_))
}

/// A title match only counts when the first author is the cited one. Either
/// side may be missing (an institutional author, a stripped record), which
/// cannot be held against the citation.
fn same_first_author(citation: &super::Citation, paper: &ApiPaper) -> bool {
    match (
        citation
            .metadata
            .authors
            .first()
            .and_then(|author| first_author_family(author)),
        paper
            .authors
            .first()
            .and_then(|author| first_author_family(author)),
    ) {
        (Some(local), Some(remote)) => local == remote,
        _ => true,
    }
}

/// True when the record's venue is the one the author cited, or when either
/// side has no venue to compare.
fn venue_agrees(citation: &super::Citation, paper: &ApiPaper) -> bool {
    match (
        citation
            .metadata
            .venue
            .as_deref()
            .map(str::trim)
            .filter(|venue| !venue.is_empty()),
        paper
            .venue
            .as_deref()
            .map(str::trim)
            .filter(|venue| !venue.is_empty()),
    ) {
        (Some(local), Some(remote)) => same_venue(local, remote),
        _ => true,
    }
}

/// A title search that lands on a record from another year is a different
/// work — a reprint, a book chapter, a paper citing the famous one — not this
/// reference. Preprint and published versions stay within a couple of years.
fn same_year(citation: &super::Citation, paper: &ApiPaper) -> bool {
    match (
        citation.metadata.year,
        paper.year.filter(|year| (1900..=2100).contains(year)),
    ) {
        (Some(local), Some(remote)) => (local - remote).abs() <= 2,
        _ => true,
    }
}

/// Why a record that matched the title is not the cited work, in the reader's
/// words; `None` when nothing speaks against it.
fn unconfirmed_reason(citation: &super::Citation, paper: &ApiPaper) -> Option<String> {
    if !same_first_author(citation, paper) {
        return Some(format!(
            "its first author is {}",
            paper
                .authors
                .first()
                .map(String::as_str)
                .unwrap_or("unknown")
        ));
    }
    if !same_year(citation, paper) {
        return Some(format!(
            "it was published in {}",
            paper.year.unwrap_or_default()
        ));
    }
    None
}

fn unconfirmed_note(paper: &ApiPaper, reason: String) -> String {
    format!(
        "a record titled \u{201c}{}\u{201d} exists, but {reason} \u{2014} the reference could not be confirmed",
        paper.title,
    )
}

/// Why one reference could not be resolved. A source that asked us to come
/// back later is worth another attempt; anything else is final.
enum ResolveFailure {
    Transient(AppError),
    /// A same-titled record exists, but it is not the cited work.
    Unconfirmed(String),
    Other(AppError),
}

impl ResolveFailure {
    fn into_message(self) -> String {
        match self {
            Self::Transient(error) | Self::Other(error) => error.to_string(),
            Self::Unconfirmed(note) => note,
        }
    }
}

/// Wait before each in-run retry of a lookup the source asked us to repeat.
const RATE_LIMIT_BACKOFF: [std::time::Duration; 3] = [
    std::time::Duration::from_millis(1500),
    std::time::Duration::from_millis(4000),
    std::time::Duration::from_millis(10_000),
];

/// Retry a throttled lookup inside the run. Filing it as a failed reference
/// would hand the user a red "lookup failed" they can only clear by re-running
/// the check a minute later — which is what the databases ask for anyway.
/// Cancelling ends the retries immediately.
async fn with_rate_limit_retry<T, F, Fut>(
    mut lookup: F,
    cancelled: &Option<std::sync::Arc<dyn Fn() -> bool + Send + Sync>>,
    backoff: &[std::time::Duration],
) -> Result<T, ResolveFailure>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, ResolveFailure>>,
{
    let mut attempt = 0;
    loop {
        match lookup().await {
            Err(ResolveFailure::Transient(error)) if attempt < backoff.len() => {
                if cancelled
                    .as_ref()
                    .is_some_and(|is_cancelled| is_cancelled())
                {
                    return Err(ResolveFailure::Transient(error));
                }
                tokio::time::sleep(backoff[attempt]).await;
                attempt += 1;
            }
            other => return other,
        }
    }
}

/// First author's family name, normalized for comparison. Handles both
/// "Last, First" (BibTeX) and "First [Middle] Last" (API display names):
/// the family is the **last** whitespace token of the pre-comma part (or of
/// the whole string when there is no comma), so "Ashish Vaswani" and
/// "Vaswani, Ashish" both yield `vaswani`, and "Wil van der Aalst" and
/// "van der Aalst, Wil" both yield `aalst`.
fn first_author_family(author: &str) -> Option<String> {
    let author = author.trim();
    if author.is_empty() {
        return None;
    }
    let head = author.split_once(',').map_or(author, |(family, _)| family);
    let family = head.split_whitespace().last()?;
    let lowered = family.to_lowercase();
    (!lowered.is_empty()).then_some(lowered)
}

/// Common venue abbreviations ↔ full names, keyed by normalized comparison
/// keys. Venue drift between a `.bib` entry and the database record is
/// usually one of these spellings, not a wrong reference.
const VENUE_ALIASES: &[(&str, &str)] = &[
    (
        "neurips",
        "advances in neural information processing systems",
    ),
    ("nips", "advances in neural information processing systems"),
    ("icml", "international conference on machine learning"),
    (
        "iclr",
        "international conference on learning representations",
    ),
    ("acl", "association for computational linguistics"),
    ("emnlp", "empirical methods in natural language processing"),
    (
        "naacl",
        "north american chapter of the association for computational linguistics",
    ),
    (
        "cvpr",
        "ieee conference on computer vision and pattern recognition",
    ),
    (
        "cvpr",
        "ieee computer society conference on computer vision and pattern recognition",
    ),
    ("iccv", "ieee international conference on computer vision"),
    (
        "neurips",
        "conference on neural information processing systems",
    ),
    ("neurips", "neural information processing systems"),
    ("iccv", "international conference on computer vision"),
    (
        "icvgip",
        "indian conference on computer vision graphics and image processing",
    ),
    ("european conference on computer vision", "eccv"),
    ("eccv", "european conference on computer vision"),
    ("aaai", "aaai conference on artificial intelligence"),
    (
        "ijcai",
        "international joint conference on artificial intelligence",
    ),
    ("kdd", "knowledge discovery and data mining"),
    ("sigir", "special interest group information retrieval"),
    ("wsdm", "web search and data mining"),
    ("jmlr", "journal of machine learning research"),
    ("tmlr", "transactions on machine learning research"),
    (
        "tpami",
        "ieee transactions pattern analysis machine intelligence",
    ),
    (
        "pami",
        "ieee transactions pattern analysis machine intelligence",
    ),
    (
        "coling",
        "international conference computational linguistics",
    ),
];

/// Normalized venue key: similarity key minus filler words and trailing
/// volume/issue numbers, so "Proceedings of NeurIPS 30" ≈ "NeurIPS".
fn venue_key(venue: &str) -> String {
    const FILLER: &[&str] = &["the", "of", "proceedings", "and", "a", "an"];
    let key = title_similarity_key(venue);
    let tokens: Vec<&str> = key
        .split_whitespace()
        .filter(|token| !FILLER.contains(token))
        .collect();
    // Drop trailing bare digits (volume / year fragments in venue strings).
    let end = tokens
        .iter()
        .rposition(|token| !token.chars().all(|c| c.is_ascii_digit()))
        .map_or(0, |index| index + 1);
    tokens[..end].join(" ")
}

/// True when two venue strings are the same venue up to common abbreviation
/// (alias table, key equality, or token containment).
fn same_venue(a: &str, b: &str) -> bool {
    let (ka, kb) = (
        venue_key(&decode_entities(a)),
        venue_key(&decode_entities(b)),
    );
    if ka.is_empty() || kb.is_empty() {
        return true; // Nothing to compare on one side: never a mismatch.
    }
    // A preprint server or a proceedings series names no conference: the
    // other side's venue says nothing about what the author cited.
    if is_non_venue(&ka) || is_non_venue(&kb) {
        return true;
    }
    if key_matches(&ka, &kb) {
        return true;
    }
    for (short, full) in VENUE_ALIASES {
        let (short_key, full_key) = (venue_key(short), venue_key(full));
        if (key_matches(&ka, &short_key) && key_matches(&kb, &full_key))
            || (key_matches(&ka, &full_key) && key_matches(&kb, &short_key))
        {
            return true;
        }
    }
    false
}

/// Equality, containment, or every token of one key appearing in the other:
/// the databases spell the same conference with and without its sponsor
/// ("IEEE/CVF Conference on …" against "IEEE Conference on …").
fn key_matches(key: &str, candidate: &str) -> bool {
    if key == candidate || key.contains(candidate) || candidate.contains(key) {
        return true;
    }
    let (short, long) = if key.split(' ').count() <= candidate.split(' ').count() {
        (key, candidate)
    } else {
        (candidate, key)
    };
    let long_tokens: Vec<&str> = long.split(' ').collect();
    short.split(' ').all(|token| long_tokens.contains(&token))
}

/// Venues that name a preprint server, a repository or a proceedings series
/// rather than a conference. Comparing one with a real venue reports drift
/// the author cannot fix: an arXiv entry and its NeurIPS version are the same
/// work.
fn is_non_venue(key: &str) -> bool {
    const NON_VENUES: &[&str] = &[
        "arxiv",
        "corr",
        "ssrn",
        "biorxiv",
        "medrxiv",
        "openreview",
        "lecture notes in computer science",
        "lncs",
        "technical report",
    ];
    if NON_VENUES
        .iter()
        .any(|needle| key == *needle || key.starts_with(&format!("{needle} ")))
    {
        return true;
    }
    // Institutional repositories ("UvA-DARE (University of Amsterdam)",
    // "Oxford University Research Archive") host copies of published papers.
    const REPOSITORY_TOKENS: &[&str] = &[
        "archive",
        "dare",
        "hal",
        "repository",
        "researchgate",
        "university",
        "zenodo",
    ];
    key.split(' ')
        .any(|token| REPOSITORY_TOKENS.contains(&token))
}

/// Databases return venue names with HTML entities ("Graphics &amp; Image").
fn decode_entities(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
}

fn normalize_doi(doi: &str) -> String {
    let bare = doi
        .trim()
        .trim_start_matches("https://doi.org/")
        .trim_start_matches("http://doi.org/")
        .trim_start_matches("doi:")
        .trim()
        .to_lowercase();
    bare
}

/// An arXiv DataCite DOI on either side means the two DOIs describe the same
/// work's arXiv vs published versions — a version note, not a wrong paper.
fn is_version_doi_pair(a: &str, b: &str) -> bool {
    let arxiv_doi = |d: &str| d.starts_with("10.48550/arxiv.");
    arxiv_doi(a) || arxiv_doi(b)
}

/// Compare one reference against its authoritative record. Pure, so the
/// classification rules are unit-testable without network.
fn compare_citation(
    citation: &super::Citation,
    paper: &ApiPaper,
    source: &str,
    basis: MatchBasis,
) -> CitationCheckEntry {
    let m = &citation.metadata;
    let mut issues: Vec<CitationCheckIssue> = Vec::new();
    let mut major = false;
    let citation_id = citation.id.clone();

    // Title: an identifier-backed match is authoritative even when the local
    // title is sloppy; a title-based match already passed the similarity gate.
    if let Some(local) = m.title.as_deref().filter(|t| !t.trim().is_empty()) {
        let sim = title_similarity(
            &title_similarity_key(local),
            &title_similarity_key(&paper.title),
        );
        let threshold = if basis == MatchBasis::Title { 80 } else { 55 };
        if sim < threshold {
            issues.push(CitationCheckIssue {
                field: "title".into(),
                message: format!(
                    "cited title “{local}” differs from the record “{}”",
                    paper.title
                ),
            });
        }
    }

    // Year: an arXiv preprint and its published version routinely differ by
    // one, so only a gap of 2+ signals a real mistake rather than versioning
    // noise. Implausible record years (0/1-digit parses) count as missing.
    let remote_year = paper.year.filter(|y| (1900..=2100).contains(y));
    if let (Some(local), Some(remote)) = (m.year, remote_year) {
        if (local - remote).abs() >= 2 {
            issues.push(CitationCheckIssue {
                field: "year".into(),
                message: format!("cited year {local}, record year {remote}"),
            });
        }
    }

    // Venue (abbreviation- and alias-tolerant).
    if let (Some(local), Some(remote)) = (
        m.venue.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        paper
            .venue
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if !same_venue(local, remote) {
            issues.push(CitationCheckIssue {
                field: "venue".into(),
                message: format!("cited venue “{local}”, record venue “{remote}”"),
            });
        }
    }

    // First author family ("First Last" and "Last, First" both normalized).
    if let (Some(local), Some(remote)) = (
        m.authors.first().map(String::as_str),
        paper.authors.first().map(String::as_str),
    ) {
        if let (Some(l), Some(r)) = (first_author_family(local), first_author_family(remote)) {
            if l != r {
                issues.push(CitationCheckIssue {
                    field: "authors".into(),
                    message: format!("cited first author “{local}”, record “{remote}”"),
                });
            }
        }
    }

    // DOI identity: both present and different is the strong hallucination
    // signal — unless one side is the work's arXiv DataCite DOI (version).
    if let (Some(local), Some(remote)) = (
        m.doi
            .as_deref()
            .map(normalize_doi)
            .filter(|d| !d.is_empty()),
        paper
            .identifiers
            .doi
            .as_deref()
            .map(normalize_doi)
            .filter(|d| !d.is_empty()),
    ) {
        if local != remote {
            if basis == MatchBasis::Title && !is_version_doi_pair(&local, &remote) {
                major = true;
                issues.push(CitationCheckIssue {
                    field: "doi".into(),
                    message: format!(
                        "cited DOI {local}, but the matched record has {remote} — likely a different paper"
                    ),
                });
            } else {
                issues.push(CitationCheckIssue {
                    field: "doi".into(),
                    message: format!(
                        "cited DOI {local}, record DOI {remote} (arXiv vs published version)"
                    ),
                });
            }
        }
    }

    let status = if major {
        "major"
    } else if issues.is_empty() {
        "verified"
    } else {
        "minor"
    };
    CitationCheckEntry {
        citation_id,
        status: status.to_string(),
        issues,
        matched: Some(MatchedRecord {
            title: paper.title.clone(),
            authors: paper.authors.clone(),
            year: paper.year,
            venue: paper.venue.clone(),
            doi: paper.identifiers.doi.clone(),
            arxiv_id: paper.identifiers.arxiv_id.clone(),
            pdf_url: paper.urls.pdf.clone(),
            source: source.to_string(),
        }),
    }
}

fn not_found_entry(citation: &super::Citation) -> CitationCheckEntry {
    CitationCheckEntry {
        citation_id: citation.id.clone(),
        status: "major".to_string(),
        issues: vec![CitationCheckIssue {
            field: "not-found".into(),
            message:
                "no matching record found in Semantic Scholar, Crossref or OpenAlex — possibly a hallucinated reference"
                    .into(),
        }],
        matched: None,
    }
}

fn error_entry(citation: &super::Citation, message: String) -> CitationCheckEntry {
    CitationCheckEntry {
        citation_id: citation.id.clone(),
        status: "error".to_string(),
        issues: vec![CitationCheckIssue {
            field: "error".into(),
            message,
        }],
        matched: None,
    }
}

fn summarize(entries: &[CitationCheckEntry]) -> CitationCheckSummary {
    let mut summary = CitationCheckSummary {
        total: entries.len(),
        ..Default::default()
    };
    for e in entries {
        match e.status.as_str() {
            "verified" => summary.verified += 1,
            "minor" => summary.minor += 1,
            "major" => summary.major += 1,
            _ => summary.failed += 1,
        }
    }
    summary
}

/// Ids of the references this run has to look up. A full run takes every
/// reference; a retry run only the ones an earlier run could not settle.
fn resolve_targets(
    citations: &[super::Citation],
    previous: Option<&CitationCheckSidecar>,
    retry_failed_only: bool,
) -> std::collections::HashSet<String> {
    let all = || -> std::collections::HashSet<String> {
        citations.iter().map(|c| c.id.clone()).collect()
    };
    if !retry_failed_only {
        return all();
    }
    let Some(previous) = previous else {
        return all();
    };
    let settled: std::collections::HashSet<&str> = previous
        .entries
        .iter()
        .filter(|entry| entry.status != "error")
        .map(|entry| entry.citation_id.as_str())
        .collect();
    citations
        .iter()
        .filter(|citation| !settled.contains(citation.id.as_str()))
        .map(|citation| citation.id.clone())
        .collect()
}

/// Check every reference of one paper against the scholarly databases and
/// persist the sidecar. Requires the cite sidecar to exist (the panel only
/// offers the check once references are parsed). Cancellation aborts
/// without writing a sidecar. With `retry_failed_only`, references an
/// earlier run already settled keep their verdicts and only the failed or
/// missing ones are looked up again.
pub async fn check_citations(
    vault: &Path,
    paper_path: &str,
    hooks: CheckHooks,
    retry_failed_only: bool,
) -> Result<CitationCheckSidecar, AppError> {
    let target =
        crate::features::paper::publication::PaperTarget::capture(&vault.join(paper_path))?;
    let sidecar_path = vault
        .join(paper_path)
        .join("source")
        .join(super::SIDECAR_FILE);
    let Some(cite) = super::read_sidecar(&sidecar_path) else {
        return Err(AppError::message(
            "references have not been parsed for this paper yet",
        ));
    };
    let out_path = vault
        .join(paper_path)
        .join("source")
        .join(CHECK_SIDECAR_FILE);
    let previous = read_check_sidecar(&out_path);
    let targets = resolve_targets(&cite.citations, previous.as_ref(), retry_failed_only);
    let previous_by_id: std::collections::HashMap<&str, &CitationCheckEntry> = previous
        .as_ref()
        .map(|sidecar| {
            sidecar
                .entries
                .iter()
                .map(|entry| (entry.citation_id.as_str(), entry))
                .collect()
        })
        .unwrap_or_default();
    let total = cite.citations.len();
    let done = AtomicUsize::new(0);
    let done_counter = &done;
    let cancelled_seen = std::sync::atomic::AtomicBool::new(false);
    let cancelled_flag = &cancelled_seen;
    let cancelled_hook = hooks.cancelled.clone();
    let progress_hook = hooks.progress.clone();
    let citations = cite.citations.clone();
    let entries: Vec<CitationCheckEntry> = stream::iter(citations)
        .map(|citation| {
            let cancelled_hook = cancelled_hook.clone();
            let progress_hook = progress_hook.clone();
            // A retry run keeps what an earlier run already settled.
            let reused = if targets.contains(&citation.id) {
                None
            } else {
                previous_by_id.get(citation.id.as_str()).copied().cloned()
            };
            async move {
                if cancelled_hook.as_ref().is_some_and(|cancelled| cancelled()) {
                    cancelled_flag.store(true, Ordering::Relaxed);
                    return error_entry(&citation, "cancelled".into());
                }
                let entry = match reused {
                    Some(entry) => entry,
                    None => match with_rate_limit_retry(
                        || resolve_reference(&citation),
                        &cancelled_hook,
                        &RATE_LIMIT_BACKOFF,
                    )
                    .await
                    {
                        Ok(Some((paper, source, basis))) => {
                            compare_citation(&citation, &paper, source, basis)
                        }
                        Ok(None) => not_found_entry(&citation),
                        Err(failure) => error_entry(&citation, failure.into_message()),
                    },
                };
                let done_now = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                if let Some(progress) = progress_hook.as_ref() {
                    progress(done_now, total);
                }
                entry
            }
        })
        .buffer_unordered(RESOLVE_CONCURRENCY)
        .collect()
        .await;
    drop(previous_by_id);

    let _commit = target.begin(None)?;
    if cancelled_seen.load(Ordering::Relaxed) || cancelled_hook.as_ref().is_some_and(|f| f()) {
        return Err(AppError::domain("cancelled", "citation check cancelled"));
    }
    let summary = summarize(&entries);
    // Re-running tier 1 must not discard tier-2 verdicts the user already
    // reviewed: keep the ones whose reference still exists.
    let (claims, claim_summary) = match previous {
        Some(previous) => {
            let ids: std::collections::HashSet<&str> =
                cite.citations.iter().map(|c| c.id.as_str()).collect();
            let kept: Vec<ClaimCheckEntry> = previous
                .claims
                .iter()
                .filter(|claim| ids.contains(claim.citation_id.as_str()))
                .cloned()
                .collect();
            let claim_summary = if kept.len() == previous.claims.len() {
                previous.claim_summary.clone()
            } else {
                None
            };
            (kept, claim_summary)
        }
        None => (Vec::new(), None),
    };
    let sidecar = CitationCheckSidecar {
        schema_version: CHECK_SCHEMA_VERSION,
        generated_at: crate::time::now_rfc3339_millis(),
        summary,
        entries,
        claims,
        claim_summary,
    };
    write_check_sidecar(&out_path, &sidecar)?;
    Ok(sidecar)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::analyze::refs::{Citation, CitationMeta, SIDECAR_FILE};
    use crate::features::paper::scholar_api::{PaperIdentifiers, PaperUrls};

    #[test]
    fn raw_title_guess_extracts_the_middle_sentence() {
        let raw = "Gyungin Shin, Weidi Xie, and Samuel Albanie. ReCo: Retrieve and co-segment for open-vocabulary segmentation. In CVPR, 2022.";
        assert_eq!(
            raw_title_guess(raw).as_deref(),
            Some("ReCo: Retrieve and co-segment for open-vocabulary segmentation")
        );
        // Author initials and "et al." fragments are skipped, not titles.
        let raw2 = "A. Author et al. arXiv FAQs. In arXiv, 2017.";
        assert_eq!(raw_title_guess(raw2).as_deref(), Some("arXiv FAQs"));
        // Venue-only tails produce no guess.
        let raw3 = "Someone. In Proceedings of CVPR, 2020.";
        assert_eq!(raw_title_guess(raw3), None);
        // Author-only entries produce no guess.
        assert_eq!(raw_title_guess("J. Smith."), None);
    }

    #[test]
    fn implausible_record_years_are_ignored() {
        // Crossref occasionally maps a year to 0; it must not flag a mismatch.
        let c = citation("c1", "A Study of Things", Some(2020), None, None);
        let p = api_paper("A Study of Things", Some(0), None, None);
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "verified");
    }

    /// Scratch live calibration against the real vault; run manually with
    /// `cargo test scratch_check_real_vault -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "scratch: live network calibration (82 real references)"]
    async fn scratch_check_real_vault() {
        let vault = std::path::Path::new(r"C:\Users\chenjiahe\OneDrive\文档\Agentero-cjh");
        let cite =
            super::super::read_sidecar(&vault.join("papers/2603.21528/source").join(SIDECAR_FILE))
                .unwrap();
        let titles: std::collections::HashMap<String, String> = cite
            .citations
            .iter()
            .map(|c| {
                (
                    c.id.clone(),
                    c.metadata
                        .title
                        .clone()
                        .or_else(|| c.raw.clone())
                        .unwrap_or_default()
                        .chars()
                        .take(70)
                        .collect(),
                )
            })
            .collect();
        let sidecar = check_citations(
            vault,
            "papers/2603.21528",
            CheckHooks {
                cancelled: None,
                progress: None,
            },
            false,
        )
        .await
        .unwrap();
        println!("SUMMARY {:?}", sidecar.summary);
        for e in &sidecar.entries {
            let title = titles.get(&e.citation_id).cloned().unwrap_or_default();
            println!("[{}] {} {}", e.status, e.citation_id, title);
            for i in &e.issues {
                println!("    ! {}", i.message);
            }
            if let Some(m) = &e.matched {
                println!(
                    "    = {} ({}) {} {:?}",
                    m.title.chars().take(60).collect::<String>(),
                    m.source,
                    m.year.unwrap_or(0),
                    m.venue
                );
            }
        }
    }

    fn api_paper(
        title: &str,
        year: Option<i32>,
        venue: Option<&str>,
        doi: Option<&str>,
    ) -> ApiPaper {
        ApiPaper {
            identifiers: PaperIdentifiers {
                doi: doi.map(str::to_string),
                arxiv_id: None,
                isbn: None,
                pmid: None,
            },
            title: title.to_string(),
            authors: vec!["Jacob Devlin".to_string()],
            year,
            date: None,
            venue: venue.map(str::to_string),
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            abstract_text: None,
            urls: PaperUrls::default(),
            citation_count: None,
            language: None,
            source: "s2",
            raw: None,
        }
    }

    fn citation(
        id: &str,
        title: &str,
        year: Option<i32>,
        venue: Option<&str>,
        doi: Option<&str>,
    ) -> Citation {
        Citation {
            id: id.to_string(),
            raw_key: None,
            display: None,
            raw: None,
            metadata: CitationMeta {
                title: Some(title.to_string()),
                authors: vec!["Jacob Devlin".to_string()],
                year,
                venue: venue.map(str::to_string),
                doi: doi.map(str::to_string),
                arxiv_id: None,
                url: None,
            },
            local_match: None,
            source: "bbl".to_string(),
            status: "resolved".to_string(),
        }
    }

    #[test]
    fn identical_reference_is_verified() {
        let c = citation(
            "c1",
            "BERT: Pre-training of Deep Bidirectional Transformers",
            Some(2019),
            Some("Proceedings of NAACL"),
            Some("10.18653/v1/n19-1423"),
        );
        let p = api_paper(
            "BERT: Pre-training of Deep Bidirectional Transformers",
            Some(2019),
            Some("Proceedings of NAACL"),
            Some("10.18653/v1/N19-1423"),
        );
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Doi);
        assert_eq!(entry.status, "verified");
        assert!(entry.issues.is_empty());
        assert_eq!(entry.matched.as_ref().unwrap().source, "s2");
    }

    #[test]
    fn attribute_drift_is_minor() {
        let c = citation(
            "c1",
            "BERT: Pre-training of Deep Bidirectional Transformers",
            Some(2015),
            Some("NAACL"),
            Some("10.18653/v1/n19-1423"),
        );
        let p = api_paper(
            "BERT: Pre-training of Deep Bidirectional Transformers",
            Some(2019),
            Some("Proceedings of NAACL-HLT 2019"),
            Some("10.18653/v1/n19-1423"),
        );
        // DOI basis: identity is certain, drift stays minor.
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Doi);
        assert_eq!(entry.status, "minor");
        let fields: Vec<&str> = entry.issues.iter().map(|i| i.field.as_str()).collect();
        assert!(fields.contains(&"year"));
        // "NAACL" vs "Proceedings of NAACL-HLT": same venue, no issue.
        assert!(!fields.contains(&"venue"));
    }

    #[test]
    fn one_year_version_drift_is_not_an_issue() {
        // arXiv preprint year vs published year differ by one all the time.
        let c = citation("c1", "A Study of Things", Some(2022), None, None);
        let p = api_paper("A Study of Things", Some(2023), None, None);
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "verified");
    }

    #[test]
    fn venue_aliases_tolerate_common_abbreviations() {
        for (short, full) in [
            (
                "NeurIPS",
                "Advances in Neural Information Processing Systems",
            ),
            (
                "Proc. of ICML 2020",
                "International Conference on Machine Learning",
            ),
            (
                "ACL",
                "Annual Meeting of the Association for Computational Linguistics",
            ),
        ] {
            let c = citation("c1", "A Study of Things", Some(2020), Some(short), None);
            let p = api_paper("A Study of Things", Some(2020), Some(full), None);
            let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
            assert_eq!(
                entry.status, "verified",
                "{short} vs {full} should be the same venue"
            );
        }
    }

    #[test]
    fn author_forms_first_last_and_last_first_agree() {
        // The API writes "First Last", BibTeX "Last, First": the family-name
        // comparison must normalize both instead of comparing given vs family.
        let mut c = citation("c1", "A Study of Things", Some(2020), None, None);
        c.metadata.authors = vec!["Ashish Vaswani".to_string()];
        let mut p = api_paper("A Study of Things", Some(2020), None, None);
        p.authors = vec!["Vaswani, Ashish".to_string()];
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(
            entry.status, "verified",
            "“Ashish Vaswani” vs “Vaswani, Ashish” is the same first author"
        );
    }

    #[test]
    fn author_particle_names_agree() {
        let mut c = citation("c1", "A Study of Things", Some(2020), None, None);
        c.metadata.authors = vec!["Wil M. P. van der Aalst".to_string()];
        let mut p = api_paper("A Study of Things", Some(2020), None, None);
        p.authors = vec!["van der Aalst, Wil".to_string()];
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "verified");
    }

    #[test]
    fn preprint_and_series_venues_are_not_a_mismatch() {
        for (cited, record) in [
            ("arXiv", "Neural Information Processing Systems"),
            ("ICLR", "UvA-DARE (University of Amsterdam)"),
            (
                "NeurIPS",
                "Oxford University Research Archive (ORA) (University of Oxford)",
            ),
            (
                "arXiv preprint arXiv:2003.07853",
                "European Conference on Computer Vision",
            ),
            ("ECCV", "Lecture Notes in Computer Science"),
            ("Technical Report", "Neural Information Processing Systems"),
        ] {
            assert!(same_venue(cited, record), "{cited} vs {record}");
        }
    }

    #[test]
    fn sponsor_tokens_and_entities_do_not_split_a_venue() {
        assert!(same_venue(
            "CVPR",
            "2018 IEEE/CVF Conference on Computer Vision and Pattern Recognition"
        ));
        assert!(same_venue(
            "ICVGIP",
            "2008 Sixth Indian Conference on Computer Vision, Graphics &amp; Image Processing"
        ));
        // A different conference with overlapping words is still a mismatch.
        assert!(!same_venue(
            "ICML",
            "International Conference on Learning Representations"
        ));
    }

    #[test]
    fn venue_similarity_tolerates_abbreviations_but_flags_mismatches() {
        let c = citation(
            "c1",
            "A Study of Things",
            Some(2020),
            Some("Journal of Machine Learning Research"),
            None,
        );
        // JMLR vs NeurIPS: clearly different venues.
        let p = api_paper(
            "A Study of Things",
            Some(2020),
            Some("Advances in Neural Information Processing Systems"),
            None,
        );
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "minor");
        assert!(entry.issues.iter().any(|i| i.field == "venue"));
    }

    #[test]
    fn author_mismatch_is_minor() {
        let c = citation("c1", "A Study of Things", Some(2020), None, None);
        let mut p = api_paper("A Study of Things", Some(2020), None, None);
        p.authors = vec!["Alec Radford".to_string()];
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "minor");
        assert!(entry.issues.iter().any(|i| i.field == "authors"));
    }

    #[test]
    fn doi_conflict_on_title_match_is_major() {
        let c = citation(
            "c1",
            "Attention Is All You Need",
            Some(2017),
            None,
            Some("10.5555/3295222"),
        );
        let p = api_paper(
            "Attention Is All You Need",
            Some(2017),
            None,
            Some("10.18653/v1/nips-2017"),
        );
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "major");
        assert!(entry.issues.iter().any(|i| i.field == "doi"));
    }

    #[test]
    fn arxiv_version_doi_pair_stays_minor() {
        let c = citation(
            "c1",
            "Attention Is All You Need",
            Some(2017),
            None,
            Some("10.48550/arxiv.1706.03762"),
        );
        let p = api_paper(
            "Attention Is All You Need",
            Some(2017),
            None,
            Some("10.18653/v1/nips-2017"),
        );
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
        assert_eq!(entry.status, "minor");
        let doi_issue = entry.issues.iter().find(|i| i.field == "doi").unwrap();
        assert!(doi_issue.message.contains("arXiv vs published"));
    }

    #[test]
    fn loose_title_on_identifier_match_is_minor_not_major() {
        // DOI matched but the local title is sloppy: identity is certain.
        let c = citation("c1", "bert", Some(2019), None, Some("10.18653/v1/n19-1423"));
        let p = api_paper(
            "BERT: Pre-training of Deep Bidirectional Transformers",
            Some(2019),
            None,
            Some("10.18653/v1/n19-1423"),
        );
        let entry = compare_citation(&c, &p, "s2", MatchBasis::Doi);
        assert_eq!(entry.status, "minor");
        assert!(entry.issues.iter().any(|i| i.field == "title"));
    }

    #[test]
    fn summarizes_statuses() {
        let entries = vec![
            CitationCheckEntry {
                citation_id: "1".into(),
                status: "verified".into(),
                issues: vec![],
                matched: None,
            },
            CitationCheckEntry {
                citation_id: "2".into(),
                status: "minor".into(),
                issues: vec![],
                matched: None,
            },
            CitationCheckEntry {
                citation_id: "3".into(),
                status: "major".into(),
                issues: vec![],
                matched: None,
            },
            CitationCheckEntry {
                citation_id: "4".into(),
                status: "error".into(),
                issues: vec![],
                matched: None,
            },
        ];
        let s = summarize(&entries);
        assert_eq!(s.total, 4);
        assert_eq!(s.verified, 1);
        assert_eq!(s.minor, 1);
        assert_eq!(s.major, 1);
        assert_eq!(s.failed, 1);
    }

    #[test]
    fn merge_claims_creates_a_sidecar_and_keeps_tier1_entries() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(CHECK_SIDECAR_FILE);
        let claim = ClaimCheckEntry {
            claim_id: "claim-1".into(),
            sentence: "X improves Y [doe2020].".into(),
            citation_id: "cite-doe2020".into(),
            verdict: "supported".into(),
            evidence: Some("verbatim passage".into()),
            evidence_source: Some("library".into()),
            evidence_path: None,
        };
        let summary = ClaimCheckSummary {
            total: 1,
            supported: 1,
            ..Default::default()
        };

        // Tier 1 never ran: the verdicts must still persist.
        let created =
            merge_claims_into_sidecar(&path, vec![claim.clone()], &summary).expect("create");
        assert!(created.entries.is_empty());
        assert_eq!(created.claims, vec![claim.clone()]);
        assert_eq!(created.claim_summary, Some(summary.clone()));

        // A tier-1 sidecar written afterwards keeps its entries.
        let mut tier1 = created.clone();
        tier1.entries = vec![CitationCheckEntry {
            citation_id: "cite-doe2020".into(),
            status: "verified".into(),
            issues: Vec::new(),
            matched: None,
        }];
        write_check_sidecar(&path, &tier1).expect("write tier 1");
        let merged =
            merge_claims_into_sidecar(&path, vec![claim.clone()], &summary).expect("merge");
        assert_eq!(merged.entries.len(), 1);
        assert_eq!(merged.claims, vec![claim]);
    }

    #[test]
    fn retry_targets_only_unsettled_references() {
        let citations = vec![
            citation("a", "A", Some(2020), None, None),
            citation("b", "B", Some(2021), None, None),
            citation("c", "C", None, None, None),
        ];
        let previous = CitationCheckSidecar {
            schema_version: CHECK_SCHEMA_VERSION,
            generated_at: String::new(),
            summary: CitationCheckSummary::default(),
            entries: vec![
                CitationCheckEntry {
                    citation_id: "a".into(),
                    status: "verified".into(),
                    issues: Vec::new(),
                    matched: None,
                },
                CitationCheckEntry {
                    citation_id: "b".into(),
                    status: "error".into(),
                    issues: Vec::new(),
                    matched: None,
                },
            ],
            claims: Vec::new(),
            claim_summary: None,
        };

        // A full run resolves everything.
        assert_eq!(resolve_targets(&citations, Some(&previous), false).len(), 3);
        // A retry run keeps the settled one and re-resolves the failed and
        // the never-checked one.
        let retry = resolve_targets(&citations, Some(&previous), true);
        assert_eq!(retry.len(), 2);
        assert!(retry.contains("b"));
        assert!(retry.contains("c"));
        assert!(!retry.contains("a"));
        // Without an earlier run there is nothing to keep.
        assert_eq!(resolve_targets(&citations, None, true).len(), 3);
    }

    #[tokio::test]
    async fn rate_limited_lookups_are_retried_before_they_fail() {
        let calls = AtomicUsize::new(0);
        let backoff = [
            std::time::Duration::from_millis(1),
            std::time::Duration::from_millis(1),
        ];
        let result: Result<(), ResolveFailure> = with_rate_limit_retry(
            || {
                let attempt = calls.fetch_add(1, Ordering::Relaxed);
                async move {
                    if attempt < 2 {
                        Err(ResolveFailure::Transient(AppError::message("429")))
                    } else {
                        Ok(())
                    }
                }
            },
            &None,
            &backoff,
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(calls.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn a_cancelled_run_stops_retrying() {
        let calls = AtomicUsize::new(0);
        let cancelled: Option<std::sync::Arc<dyn Fn() -> bool + Send + Sync>> =
            Some(std::sync::Arc::new(|| true));
        let backoff = [std::time::Duration::from_millis(1)];
        let result: Result<(), ResolveFailure> = with_rate_limit_retry(
            || {
                calls.fetch_add(1, Ordering::Relaxed);
                async { Err(ResolveFailure::Transient(AppError::message("429"))) }
            },
            &cancelled,
            &backoff,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_final_failure_is_not_retried() {
        let calls = AtomicUsize::new(0);
        let backoff = [std::time::Duration::from_millis(1)];
        let result: Result<(), ResolveFailure> = with_rate_limit_retry(
            || {
                calls.fetch_add(1, Ordering::Relaxed);
                async { Err(ResolveFailure::Other(AppError::message("network"))) }
            },
            &None,
            &backoff,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }
}
