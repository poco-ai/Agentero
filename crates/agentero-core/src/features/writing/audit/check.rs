//! Bibliography citation checking: every reference in the writing project's
//! `.bib` (or inline `thebibliography`) is resolved against Crossref /
//! OpenAlex / arXiv / Semantic Scholar / web URL checks and compared field by
//! field, flagging likely hallucinated references and minor attribute drift.
//! Results persist incrementally under
//! `{vault}/.agentero/writing-audit/<target-key>/citation-audit.json`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::features::paper::analyze::refs::latex;
use crate::features::paper::scholar_api::client::{self, SourceBucket};
use crate::features::paper::scholar_api::scoring::{title_similarity, title_similarity_key};
use crate::features::paper::scholar_api::sources::arxiv::ArxivApi;
use crate::features::paper::scholar_api::sources::crossref::CrossrefApi;
use crate::features::paper::scholar_api::sources::openalex::{OpenAlexApi, OpenAlexEdition};
use crate::features::paper::scholar_api::sources::semantic_scholar::SemanticScholarApi;
use crate::features::paper::scholar_api::traits::AcademicApi;
use crate::features::paper::scholar_api::{ApiError, ApiPaper, ApiQuery};

pub const CHECK_SCHEMA_VERSION: u32 = 1;

/// How many references are resolved concurrently. Crossref handles concurrent
/// polite-pool traffic comfortably, arXiv is serialized/paced inside
/// `scholar_api::client`, and cooled-down sources short-circuit in 0 ms.
const RESOLVE_CONCURRENCY: usize = 4;

/// Flush partial verdicts to `citation-audit.json` every N settled entries or
/// every `INCREMENTAL_FLUSH_INTERVAL` so long runs show live progress and
/// cancelling never discards completed checks.
const INCREMENTAL_FLUSH_EVERY: usize = 3;
const INCREMENTAL_FLUSH_INTERVAL: Duration = Duration::from_secs(2);

/// Short bounded backoff when retrying a transient Crossref 429/503/network
/// glitch (Crossref's polite-pool window is 1 second).
const CROSSREF_MICRO_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(1400), Duration::from_millis(3000)];

/// The authoritative record a reference matched, for "write back to .bib"
/// fixes and deep links.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_url: Option<String>,
    /// `crossref` | `openalex` | `arxiv` | `s2` | `web`.
    pub source: String,
}

/// One finding on a reference: a machine field code (`title`, `year`,
/// `venue`, `authors`, `doi`, `url`, `not-found`, `unconfirmed`, `error`),
/// a human fallback sentence, and optional structured localization key/params
/// so the UI can render localized copy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckIssue {
    pub field: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
}

fn make_issue(
    field: &str,
    code: &str,
    params: &[(&str, String)],
    message: String,
) -> CitationCheckIssue {
    let mut map = BTreeMap::new();
    for (k, v) in params {
        map.insert((*k).to_string(), v.clone());
    }
    CitationCheckIssue {
        field: field.to_string(),
        message,
        code: Some(code.to_string()),
        params: map,
    }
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
    /// Detected reference type: `paper` | `preprint` | `tech-report` | `blog` |
    /// `code` | `dataset` | `docs` | `webpage`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<CitationCheckIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<MatchedRecord>,
    /// Metadata fingerprint at check time so incremental runs re-verify edited
    /// `.bib` entries while preserving untouched verdicts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCheckSummary {
    pub total: usize,
    pub verified: usize,
    pub minor: usize,
    pub major: usize,
    /// References whose lookups failed (network / upstream outage); retryable.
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
}

/// Cancellation + progress hooks for the job runner. Owned (`Arc`) so the
/// checking future can be `'static`.
pub struct CheckHooks {
    pub cancelled: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// `(done, total)` after each settled reference.
    pub progress: Option<Arc<dyn Fn(usize, usize) + Send + Sync>>,
}

/// Read the persisted check sidecar; `None` when the check has not run yet.
pub fn read_check_sidecar(path: &Path) -> Option<CitationCheckSidecar> {
    load_check_sidecar(path).ok().flatten()
}

fn load_check_sidecar(path: &Path) -> Result<Option<CitationCheckSidecar>, AppError> {
    match std::fs::read(path) {
        Ok(raw) => Ok(Some(serde_json::from_slice(&raw)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn write_check_sidecar(path: &Path, sidecar: &CitationCheckSidecar) -> Result<(), AppError> {
    // Use the watcher's content-replacement marker, like Wiki edits.
    crate::fs::json_store_with(
        path,
        sidecar,
        &crate::fs::AtomicOpts {
            temp_name: Some(format!(
                ".{}.agentero-rename-{}.tmp",
                super::AUDIT_SIDECAR_FILE,
                uuid::Uuid::new_v4()
            )),
            ..Default::default()
        },
    )
}

/// Remove a single bibliography entry's cached verdict after the user edits or
/// applies a correction to that `.bib` entry.
pub(crate) fn invalidate_entry_verdict(path: &Path, citation_id: &str) -> Result<(), AppError> {
    let Some(mut sidecar) = load_check_sidecar(path)? else {
        return Ok(());
    };
    let before = sidecar.entries.len();
    sidecar.entries.retain(|e| e.citation_id != citation_id);
    if sidecar.entries.len() == before {
        return Ok(());
    }
    sidecar.summary = summarize(&sidecar.entries);
    write_check_sidecar(path, &sidecar)?;
    Ok(())
}

/// Stable fingerprint of a bibliography entry's verifiable metadata so
/// incremental runs automatically re-check entries the user edited while
/// preserving untouched verdicts.
pub fn citation_fingerprint(citation: &super::Citation) -> String {
    use sha2::{Digest, Sha256};
    let m = &citation.metadata;
    let mut h = Sha256::new();
    let authors = m.authors.join("\x1f");
    let year = m.year.map(|y| y.to_string()).unwrap_or_default();
    for field in [
        m.title.as_deref().unwrap_or(""),
        authors.as_str(),
        year.as_str(),
        m.venue.as_deref().unwrap_or(""),
        m.doi.as_deref().unwrap_or(""),
        m.arxiv_id.as_deref().unwrap_or(""),
        m.url.as_deref().unwrap_or(""),
        citation.raw.as_deref().unwrap_or(""),
    ] {
        h.update(field.trim().as_bytes());
        h.update(b"\0");
    }
    hex::encode(&h.finalize()[..12])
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

/// Best-effort title extracted from a raw bibliography entry — either a quoted
/// title (IEEE/ACM style: `A. Author, "Title," in Venue, 2020.`) or the middle
/// sentence of `"Authors. Title. In Venue, year."`. Good enough to search with
/// **and to verify a match against**, which a full raw citation is not.
fn raw_title_guess(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Some(quoted) = extract_quoted_title(raw) {
        return Some(quoted);
    }
    let mut sentences = raw.split(". ").filter(|part| !part.trim().is_empty());
    // Leading author sentence ("N. Author and F. Author").
    sentences.next()?;
    for candidate in sentences {
        let candidate = candidate.trim().trim_end_matches('.');
        if candidate.chars().count() < 8 {
            continue; // initials / stray fragments / bare year "(2017)"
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

fn extract_quoted_title(raw: &str) -> Option<String> {
    for (open, close) in [('“', '”'), ('"', '"')] {
        let Some(start) = raw.find(open) else {
            continue;
        };
        let rest = &raw[start + open.len_utf8()..];
        let Some(end) = rest.find(close) else {
            continue;
        };
        let inner = rest[..end].trim().trim_end_matches([',', '.']).trim();
        if inner.chars().count() >= 8 {
            return Some(inner.to_string());
        }
    }
    None
}

/// True when the citation specifies a real conference/journal venue rather
/// than a preprint server or blank field.
fn citation_has_real_venue(citation: &super::Citation) -> bool {
    citation
        .metadata
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .is_some_and(|v| !is_non_venue(&venue_key(&decode_entities(v))))
}

/// True when the matched record carries no venue or only a preprint/repository
/// label (e.g. "arXiv (Cornell University)").
fn paper_has_preprint_only_venue(paper: &ApiPaper) -> bool {
    match paper
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        None => true,
        Some(v) => is_non_venue(&venue_key(&decode_entities(v))),
    }
}

/// Try to enrich an arXiv-matched record that has no published venue (or only
/// "arXiv") when the citation itself names a published venue. Prefers fast,
/// non-throttled paths (OpenAlex DOI lookup, Crossref title+author), skipping
/// cooled-down search pools so enrichment never stalls a run.
async fn enrich_arxiv_published_venue(
    paper: &mut ApiPaper,
    bare_arxiv: &str,
    citation: &super::Citation,
) {
    if !citation_has_real_venue(citation) || !paper_has_preprint_only_venue(paper) {
        return;
    }
    // 1. OpenAlex DOI lookup (`10.48550/arXiv.<id>`) uses the unthrottled DOI
    //    endpoint and often carries the published venue + `locations[]` editions
    //    + OA PDF in one call.
    let mut oa_snapshot: Option<(ApiPaper, Vec<OpenAlexEdition>)> = None;
    if !client::bucket_cooled_down(SourceBucket::OpenAlexDoi) {
        let arxiv_doi = format!("10.48550/arXiv.{bare_arxiv}");
        if let Ok((cand, editions)) = OpenAlexApi.fetch_doi_with_editions(&arxiv_doi).await {
            if openalex_confirms_arxiv_work(Some(bare_arxiv), Some(paper), citation, &cand) {
                merge_published_details(paper, &cand);
                if !editions.is_empty() {
                    apply_openalex_alt_edition(citation, paper, &cand, &editions);
                }
                oa_snapshot = Some((cand, editions));
                if !paper_has_preprint_only_venue(paper) {
                    return;
                }
            }
        }
    }

    // 2. Crossref polite-pool title+author search.
    let title_key = title_similarity_key(&paper.title);
    if !title_key.is_empty() && !client::bucket_cooled_down(SourceBucket::Crossref) {
        let author_hint = paper
            .authors
            .first()
            .and_then(|a| first_author_family(a))
            .or_else(|| {
                citation
                    .metadata
                    .authors
                    .first()
                    .and_then(|a| first_author_family(a))
            });
        if let Ok(rows) = crossref_with_micro_retry(
            || CrossrefApi.search_by_title_and_author(&paper.title, author_hint.as_deref(), 5),
            &None,
        )
        .await
        {
            let best = rows
                .into_iter()
                .filter(|cand| {
                    !paper_has_preprint_only_venue(cand)
                        && title_similarity(&title_key, &title_similarity_key(&cand.title)) >= 90
                        && same_first_author_papers(paper, cand)
                })
                .max_by_key(|cand| {
                    (
                        venue_agrees(citation, cand),
                        same_year(citation, cand),
                        title_similarity(&title_key, &title_similarity_key(&cand.title)),
                        cand.identifiers.doi.is_some(),
                    )
                });
            if let Some(published) = best {
                merge_published_details(paper, &published);
                if let Some((ref oa_paper, ref editions)) = oa_snapshot {
                    if !editions.is_empty() {
                        apply_openalex_alt_edition(citation, paper, oa_paper, editions);
                    }
                }
                if !paper_has_preprint_only_venue(paper) {
                    return;
                }
            }
        }
    }

    // 3. Semantic Scholar only when healthy (not cooled down).
    if !client::bucket_cooled_down(SourceBucket::SemanticScholar) {
        if let Ok(rows) = SemanticScholarApi
            .fetch(&ApiQuery::ArxivId(bare_arxiv.to_string()))
            .await
        {
            if let Some(s2_paper) = rows.into_iter().next() {
                merge_published_details(paper, &s2_paper);
            }
        }
    }
}

fn same_first_author_papers(a: &ApiPaper, b: &ApiPaper) -> bool {
    match (a.authors.first(), b.authors.first()) {
        (Some(fa), Some(fb)) => authors_match_person(fa, fb),
        _ => true,
    }
}

fn merge_published_details(target: &mut ApiPaper, published: &ApiPaper) {
    fuse_complementary_fields(target, published);
}

/// Enrich `target` with stronger/missing fields from another confirmed record
/// of the same work without clobbering already-authoritative values.
fn fuse_complementary_fields(target: &mut ApiPaper, other: &ApiPaper) {
    // Prefer a fuller subtitle over a truncated record title (e.g. ACM Crossref
    // storing `"Singe"` while arXiv/OpenAlex carries `"Singe: leveraging..."`).
    if is_record_truncated_subtitle(&other.title, &target.title) {
        target.title = other.title.clone();
    }
    if paper_has_preprint_only_venue(target) && !paper_has_preprint_only_venue(other) {
        target.venue = other.venue.clone();
    }
    if target.year.is_none_or(|y| !(1900..=2100).contains(&y))
        && other.year.is_some_and(|y| (1900..=2100).contains(&y))
    {
        target.year = other.year;
    }
    if target.urls.pdf.is_none() && other.urls.pdf.is_some() {
        target.urls.pdf = other.urls.pdf.clone();
    }
    if target.identifiers.arxiv_id.is_none() && other.identifiers.arxiv_id.is_some() {
        target.identifiers.arxiv_id = other.identifiers.arxiv_id.clone();
    }
    let target_is_arxiv_doi = target
        .identifiers
        .doi
        .as_deref()
        .is_some_and(|d| normalize_doi(d).starts_with("10.48550/arxiv."));
    let other_is_published_doi = other.identifiers.doi.as_deref().is_some_and(|d| {
        let n = normalize_doi(d);
        !n.is_empty() && !n.starts_with("10.48550/arxiv.")
    });
    if (target.identifiers.doi.is_none() && other.identifiers.doi.is_some())
        || (target_is_arxiv_doi && other_is_published_doi)
    {
        target.identifiers.doi = other.identifiers.doi.clone();
    }
    if (target.authors.is_empty() || (target.authors.len() == 1 && other.authors.len() > 1))
        && !other.authors.is_empty()
    {
        target.authors = other.authors.clone();
    }
}

fn is_ideal_title_match(
    citation: &super::Citation,
    paper: &ApiPaper,
    citation_wants_venue: bool,
) -> bool {
    same_year(citation, paper)
        && venue_agrees(citation, paper)
        && (!citation_wants_venue || !paper_has_preprint_only_venue(paper))
}

fn candidate_quality(
    citation: &super::Citation,
    paper: &ApiPaper,
) -> (bool, bool, bool, bool, bool, usize) {
    let has_published_doi = paper.identifiers.doi.as_deref().is_some_and(|d| {
        let n = normalize_doi(d);
        !n.is_empty() && !n.starts_with("10.48550/arxiv.")
    });
    let has_venue = paper.venue.as_deref().is_some_and(|v| !v.trim().is_empty());
    (
        same_year(citation, paper),
        venue_agrees(citation, paper),
        !paper_has_preprint_only_venue(paper),
        has_published_doi,
        has_venue,
        paper.authors.len(),
    )
}

fn papers_refer_to_same_work(a: &ApiPaper, b: &ApiPaper) -> bool {
    if !same_first_author_papers(a, b) {
        return false;
    }
    let ka = title_similarity_key(&a.title);
    let kb = title_similarity_key(&b.title);
    title_similarity(&ka, &kb) >= 75
        || is_subtitle_prefix(&ka, &kb)
        || is_record_truncated_subtitle(&a.title, &b.title)
        || is_record_truncated_subtitle(&b.title, &a.title)
}

/// Select the best-matching edition among confirmed candidates across multiple
/// scholarly sources and fuse complementary fields (`doi`, `arxiv_id`,
/// `pdf_url`, `venue`, full `authors`, full subtitle) from every peer record
/// of the same work.
fn fuse_candidates(
    citation: &super::Citation,
    mut candidates: Vec<(ApiPaper, &'static str)>,
) -> Option<(ApiPaper, &'static str)> {
    if candidates.is_empty() {
        return None;
    }
    let best_idx = candidates
        .iter()
        .enumerate()
        .max_by_key(|(_, (paper, _))| candidate_quality(citation, paper))
        .map(|(idx, _)| idx)?;
    let (mut best, source) = candidates.swap_remove(best_idx);
    for (other, _) in candidates {
        if papers_refer_to_same_work(&best, &other) {
            fuse_complementary_fields(&mut best, &other);
        }
    }
    Some((best, source))
}

/// Reconcile a later journal reprint (e.g. Crossref returning CACM 2017 for a
/// NeurIPS 2012 citation) using OpenAlex's zero-cost DOI `locations[]`.
///
/// Only adopts an alternate edition when OpenAlex explicitly lists a *distinct*
/// formal venue matching the author's cited venue AND the cited year is either
/// confirmed by that location's year hint or falls within a plausible
/// conference-to-journal reprint lag (`1..=6` years earlier than the journal
/// reprint). Genuinely wrong years on the same venue or unlisted venues stay
/// flagged as `minor`.
fn apply_openalex_alt_edition(
    citation: &super::Citation,
    base: &mut ApiPaper,
    openalex_paper: &ApiPaper,
    editions: &[OpenAlexEdition],
) {
    if papers_refer_to_same_work(base, openalex_paper) {
        fuse_complementary_fields(base, openalex_paper);
    }
    if same_year(citation, base) && venue_agrees(citation, base) {
        return;
    }
    let Some(cited_venue) = citation
        .metadata
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    else {
        return;
    };
    if is_non_venue(&venue_key(&decode_entities(cited_venue))) {
        return;
    }
    let base_venue = base.venue.as_deref().unwrap_or("");
    let matching_alt = editions.iter().find(|ed| {
        !is_non_venue(&venue_key(&decode_entities(&ed.venue)))
            && same_venue(cited_venue, &ed.venue)
            && (base_venue.trim().is_empty() || !same_venue(base_venue, &ed.venue))
    });
    let Some(alt) = matching_alt else {
        return;
    };

    let year_ok = match (citation.metadata.year, alt.year_hint, base.year) {
        (Some(cited), Some(hint), _) => (cited - hint).abs() <= 1,
        (Some(cited), None, Some(reprint_year)) => {
            cited <= reprint_year && (reprint_year - cited) <= 6
        }
        (None, _, _) => true,
        _ => false,
    };
    if !year_ok {
        return;
    }

    base.venue = Some(alt.venue.clone());
    if let Some(hint) = alt.year_hint {
        base.year = Some(hint);
    } else if let Some(cited) = citation.metadata.year {
        base.year = Some(cited);
    }
    if base.urls.pdf.is_none() && alt.pdf_url.is_some() {
        base.urls.pdf = alt.pdf_url.clone();
    }
}

/// Evaluate a batch of title-search candidates, returning either the best
/// confirmed match or (when every close title match belongs to a different
/// work) the strongest unconfirmed explanation.
enum CandidatePick {
    Confirmed(Box<ApiPaper>),
    Unconfirmed(CitationCheckIssue),
    None,
}

fn pick_best_candidate(
    rows: Vec<ApiPaper>,
    citation: &super::Citation,
    local_key: &str,
) -> CandidatePick {
    let mut confirmed: Vec<(i32, ApiPaper)> = Vec::new();
    let mut unconfirmed: Option<CitationCheckIssue> = None;

    for paper in rows {
        let remote_key = title_similarity_key(&paper.title);
        let sim = title_similarity(local_key, &remote_key);
        let title_ok = sim >= 80
            || (sim >= 45
                && is_subtitle_prefix(local_key, &remote_key)
                && same_first_author(citation, &paper)
                && same_year(citation, &paper));
        if !title_ok {
            continue;
        }
        match unconfirmed_issue(citation, &paper, sim) {
            None => confirmed.push((sim, paper)),
            Some(issue) => {
                unconfirmed.get_or_insert(issue);
            }
        }
    }

    if let Some((_, best)) = confirmed.into_iter().max_by_key(|(sim, paper)| {
        (
            same_year(citation, paper),
            venue_agrees(citation, paper),
            !paper_has_preprint_only_venue(paper),
            *sim,
            paper.identifiers.doi.is_some(),
            paper.urls.pdf.is_some(),
        )
    }) {
        return CandidatePick::Confirmed(Box::new(best));
    }
    match unconfirmed {
        Some(issue) => CandidatePick::Unconfirmed(issue),
        None => CandidatePick::None,
    }
}

/// True when one title is a clean leading prefix of the other (at least 4
/// words), covering citations that drop a subtitle after `:`.
fn is_subtitle_prefix(a: &str, b: &str) -> bool {
    let (short, long) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let words = short.split_whitespace().count();
    words >= 4 && long.starts_with(short) && long.as_bytes().get(short.len()) == Some(&b' ')
}

/// Batch-prefetched arXiv records for one audit run so `.bib` files with many
/// arXiv entries resolve in 1–2 Atom calls instead of N serial requests.
#[derive(Default)]
struct ArxivBatchCache {
    papers: HashMap<String, ApiPaper>,
    queried_cleanly: HashSet<String>,
}

async fn prefetch_arxiv_ids(
    citations: &[super::Citation],
    targets: &HashSet<String>,
    cancelled: &Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> ArxivBatchCache {
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for citation in citations {
        if !targets.contains(&citation.id) {
            continue;
        }
        if let Some(raw) = citation.metadata.arxiv_id.as_deref() {
            let bare = latex::strip_arxiv_version(raw.trim());
            if !bare.is_empty() && seen.insert(bare.to_ascii_lowercase()) {
                ids.push(bare.to_string());
            }
        }
        if let Some(raw_doi) = citation.metadata.doi.as_deref() {
            let norm = normalize_doi(raw_doi);
            if let Some(rest) = norm.strip_prefix("10.48550/arxiv.") {
                let bare = latex::strip_arxiv_version(rest);
                if !bare.is_empty() && seen.insert(bare.to_ascii_lowercase()) {
                    ids.push(bare.to_string());
                }
            }
        }
    }

    let mut cache = ArxivBatchCache::default();
    if ids.is_empty() {
        return cache;
    }

    for chunk in ids.chunks(ArxivApi::BATCH_MAX) {
        if cancelled.as_ref().is_some_and(|f| f()) {
            break;
        }
        if client::bucket_cooled_down(SourceBucket::Arxiv) {
            break;
        }
        if let Ok(papers) = ArxivApi.fetch_by_ids(chunk).await {
            for id in chunk {
                cache.queried_cleanly.insert(id.to_ascii_lowercase());
            }
            for paper in papers {
                if let Some(id) = paper.identifiers.arxiv_id.as_deref() {
                    cache
                        .papers
                        .insert(latex::strip_arxiv_version(id).to_ascii_lowercase(), paper);
                }
            }
        }
    }
    cache
}

/// Per-reference audit trail across upstream scholarly sources so we can tell
/// a clean cross-index miss apart from rate-limiting or a network outage.
#[derive(Debug, Default)]
struct SourceReport {
    checked: Vec<&'static str>,
    throttled: Vec<&'static str>,
    unavailable: Vec<(&'static str, String)>,
    network_errors: Vec<(&'static str, String)>,
}

impl SourceReport {
    fn note_clean(&mut self, source: &'static str) {
        if !self.checked.contains(&source) {
            self.checked.push(source);
        }
    }

    fn note_throttled(&mut self, source: &'static str) {
        if !self.throttled.contains(&source) {
            self.throttled.push(source);
        }
    }

    fn note_error(&mut self, source: &'static str, err: ApiError) {
        match err {
            ApiError::NotFound => self.note_clean(source),
            ApiError::RateLimited => self.note_throttled(source),
            ApiError::Unavailable(u) => {
                if !self.unavailable.iter().any(|(s, _)| *s == source) {
                    self.unavailable.push((source, u.to_string()));
                }
            }
            other => {
                if !self.network_errors.iter().any(|(s, _)| *s == source) {
                    self.network_errors.push((source, other.to_string()));
                }
            }
        }
    }
}

fn source_display_name(source: &str) -> &'static str {
    match source {
        "crossref" => "Crossref",
        "openalex" => "OpenAlex",
        "arxiv" => "arXiv",
        "s2" => "Semantic Scholar",
        "web" => "Web",
        _ => "Unknown",
    }
}

fn join_source_names(sources: &[&str]) -> String {
    sources
        .iter()
        .map(|s| source_display_name(s))
        .collect::<Vec<_>>()
        .join(", ")
}

enum ResolveOutcome {
    Matched(Box<ApiPaper>, &'static str, MatchBasis),
    NotFound {
        checked: Vec<&'static str>,
        throttled: Vec<&'static str>,
    },
    Unconfirmed(CitationCheckIssue),
    Failed(CitationCheckIssue),
}

/// Pure verdict classifier when no source confirmed a match.
///
/// - Two+ comprehensive indexes (`crossref`, `openalex`, `s2`), OR Crossref
///   cleanly checked alongside arXiv (the zero-key reliable pair when OpenAlex
///   and S2 anonymous pools are throttling), OR at least one comprehensive
///   index with zero throttled/failed peers ⇒ `NotFound` (`major`).
/// - Otherwise ⇒ `Failed` (`error`, retryable) with the exact upstream cause.
fn classify_unresolved(report: &SourceReport) -> ResolveOutcome {
    let crossref_clean = report.checked.contains(&"crossref");
    let openalex_clean = report.checked.contains(&"openalex");
    let s2_clean = report.checked.contains(&"s2");
    let arxiv_clean = report.checked.contains(&"arxiv");
    let comprehensive_clean =
        usize::from(crossref_clean) + usize::from(openalex_clean) + usize::from(s2_clean);

    let sufficient_negative = comprehensive_clean >= 2
        || (comprehensive_clean >= 1
            && report.throttled.is_empty()
            && report.unavailable.is_empty()
            && report.network_errors.is_empty())
        || (crossref_clean && arxiv_clean);

    if sufficient_negative {
        return ResolveOutcome::NotFound {
            checked: report.checked.clone(),
            throttled: report.throttled.clone(),
        };
    }

    if !report.unavailable.is_empty() {
        let sources: Vec<&str> = report.unavailable.iter().map(|(s, _)| *s).collect();
        let detail = report.unavailable[0].1.clone();
        let names = join_source_names(&sources);
        return ResolveOutcome::Failed(make_issue(
            "error",
            "lookup_unavailable",
            &[("sources", names.clone()), ("detail", detail.clone())],
            format!("{names} temporarily unavailable ({detail})"),
        ));
    }

    if !report.network_errors.is_empty() {
        let detail = report.network_errors[0].1.clone();
        return ResolveOutcome::Failed(make_issue(
            "error",
            "lookup_network",
            &[("detail", detail.clone())],
            format!("lookup failed ({detail})"),
        ));
    }

    if !report.throttled.is_empty() {
        let names = join_source_names(&report.throttled);
        return ResolveOutcome::Failed(make_issue(
            "error",
            "lookup_rate_limited",
            &[("sources", names.clone())],
            format!("rate limited by {names} — retry shortly"),
        ));
    }

    ResolveOutcome::NotFound {
        checked: report.checked.clone(),
        throttled: Vec::new(),
    }
}

/// Retry one Crossref request up to twice with brief bounded backoff when
/// Crossref returns a transient 1-second-window 429, 503, or transport hiccup.
async fn crossref_with_micro_retry<T, F, Fut>(
    mut call: F,
    cancelled: &Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, ApiError>>,
{
    let mut attempt = 0;
    loop {
        match call().await {
            Err(ApiError::RateLimited | ApiError::Unavailable(_) | ApiError::Network(_))
                if attempt < CROSSREF_MICRO_RETRY_DELAYS.len() =>
            {
                if cancelled.as_ref().is_some_and(|f| f()) {
                    return Err(ApiError::Cancelled);
                }
                tokio::time::sleep(CROSSREF_MICRO_RETRY_DELAYS[attempt]).await;
                if cancelled.as_ref().is_some_and(|f| f()) {
                    return Err(ApiError::Cancelled);
                }
                attempt += 1;
            }
            other => return other,
        }
    }
}

/// Resolve one reference against Crossref / OpenAlex / arXiv / Semantic Scholar
/// using per-source cooldowns and zero full-pipeline retry storms.
async fn resolve_reference(
    citation: &super::Citation,
    arxiv_cache: &ArxivBatchCache,
    cancelled: &Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> ResolveOutcome {
    let m = &citation.metadata;
    let doi = m.doi.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let arxiv = m
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut report = SourceReport::default();

    // 1. Authoritative DOI lookup: Crossref → OpenAlex DOI (zero-cost entity
    //    lookup) → DataCite arXiv DOI → S2 (if healthy). When Crossref matches
    //    but lacks fields or points to a journal reprint, fuse with OpenAlex's
    //    zero-cost DOI record + `locations[]`.
    if let Some(doi) = doi {
        if client::bucket_cooled_down(SourceBucket::Crossref) {
            report.note_throttled("crossref");
        } else {
            let doi_query = ApiQuery::Doi(doi.to_string());
            match crossref_with_micro_retry(|| CrossrefApi.fetch(&doi_query), cancelled).await {
                Ok(rows) => {
                    report.note_clean("crossref");
                    if let Some(mut first) = rows.into_iter().next() {
                        let wants_fusion = !is_ideal_title_match(
                            citation,
                            &first,
                            citation_has_real_venue(citation),
                        ) || first.authors.is_empty();
                        if wants_fusion && !client::bucket_cooled_down(SourceBucket::OpenAlexDoi) {
                            if let Ok((oa_paper, editions)) =
                                OpenAlexApi.fetch_doi_with_editions(doi).await
                            {
                                apply_openalex_alt_edition(
                                    citation, &mut first, &oa_paper, &editions,
                                );
                            }
                        }
                        return ResolveOutcome::Matched(
                            Box::new(first),
                            "crossref",
                            MatchBasis::Doi,
                        );
                    }
                }
                Err(e) => report.note_error("crossref", e),
            }
        }

        if client::bucket_cooled_down(SourceBucket::OpenAlexDoi) {
            report.note_throttled("openalex");
        } else {
            match OpenAlexApi.fetch_doi_with_editions(doi).await {
                Ok((mut paper, editions)) => {
                    report.note_clean("openalex");
                    let snapshot = paper.clone();
                    apply_openalex_alt_edition(citation, &mut paper, &snapshot, &editions);
                    return ResolveOutcome::Matched(Box::new(paper), "openalex", MatchBasis::Doi);
                }
                Err(e) => report.note_error("openalex", e),
            }
        }

        let norm_doi = normalize_doi(doi);
        if let Some(bare) = norm_doi.strip_prefix("10.48550/arxiv.") {
            let bare = latex::strip_arxiv_version(bare);
            if !bare.is_empty() {
                let lower = bare.to_ascii_lowercase();
                if let Some(mut paper) = arxiv_cache.papers.get(&lower).cloned() {
                    report.note_clean("arxiv");
                    enrich_arxiv_published_venue(&mut paper, bare, citation).await;
                    return ResolveOutcome::Matched(Box::new(paper), "arxiv", MatchBasis::Doi);
                } else if arxiv_cache.queried_cleanly.contains(&lower) {
                    report.note_clean("arxiv");
                } else if client::bucket_cooled_down(SourceBucket::Arxiv) {
                    report.note_throttled("arxiv");
                } else {
                    match ArxivApi.fetch(&ApiQuery::ArxivId(bare.to_string())).await {
                        Ok(rows) => {
                            report.note_clean("arxiv");
                            if let Some(mut paper) = rows.into_iter().next() {
                                enrich_arxiv_published_venue(&mut paper, bare, citation).await;
                                return ResolveOutcome::Matched(
                                    Box::new(paper),
                                    "arxiv",
                                    MatchBasis::Doi,
                                );
                            }
                        }
                        Err(e) => report.note_error("arxiv", e),
                    }
                }
            }
        }

        if client::bucket_cooled_down(SourceBucket::SemanticScholar) {
            report.note_throttled("s2");
        } else {
            match SemanticScholarApi
                .fetch(&ApiQuery::Doi(doi.to_string()))
                .await
            {
                Ok(rows) => {
                    report.note_clean("s2");
                    if let Some(first) = rows.into_iter().next() {
                        return ResolveOutcome::Matched(Box::new(first), "s2", MatchBasis::Doi);
                    }
                }
                Err(e) => report.note_error("s2", e),
            }
        }
    }

    // 2. Authoritative arXiv ID lookup: batch cache → OpenAlex DOI → arXiv single
    //    → S2 (if healthy).
    if let Some(arxiv) = arxiv {
        let bare = latex::strip_arxiv_version(arxiv);
        if !bare.is_empty() {
            let lower = bare.to_ascii_lowercase();
            let mut matched_arxiv: Option<(ApiPaper, &'static str)> = None;

            if let Some(paper) = arxiv_cache.papers.get(&lower).cloned() {
                report.note_clean("arxiv");
                matched_arxiv = Some((paper, "arxiv"));
            }

            if matched_arxiv.is_none() {
                if client::bucket_cooled_down(SourceBucket::OpenAlexDoi) {
                    report.note_throttled("openalex");
                } else {
                    let arxiv_doi = format!("10.48550/arXiv.{bare}");
                    match OpenAlexApi.fetch(&ApiQuery::Doi(arxiv_doi)).await {
                        Ok(rows) => {
                            report.note_clean("openalex");
                            if let Some(mut paper) = rows.into_iter().next() {
                                if openalex_confirms_arxiv_work(Some(bare), None, citation, &paper)
                                {
                                    if paper.identifiers.arxiv_id.is_none() {
                                        paper.identifiers.arxiv_id = Some(bare.to_string());
                                    }
                                    if paper.urls.pdf.is_none() {
                                        paper.urls.pdf =
                                            Some(format!("https://arxiv.org/pdf/{bare}"));
                                    }
                                    matched_arxiv = Some((paper, "openalex"));
                                }
                            }
                        }
                        Err(e) => report.note_error("openalex", e),
                    }
                }
            }

            if matched_arxiv.is_none() {
                if arxiv_cache.queried_cleanly.contains(&lower) {
                    report.note_clean("arxiv");
                } else if client::bucket_cooled_down(SourceBucket::Arxiv) {
                    report.note_throttled("arxiv");
                } else {
                    match ArxivApi.fetch(&ApiQuery::ArxivId(bare.to_string())).await {
                        Ok(rows) => {
                            report.note_clean("arxiv");
                            if let Some(paper) = rows.into_iter().next() {
                                matched_arxiv = Some((paper, "arxiv"));
                            }
                        }
                        Err(e) => report.note_error("arxiv", e),
                    }
                }
            }

            if matched_arxiv.is_none() {
                if client::bucket_cooled_down(SourceBucket::SemanticScholar) {
                    report.note_throttled("s2");
                } else {
                    match SemanticScholarApi
                        .fetch(&ApiQuery::ArxivId(bare.to_string()))
                        .await
                    {
                        Ok(rows) => {
                            report.note_clean("s2");
                            if let Some(paper) = rows.into_iter().next() {
                                matched_arxiv = Some((paper, "s2"));
                            }
                        }
                        Err(e) => report.note_error("s2", e),
                    }
                }
            }

            if let Some((mut paper, source)) = matched_arxiv {
                enrich_arxiv_published_venue(&mut paper, bare, citation).await;
                return ResolveOutcome::Matched(Box::new(paper), source, MatchBasis::Arxiv);
            }
        }
    }

    // 3. Title search with parallel multi-source fusion:
    //    - When `OPENALEX_API_KEY` is configured, Crossref and OpenAlex run
    //      concurrently right away and fuse immediately.
    //    - Without an API key, Crossref (polite pool + author boost) runs first;
    //      if it settles an ideal match we finish in 1 call.
    //    - If Crossref returns no match OR a non-ideal match (e.g. a later
    //      journal reprint or preprint copy), fan out concurrently to all
    //      remaining healthy sources (OpenAlex search, arXiv, Semantic Scholar,
    //      and zero-cost OpenAlex DOI edition lookup) and fuse every confirmed
    //      record into the best edition.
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
        return classify_unresolved(&report);
    };

    let mut unconfirmed: Option<CitationCheckIssue> = None;
    let mut candidates: Vec<(ApiPaper, &'static str)> = Vec::new();
    let citation_wants_venue = citation_has_real_venue(citation);
    let author_hint = m.authors.first().and_then(|a| first_author_family(a));
    let mut openalex_title_queried = false;

    if let Some(title) = comparison_title.as_deref() {
        let local_key = title_similarity_key(title);

        let run_crossref = async {
            if client::bucket_cooled_down(SourceBucket::Crossref) {
                Err(ApiError::RateLimited)
            } else {
                crossref_with_micro_retry(
                    || CrossrefApi.search_by_title_and_author(&query, author_hint.as_deref(), 5),
                    cancelled,
                )
                .await
            }
        };

        // 3a. Primary pass: Crossref (or Crossref + OpenAlex in parallel when an
        //     OpenAlex API key is present).
        if OpenAlexApi::has_api_key() && !client::bucket_cooled_down(SourceBucket::OpenAlexSearch) {
            openalex_title_queried = true;
            let oa_query = ApiQuery::Title(query.clone());
            let (cr_res, oa_res) = tokio::join!(run_crossref, OpenAlexApi.fetch(&oa_query));
            for (source, res) in [("crossref", cr_res), ("openalex", oa_res)] {
                match res {
                    Ok(rows) => {
                        report.note_clean(source);
                        match pick_best_candidate(rows, citation, &local_key) {
                            CandidatePick::Confirmed(paper) => candidates.push((*paper, source)),
                            CandidatePick::Unconfirmed(issue) => {
                                unconfirmed.get_or_insert(issue);
                            }
                            CandidatePick::None => {}
                        }
                    }
                    Err(e) => report.note_error(source, e),
                }
            }
        } else {
            match run_crossref.await {
                Ok(rows) => {
                    report.note_clean("crossref");
                    match pick_best_candidate(rows, citation, &local_key) {
                        CandidatePick::Confirmed(paper) => candidates.push((*paper, "crossref")),
                        CandidatePick::Unconfirmed(issue) => {
                            unconfirmed.get_or_insert(issue);
                        }
                        CandidatePick::None => {}
                    }
                }
                Err(e) => report.note_error("crossref", e),
            }
        }

        if let Some((best, source)) = candidates
            .iter()
            .any(|(p, _)| is_ideal_title_match(citation, p, citation_wants_venue))
            .then(|| fuse_candidates(citation, std::mem::take(&mut candidates)))
            .flatten()
        {
            return ResolveOutcome::Matched(Box::new(best), source, MatchBasis::Title);
        }

        // 3b. Parallel multi-source fan-out for remaining healthy sources AND
        //     zero-cost OpenAlex DOI edition reconciliation when Crossref only
        //     matched a non-ideal reprint/preprint.
        let candidate_doi: Option<String> = candidates
            .iter()
            .find_map(|(p, _)| p.identifiers.doi.clone());

        let oa_search_fut = async {
            if openalex_title_queried {
                None
            } else if client::bucket_cooled_down(SourceBucket::OpenAlexSearch) {
                Some(Err(ApiError::RateLimited))
            } else {
                Some(OpenAlexApi.fetch(&ApiQuery::Title(query.clone())).await)
            }
        };
        let arxiv_fut = async {
            if client::bucket_cooled_down(SourceBucket::Arxiv) {
                Err(ApiError::RateLimited)
            } else {
                ArxivApi.fetch(&ApiQuery::Title(query.clone())).await
            }
        };
        let s2_fut = async {
            if client::bucket_cooled_down(SourceBucket::SemanticScholar) {
                Err(ApiError::RateLimited)
            } else {
                SemanticScholarApi.search_match(&query).await
            }
        };
        let oa_doi_edition_fut = async {
            let doi = candidate_doi.as_deref()?;
            if client::bucket_cooled_down(SourceBucket::OpenAlexDoi) {
                return None;
            }
            OpenAlexApi.fetch_doi_with_editions(doi).await.ok()
        };

        let (oa_search_res, arxiv_res, s2_res, oa_doi_editions) =
            tokio::join!(oa_search_fut, arxiv_fut, s2_fut, oa_doi_edition_fut);

        if let Some(res) = oa_search_res {
            match res {
                Ok(rows) => {
                    report.note_clean("openalex");
                    match pick_best_candidate(rows, citation, &local_key) {
                        CandidatePick::Confirmed(paper) => candidates.push((*paper, "openalex")),
                        CandidatePick::Unconfirmed(issue) => {
                            unconfirmed.get_or_insert(issue);
                        }
                        CandidatePick::None => {}
                    }
                }
                Err(e) => report.note_error("openalex", e),
            }
        }

        match arxiv_res {
            Ok(rows) => {
                report.note_clean("arxiv");
                match pick_best_candidate(rows, citation, &local_key) {
                    CandidatePick::Confirmed(paper) => candidates.push((*paper, "arxiv")),
                    CandidatePick::Unconfirmed(issue) => {
                        unconfirmed.get_or_insert(issue);
                    }
                    CandidatePick::None => {}
                }
            }
            Err(e) => report.note_error("arxiv", e),
        }

        match s2_res {
            Ok(Some(paper)) => {
                report.note_clean("s2");
                let sim = title_similarity(&local_key, &title_similarity_key(&paper.title));
                if sim >= 70 {
                    match unconfirmed_issue(citation, &paper, sim) {
                        None => candidates.push((paper, "s2")),
                        Some(issue) => {
                            unconfirmed.get_or_insert(issue);
                        }
                    }
                }
            }
            Ok(None) | Err(ApiError::NotFound) => report.note_clean("s2"),
            Err(e) => report.note_error("s2", e),
        }

        if let Some((mut fused, source)) = fuse_candidates(citation, candidates) {
            if let Some((oa_paper, editions)) = oa_doi_editions {
                apply_openalex_alt_edition(citation, &mut fused, &oa_paper, &editions);
            }
            return ResolveOutcome::Matched(Box::new(fused), source, MatchBasis::Title);
        }
    } else if !client::bucket_cooled_down(SourceBucket::SemanticScholar) {
        // Raw citation without an extractable title: only an identifier-backed
        // Semantic Scholar match is safe to trust.
        match SemanticScholarApi.search_match(&query).await {
            Ok(Some(paper)) => {
                report.note_clean("s2");
                let solid = paper.identifiers.doi.is_some() || paper.identifiers.arxiv_id.is_some();
                if solid {
                    match unconfirmed_issue(citation, &paper, 100) {
                        None => {
                            return ResolveOutcome::Matched(
                                Box::new(paper),
                                "s2",
                                MatchBasis::Title,
                            );
                        }
                        Some(issue) => {
                            unconfirmed.get_or_insert(issue);
                        }
                    }
                }
            }
            Ok(None) | Err(ApiError::NotFound) => report.note_clean("s2"),
            Err(e) => report.note_error("s2", e),
        }
    } else {
        report.note_throttled("s2");
    }

    if let Some(issue) = unconfirmed {
        return ResolveOutcome::Unconfirmed(issue);
    }
    classify_unresolved(&report)
}

/// Verify that an OpenAlex candidate belongs to the cited arXiv work without
/// being fooled by a mistyped title in the user's `.bib`.
///
/// Accepts the OpenAlex record when:
/// 1. Its own arXiv ID or arXiv DataCite DOI explicitly matches `bare`, OR
/// 2. An authoritative arXiv Atom record (`arxiv_anchor`) agrees on the work, OR
/// 3. No arXiv anchor exists and the local citation title agrees.
fn openalex_confirms_arxiv_work(
    bare: Option<&str>,
    arxiv_anchor: Option<&ApiPaper>,
    citation: &super::Citation,
    cand: &ApiPaper,
) -> bool {
    if let Some(bare_id) = bare {
        let bare_lower = bare_id.to_ascii_lowercase();
        if cand
            .identifiers
            .arxiv_id
            .as_deref()
            .is_some_and(|id| latex::strip_arxiv_version(id).eq_ignore_ascii_case(&bare_lower))
        {
            return true;
        }
        let expected_doi = format!("10.48550/arxiv.{bare_lower}");
        if cand
            .identifiers
            .doi
            .as_deref()
            .is_some_and(|d| normalize_doi(d) == expected_doi)
        {
            return true;
        }
    }
    if let Some(anchor) = arxiv_anchor {
        return papers_refer_to_same_work(anchor, cand);
    }
    arxiv_openalex_title_agrees(citation, cand)
}

/// Sanity-check an OpenAlex record retrieved via an arXiv DataCite DOI
/// (`10.48550/arXiv.xxxx`) before trusting it over the authoritative arXiv Atom
/// API.
fn arxiv_openalex_title_agrees(citation: &super::Citation, paper: &ApiPaper) -> bool {
    let Some(local) = citation
        .metadata
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return true;
    };
    let local_key = title_similarity_key(local);
    let remote_key = title_similarity_key(&paper.title);
    title_similarity(&local_key, &remote_key) >= 55 || is_subtitle_prefix(&local_key, &remote_key)
}

/// A title match only counts when the first author is the cited one. Either
/// side may be missing (an institutional author, a stripped record), which
/// cannot be held against the citation.
fn same_first_author(citation: &super::Citation, paper: &ApiPaper) -> bool {
    match (
        citation.metadata.authors.first().map(String::as_str),
        paper.authors.first().map(String::as_str),
    ) {
        (Some(local), Some(remote)) => authors_match_person(local, remote),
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

/// Why a record that matched the title is not the cited work; `None` when
/// nothing speaks against it.
///
/// When both sides carry authors, the first author matches, and the title is
/// nearly identical (`>= 92`), a year gap is attributed to a typo in the
/// citation (minor year drift) rather than a different work.
fn unconfirmed_issue(
    citation: &super::Citation,
    paper: &ApiPaper,
    title_sim: i32,
) -> Option<CitationCheckIssue> {
    if !same_first_author(citation, paper) {
        let author = paper
            .authors
            .first()
            .map(String::as_str)
            .unwrap_or("unknown");
        return Some(make_issue(
            "unconfirmed",
            "unconfirmed_author",
            &[
                ("title", paper.title.clone()),
                ("author", author.to_string()),
            ],
            format!(
                "a record titled \u{201c}{}\u{201d} exists, but its first author is {author} \u{2014} the reference could not be confirmed",
                paper.title,
            ),
        ));
    }
    let both_have_authors = !citation.metadata.authors.is_empty() && !paper.authors.is_empty();
    if !same_year(citation, paper) && !(both_have_authors && title_sim >= 92) {
        let year = paper.year.unwrap_or_default().to_string();
        return Some(make_issue(
            "unconfirmed",
            "unconfirmed_year",
            &[("title", paper.title.clone()), ("year", year.clone())],
            format!(
                "a record titled \u{201c}{}\u{201d} exists, but it was published in {year} \u{2014} the reference could not be confirmed",
                paper.title,
            ),
        ));
    }
    None
}

/// Fold common Latin diacritics to ASCII so "Müller" and "Muller" or
/// "Schölkopf" and "Scholkopf" compare equal.
fn fold_latin_char(ch: char) -> char {
    match ch {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
        'ĥ' | 'ħ' => 'h',
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => 'i',
        'ĵ' => 'j',
        'ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => 'o',
        'ŕ' | 'ŗ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' => 's',
        'ţ' | 'ť' | 'ŧ' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => 'u',
        'ŵ' => 'w',
        'ý' | 'ÿ' | 'ŷ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

/// First author's family name, normalized for comparison. Handles both
/// "Last, First" (BibTeX) and "First [Middle] Last" (API display names),
/// strips trailing punctuation and folds Latin diacritics.
fn first_author_family(author: &str) -> Option<String> {
    let author = author.trim();
    if author.is_empty() {
        return None;
    }
    let head = author.split_once(',').map_or(author, |(family, _)| family);
    let family = head.split_whitespace().last()?;
    let lowered: String = family
        .to_lowercase()
        .chars()
        .map(fold_latin_char)
        .filter(|c| c.is_alphanumeric())
        .collect();
    (!lowered.is_empty()).then_some(lowered)
}

/// Normalized alphabetic tokens of an author name (diacritics folded,
/// punctuation stripped). Used to recognize Western ↔ East Asian name-order
/// swaps like `"Jin Xu"` vs `"Xu Jin"`.
fn author_name_tokens(author: &str) -> Vec<String> {
    author
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '.' | '-' | '\''))
        .map(|part| {
            part.to_lowercase()
                .chars()
                .map(fold_latin_char)
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
        })
        .filter(|tok| !tok.is_empty())
        .collect()
}

/// True when two first-author display names refer to the same person: either
/// their family names agree (`"First Last"` / `"Last, First"` / initials), or
/// two unpunctuated names carry the same first and last tokens in reversed
/// order (common for East Asian names across arXiv vs OpenAlex, e.g.
/// `"Jin Xu"` vs `"Xu Jin"`, `"Jin Hong Xu"` vs `"Xu Jin"`).
fn authors_match_person(local: &str, remote: &str) -> bool {
    let (Some(lf), Some(rf)) = (first_author_family(local), first_author_family(remote)) else {
        return true;
    };
    if lf == rf {
        return true;
    }
    if local.contains(',') || remote.contains(',') {
        return false;
    }
    let lt: Vec<String> = author_name_tokens(local)
        .into_iter()
        .filter(|t| t.chars().count() >= 2)
        .collect();
    let rt: Vec<String> = author_name_tokens(remote)
        .into_iter()
        .filter(|t| t.chars().count() >= 2)
        .collect();
    lt.len() >= 2 && rt.len() >= 2 && lt.first() == rt.last() && lt.last() == rt.first()
}

/// True when the raw bibliography string (`tex+s2` / `bbl+s2`) already names
/// the authoritative first author in its leading author span. Protects against
/// online enrichment (`tex+s2`) overwriting a paper's real author list with an
/// institutional group name (e.g. `"Alibaba Token Foundry"` over `"Chuanmeng Bian"`).
fn raw_leads_with_author(raw: &str, remote_first: &str) -> bool {
    let Some(family) = first_author_family(remote_first) else {
        return false;
    };
    if family.chars().count() < 2 {
        return false;
    }
    let author_span = raw.split('.').next().unwrap_or(raw);
    let prefix: String = author_span.chars().take(160).collect();
    let tokens = author_name_tokens(&prefix);
    tokens.iter().any(|t| t == &family)
}

fn citation_url(citation: &super::Citation) -> Option<String> {
    citation
        .metadata
        .url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_string)
        .or_else(|| citation.raw.as_deref().and_then(latex::extract_url))
}

fn url_host_and_path(url: &str) -> Option<(String, String)> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let path = parsed.path().to_ascii_lowercase();
    Some((host, path))
}

fn is_scholarly_host(host: &str) -> bool {
    const SCHOLARLY: &[&str] = &[
        "arxiv.org",
        "doi.org",
        "dx.doi.org",
        "aclanthology.org",
        "openreview.net",
        "proceedings.mlr.press",
        "proceedings.neurips.cc",
        "proceedings.iclr.cc",
        "papers.nips.cc",
        "openaccess.thecvf.com",
        "ieeexplore.ieee.org",
        "dl.acm.org",
        "link.springer.com",
        "sciencedirect.com",
        "nature.com",
        "science.org",
        "jmlr.org",
        "isca-archive.org",
        "pubmed.ncbi.nlm.nih.gov",
        "ncbi.nlm.nih.gov",
        "semanticscholar.org",
        "openalex.org",
        "dblp.org",
        "aaai.org",
        "usenix.org",
        "wiley.com",
        "onlinelibrary.wiley.com",
        "tandfonline.com",
        "sagepub.com",
        "academic.oup.com",
        "cambridge.org",
        "mdpi.com",
        "frontiersin.org",
        "plos.org",
        "biorxiv.org",
        "medrxiv.org",
        "ssrn.com",
        "eurasip.org",
        "hal.science",
    ];
    SCHOLARLY
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

fn is_web_resource_kind(kind: &str) -> bool {
    matches!(kind, "blog" | "code" | "dataset" | "docs" | "webpage")
}

fn classify_url_kind(host: &str, path: &str) -> &'static str {
    if host.starts_with("blog.")
        || host.starts_with("blogs.")
        || host == "medium.com"
        || host.ends_with(".medium.com")
        || host == "towardsdatascience.com"
        || host == "substack.com"
        || host.ends_with(".substack.com")
        || host == "distill.pub"
        || host.ends_with(".notion.site")
        || host == "notion.site"
        || path.contains("/blog/")
        || path.ends_with("/blog")
        || path.contains("/blogs/")
        || path.contains("/posts/")
        || path.contains("/news/")
        || ((path.contains("/research/") || path.starts_with("/index/"))
            && (host == "openai.com"
                || host == "www.openai.com"
                || host == "anthropic.com"
                || host == "www.anthropic.com"
                || host == "deepmind.google"))
    {
        return "blog";
    }
    if host == "github.com"
        || host == "gitlab.com"
        || host == "bitbucket.org"
        || host == "codeberg.org"
        || host == "pypi.org"
        || host == "npmjs.com"
        || host == "crates.io"
        || host == "sourceforge.net"
    {
        return "code";
    }
    if host == "huggingface.co"
        || host == "kaggle.com"
        || host == "figshare.com"
        || host.ends_with(".huggingface.co")
    {
        return "dataset";
    }
    if host.starts_with("docs.")
        || host.starts_with("developer.")
        || host.starts_with("developers.")
        || host.starts_with("platform.")
        || host.contains("readthedocs")
        || path.contains("/docs/")
        || path.ends_with("/docs")
        || path.contains("/documentation/")
    {
        return "docs";
    }
    "webpage"
}

/// Non-academic web kind derived from a citation's URL when the URL points to
/// a non-scholarly website (used as a fallback when academic indexes find no
/// match, even if S2/BibTeX set a company or domain name as `venue`).
fn web_kind_from_url(citation: &super::Citation) -> Option<&'static str> {
    let url = citation_url(citation)?;
    let (host, path) = url_host_and_path(&url)?;
    if is_scholarly_host(&host) {
        return None;
    }
    Some(classify_url_kind(&host, &path))
}

fn is_non_scholarly_venue_label(venue: &str) -> bool {
    let vl = venue.trim().to_ascii_lowercase();
    vl.contains("blog")
        || vl.contains("github")
        || vl.contains("hugging face")
        || vl.contains("huggingface")
        || vl.contains("documentation")
        || vl.contains("website")
        || vl.contains("web page")
        || vl.contains("online")
        || vl.contains(".com")
        || vl.contains(".org")
        || vl.contains(".io")
        || vl.contains(".ai")
        || vl.contains(".site")
        || vl.contains(".dev")
        || matches!(
            vl.as_str(),
            "openai" | "anthropic" | "google" | "deepmind" | "nvidia" | "meta" | "mistral" | "qwen"
        )
}

/// Classify a reference into a user-facing category so non-academic web
/// citations (blogs, code repositories, model/dataset cards, docs, webpages)
/// are labeled and verified honestly instead of being flagged as hallucinated
/// academic papers.
fn classify_reference_kind(
    citation: &super::Citation,
    matched: Option<&MatchedRecord>,
) -> &'static str {
    let m = &citation.metadata;
    let has_doi = m.doi.as_deref().is_some_and(|d| !d.trim().is_empty())
        || matched
            .and_then(|r| r.doi.as_deref())
            .is_some_and(|d| !d.trim().is_empty());
    let has_arxiv = m.arxiv_id.as_deref().is_some_and(|a| !a.trim().is_empty())
        || matched
            .and_then(|r| r.arxiv_id.as_deref())
            .is_some_and(|a| !a.trim().is_empty());
    let title_lower = m
        .title
        .as_deref()
        .or_else(|| matched.map(|r| r.title.as_str()))
        .unwrap_or("")
        .to_ascii_lowercase();
    let venue_lower = m.venue.as_deref().unwrap_or("").to_ascii_lowercase();
    let raw_lower = citation.raw.as_deref().unwrap_or("").to_ascii_lowercase();
    let url = citation_url(citation);
    let host_path = url.as_deref().and_then(url_host_and_path);

    let has_scholarly_venue = m
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .is_some_and(|v| {
            !is_non_scholarly_venue_label(v) && !is_non_venue(&venue_key(&decode_entities(v)))
        });

    if !has_doi && !has_arxiv && !has_scholarly_venue {
        let is_blog_venue = venue_lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| w == "blog" || w == "blogs" || w == "substack" || w == "medium");
        if is_blog_venue {
            return "blog";
        }
        if let Some((ref host, ref path)) = host_path {
            if !is_scholarly_host(host) {
                return classify_url_kind(host, path);
            }
        }
        if raw_lower.contains(" blog")
            || raw_lower.contains("accessed ")
            || raw_lower.contains("retrieved from")
            || raw_lower.contains("[online]")
        {
            return if raw_lower.contains("blog") {
                "blog"
            } else {
                "webpage"
            };
        }
    }

    if title_lower.contains("technical report")
        || title_lower.contains("system card")
        || title_lower.contains("model card")
        || title_lower.contains("white paper")
        || title_lower.contains("whitepaper")
        || raw_lower.contains("technical report")
        || raw_lower.contains("tech. rep.")
    {
        return "tech-report";
    }

    if has_arxiv {
        let matched_has_formal_venue = matched
            .and_then(|r| r.venue.as_deref())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .is_some_and(|v| !is_non_venue(&venue_key(&decode_entities(v))));
        if !matched_has_formal_venue && !has_scholarly_venue {
            return "preprint";
        }
    }

    "paper"
}

fn ref_kind_english_label(kind: &str) -> &'static str {
    match kind {
        "blog" => "blog post",
        "code" => "code repository",
        "dataset" => "model/dataset page",
        "docs" => "documentation page",
        "webpage" => "web page",
        "tech-report" => "technical report",
        "preprint" => "preprint",
        _ => "reference",
    }
}

/// Extract a readable `<title>` (or `og:title`) from an HTML prefix.
fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    if let Some(start) = lower.find("<title") {
        let after_tag = html[start..].find('>')? + start + 1;
        let end = lower[after_tag..].find("</title>")? + after_tag;
        let title = decode_entities(html[after_tag..end].trim())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if !title.is_empty() {
            return Some(title);
        }
    }
    None
}

fn looks_like_not_found_page_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    lower == "404"
        || lower.starts_with("404 ")
        || lower.contains("404 not found")
        || lower.contains("page not found")
        || lower.contains("not found · github")
}

/// Verify a non-academic web citation (blog, repo, model/dataset card, docs,
/// webpage) by probing its URL directly instead of reporting a false scholarly
/// "hallucinated paper" verdict.
async fn verify_web_reference(
    citation: &super::Citation,
    kind: &'static str,
) -> CitationCheckEntry {
    let label = ref_kind_english_label(kind);
    let Some(url) = citation_url(citation) else {
        return CitationCheckEntry {
            citation_id: citation.id.clone(),
            status: "error".into(),
            ref_kind: Some(kind.into()),
            issues: vec![make_issue(
                "unconfirmed",
                "web_no_url",
                &[("kind", kind.to_string())],
                format!(
                    "identified as a {label} without a URL — not indexed in scholarly databases"
                ),
            )],
            matched: None,
            entry_fingerprint: None,
        };
    };

    let client = match crate::http::shared_client() {
        Ok(c) => c,
        Err(err) => {
            return CitationCheckEntry {
                citation_id: citation.id.clone(),
                status: "error".into(),
                ref_kind: Some(kind.into()),
                issues: vec![make_issue(
                    "unconfirmed",
                    "web_unreachable",
                    &[("kind", kind.to_string()), ("detail", err.to_string())],
                    format!("identified as a {label}; could not check URL ({err})"),
                )],
                matched: None,
                entry_fingerprint: None,
            };
        }
    };

    let resp = match client
        .get(&url)
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (compatible; Agentero/1.0; +https://agentero.app)",
        )
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .timeout(Duration::from_secs(12))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return CitationCheckEntry {
                citation_id: citation.id.clone(),
                status: "error".into(),
                ref_kind: Some(kind.into()),
                issues: vec![make_issue(
                    "unconfirmed",
                    "web_unreachable",
                    &[("kind", kind.to_string()), ("detail", err.to_string())],
                    format!(
                        "identified as a {label}; link could not be reached automatically ({err}) — open the URL to confirm"
                    ),
                )],
                matched: None,
                entry_fingerprint: None,
            };
        }
    };

    let status = resp.status();
    if status.is_success() {
        // Read at most 32 KB so we can inspect <title> without downloading huge payloads.
        let mut buf = Vec::new();
        let mut stream = resp;
        while let Ok(Some(chunk)) = stream.chunk().await {
            buf.extend_from_slice(&chunk);
            if buf.len() >= 32 * 1024 {
                break;
            }
        }
        let html_prefix = String::from_utf8_lossy(&buf);
        let page_title = extract_html_title(&html_prefix);
        if page_title
            .as_deref()
            .is_some_and(looks_like_not_found_page_title)
        {
            return CitationCheckEntry {
                citation_id: citation.id.clone(),
                status: "major".into(),
                ref_kind: Some(kind.into()),
                issues: vec![make_issue(
                    "url",
                    "web_not_found_page",
                    &[("kind", kind.to_string())],
                    format!("linked {label} URL resolved to a “not found” page"),
                )],
                matched: None,
                entry_fingerprint: None,
            };
        }

        let host = url_host_and_path(&url).map(|(h, _)| h);
        let title = page_title
            .or_else(|| citation.metadata.title.clone())
            .or_else(|| citation.raw.as_deref().and_then(raw_title_guess))
            .unwrap_or_else(|| url.clone());
        return CitationCheckEntry {
            citation_id: citation.id.clone(),
            status: "verified".into(),
            ref_kind: Some(kind.into()),
            issues: Vec::new(),
            matched: Some(MatchedRecord {
                title,
                authors: citation.metadata.authors.clone(),
                year: citation.metadata.year,
                venue: citation.metadata.venue.clone().or(host),
                doi: None,
                arxiv_id: None,
                pdf_url: None,
                source: "web".into(),
            }),
            entry_fingerprint: None,
        };
    }

    if matches!(status.as_u16(), 404 | 410) {
        return CitationCheckEntry {
            citation_id: citation.id.clone(),
            status: "major".into(),
            ref_kind: Some(kind.into()),
            issues: vec![make_issue(
                "url",
                "web_http_not_found",
                &[
                    ("kind", kind.to_string()),
                    ("status", status.as_u16().to_string()),
                ],
                format!(
                    "linked {label} URL returned HTTP {} — page does not exist",
                    status.as_u16()
                ),
            )],
            matched: None,
            entry_fingerprint: None,
        };
    }

    // 401/403/429/5xx are common on Cloudflare-protected blogs and login-walled
    // docs: surface as unconfirmed web resource rather than a hallucinated paper.
    CitationCheckEntry {
        citation_id: citation.id.clone(),
        status: "error".into(),
        ref_kind: Some(kind.into()),
        issues: vec![make_issue(
            "unconfirmed",
            "web_http_blocked",
            &[
                ("kind", kind.to_string()),
                ("status", status.as_u16().to_string()),
            ],
            format!(
                "identified as a {label}; link returned HTTP {} (may block automated checks) — open the URL to confirm",
                status.as_u16()
            ),
        )],
        matched: None,
        entry_fingerprint: None,
    }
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
    (
        "neurips",
        "conference on neural information processing systems",
    ),
    (
        "conference on neural information processing systems",
        "advances in neural information processing systems",
    ),
    ("neurips", "neural information processing systems"),
    ("nips", "neural information processing systems"),
    ("icml", "international conference on machine learning"),
    (
        "iclr",
        "international conference on learning representations",
    ),
    ("aistats", "artificial intelligence and statistics"),
    ("uai", "uncertainty in artificial intelligence"),
    ("colt", "conference on learning theory"),
    ("acl", "association for computational linguistics"),
    ("emnlp", "empirical methods in natural language processing"),
    (
        "naacl",
        "north american chapter of the association for computational linguistics",
    ),
    (
        "eacl",
        "european chapter of the association for computational linguistics",
    ),
    (
        "tacl",
        "transactions of the association for computational linguistics",
    ),
    (
        "coling",
        "international conference computational linguistics",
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
    ("iccv", "international conference on computer vision"),
    ("eccv", "european conference on computer vision"),
    (
        "wacv",
        "winter conference on applications of computer vision",
    ),
    ("bmvc", "british machine vision conference"),
    (
        "miccai",
        "medical image computing and computer assisted intervention",
    ),
    (
        "icvgip",
        "indian conference on computer vision graphics and image processing",
    ),
    ("ijcv", "international journal of computer vision"),
    ("aaai", "aaai conference on artificial intelligence"),
    (
        "ijcai",
        "international joint conference on artificial intelligence",
    ),
    ("kdd", "knowledge discovery and data mining"),
    ("sigir", "special interest group information retrieval"),
    ("wsdm", "web search and data mining"),
    ("www", "world wide web"),
    ("www", "the web conference"),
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
    ("tip", "ieee transactions image processing"),
    (
        "tnnls",
        "ieee transactions neural networks learning systems",
    ),
    ("tkde", "ieee transactions knowledge data engineering"),
    (
        "icassp",
        "ieee international conference acoustics speech signal processing",
    ),
    (
        "interspeech",
        "conference international speech communication association",
    ),
    ("siggraph", "acm transactions graphics"),
    ("chi", "human factors computing systems"),
    ("icra", "international conference robotics automation"),
    ("iros", "intelligent robots systems"),
    ("corl", "conference robot learning"),
    ("vldb", "very large data bases"),
    ("sigmod", "management of data"),
    ("icse", "international conference software engineering"),
    ("osdi", "operating systems design implementation"),
    ("sosp", "symposium operating systems principles"),
    ("nsdi", "networked systems design implementation"),
    ("ccs", "computer communications security"),
    ("pnas", "national academy of sciences"),
];

/// True when a token is a standalone publication year (`1900`–`2099`) or a
/// conference edition ordinal (`31st`, `2nd`, `3rd`, `14th`).
fn is_year_or_ordinal(token: &str) -> bool {
    if token.len() == 4 && token.chars().all(|c| c.is_ascii_digit()) {
        if let Ok(year) = token.parse::<i32>() {
            return (1900..=2099).contains(&year);
        }
    }
    for suffix in ["st", "nd", "rd", "th"] {
        if let Some(prefix) = token.strip_suffix(suffix) {
            if !prefix.is_empty() && prefix.len() <= 3 && prefix.chars().all(|c| c.is_ascii_digit())
            {
                return true;
            }
        }
    }
    false
}

/// Expand common ISO-4 / IEEE / ACL BibTeX journal abbreviation tokens so
/// `"Trans. Mach. Learn. Res."` and `"Trans. Assoc. Comput. Linguistics"`
/// match their full titles cleanly.
fn expand_venue_abbrev(token: &str) -> &str {
    match token {
        "trans" => "transactions",
        "mach" => "machine",
        "learn" => "learning",
        "res" => "research",
        "assoc" => "association",
        "comput" => "computational",
        "conf" => "conference",
        "int" | "intl" => "international",
        "symp" => "symposium",
        "j" => "journal",
        "artif" => "artificial",
        "intell" => "intelligence",
        "syst" => "systems",
        "inf" => "information",
        "netw" => "networks",
        "recognit" => "recognition",
        "vis" => "vision",
        "lang" => "language",
        "process" => "processing",
        "eng" => "engineering",
        "sci" => "science",
        "rev" => "review",
        "lett" => "letters",
        other => other,
    }
}

/// Normalized venue key: similarity key minus filler words, years, edition
/// ordinals, and trailing volume/issue numbers, with ISO-4 abbreviations
/// expanded, so `"2018 IEEE/CVF Proc. of the 31st CVPR 30"` ≈ `"ieee cvf cvpr"`.
fn venue_key(venue: &str) -> String {
    const FILLER: &[&str] = &[
        "the",
        "of",
        "proceedings",
        "proc",
        "and",
        "a",
        "an",
        "in",
        "on",
        "for",
    ];
    let key = title_similarity_key(venue);
    let tokens: Vec<&str> = key
        .split_whitespace()
        .filter(|token| !FILLER.contains(token) && !is_year_or_ordinal(token))
        .map(expand_venue_abbrev)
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
        "chemrxiv",
        "techrxiv",
        "openreview",
        "lecture notes computer science",
        "lecture notes in computer science",
        "lncs",
        "technical report",
        "preprint",
        "preprints",
    ];
    if NON_VENUES
        .iter()
        .any(|needle| key == *needle || key.starts_with(&format!("{needle} ")))
    {
        return true;
    }
    // Institutional repositories ("UvA-DARE (University of Amsterdam)",
    // "Oxford University Research Archive", "arXiv (Cornell University)") host
    // copies of published papers.
    const REPOSITORY_TOKENS: &[&str] = &[
        "archive",
        "dare",
        "hal",
        "repository",
        "researchgate",
        "university",
        "zenodo",
        "osf",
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
    // Subtitle truncation on either side (e.g. Crossref storing `"Singe"` for
    // `"Singe: leveraging warp specialization…"` or a paper citing a shortened
    // title prefix) is not a mismatch.
    if let Some(local) = m.title.as_deref().filter(|t| !t.trim().is_empty()) {
        let local_key = title_similarity_key(local);
        let remote_key = title_similarity_key(&paper.title);
        let sim = title_similarity(&local_key, &remote_key);
        let threshold = if basis == MatchBasis::Title { 80 } else { 55 };
        let prefix_match = is_subtitle_prefix(&local_key, &remote_key)
            || (basis == MatchBasis::Doi && is_record_truncated_subtitle(local, &paper.title));
        if sim < threshold && !prefix_match {
            issues.push(make_issue(
                "title",
                "title_mismatch",
                &[
                    ("local", local.to_string()),
                    ("record", paper.title.clone()),
                ],
                format!(
                    "cited title “{local}” differs from the record “{}”",
                    paper.title
                ),
            ));
        }
    }

    // Year: an arXiv preprint and its published version routinely differ by
    // one, so only a gap of 2+ signals a real mistake rather than versioning
    // noise. Implausible record years (0/1-digit parses) count as missing.
    let remote_year = paper.year.filter(|y| (1900..=2100).contains(y));
    if let (Some(local), Some(remote)) = (m.year, remote_year) {
        if (local - remote).abs() >= 2 {
            issues.push(make_issue(
                "year",
                "year_mismatch",
                &[("local", local.to_string()), ("record", remote.to_string())],
                format!("cited year {local}, record year {remote}"),
            ));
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
            issues.push(make_issue(
                "venue",
                "venue_mismatch",
                &[("local", local.to_string()), ("record", remote.to_string())],
                format!("cited venue “{local}”, record venue “{remote}”"),
            ));
        }
    }

    // First author comparison ("First Last", "Last, First", and Western ↔
    // East Asian order swaps like "Jin Xu" ↔ "Xu Jin"), plus a guard for
    // `tex+s2` sidecars whose online enrichment overwrote the real author list
    // in `citation.raw` with an institutional group name.
    let mut first_author_ok = true;
    if let (Some(local), Some(remote)) = (
        m.authors.first().map(String::as_str),
        paper.authors.first().map(String::as_str),
    ) {
        if !authors_match_person(local, remote) {
            let raw_confirms_remote = citation
                .raw
                .as_deref()
                .is_some_and(|raw| raw_leads_with_author(raw, remote));
            if !raw_confirms_remote {
                first_author_ok = false;
                issues.push(make_issue(
                    "authors",
                    "first_author_mismatch",
                    &[("local", local.to_string()), ("record", remote.to_string())],
                    format!("cited first author “{local}”, record “{remote}”"),
                ));
            }
        }
    }
    if first_author_ok && m.authors.len() >= 3 && paper.authors.len() >= 2 {
        let remote_authors: Vec<&str> = paper.authors.iter().map(String::as_str).collect();
        let cited_coauthors: Vec<&str> = m
            .authors
            .iter()
            .skip(1)
            .map(String::as_str)
            .filter(|a| {
                let lower = a.trim().to_ascii_lowercase();
                !lower.contains("et al") && lower != "others"
            })
            .collect();
        if cited_coauthors.len() >= 2
            && !cited_coauthors.iter().any(|cited| {
                remote_authors
                    .iter()
                    .any(|remote| authors_match_person(cited, remote))
            })
        {
            issues.push(make_issue(
                "authors",
                "coauthors_mismatch",
                &[],
                "cited co-authors do not match the authoritative author list".into(),
            ));
        }
    }

    // DOI identity: both present and different is the strong hallucination
    // signal — unless one side is the work's arXiv DataCite DOI (version).
    // When `citation.raw` never wrote a DOI at all (i.e. `m.doi` was
    // synthesized during `tex+s2` online enrichment), do not report an arXiv vs
    // published DOI version diff as an error in the paper.
    let doi_explicitly_cited = citation
        .raw
        .as_deref()
        .is_none_or(|raw| latex::extract_doi(raw).is_some());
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
            if basis != MatchBasis::Doi && !is_version_doi_pair(&local, &remote) {
                major = true;
                issues.push(make_issue(
                    "doi",
                    "doi_conflict",
                    &[("local", local.clone()), ("record", remote.clone())],
                    format!(
                        "cited DOI {local}, but the matched record has {remote} — likely a different paper"
                    ),
                ));
            } else if doi_explicitly_cited {
                issues.push(make_issue(
                    "doi",
                    "doi_version",
                    &[("local", local.clone()), ("record", remote.clone())],
                    format!("cited DOI {local}, record DOI {remote} (arXiv vs published version)"),
                ));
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
    let arxiv_id = paper.identifiers.arxiv_id.clone().or_else(|| {
        m.arxiv_id
            .as_deref()
            .filter(|_| basis == MatchBasis::Arxiv)
            .map(|s| latex::strip_arxiv_version(s).to_string())
    });
    let pdf_url = paper.urls.pdf.clone().or_else(|| {
        arxiv_id
            .as_deref()
            .map(|id| format!("https://arxiv.org/pdf/{}", latex::strip_arxiv_version(id)))
    });
    let matched_record = MatchedRecord {
        title: paper.title.clone(),
        authors: paper.authors.clone(),
        year: paper.year,
        venue: paper.venue.clone(),
        doi: paper.identifiers.doi.clone(),
        arxiv_id,
        pdf_url,
        source: source.to_string(),
    };
    let ref_kind = classify_reference_kind(citation, Some(&matched_record));
    CitationCheckEntry {
        citation_id,
        status: status.to_string(),
        ref_kind: Some(ref_kind.to_string()),
        issues,
        matched: Some(matched_record),
        entry_fingerprint: None,
    }
}

/// True when the local citation includes a full `Main: Subtitle` title while
/// the remote database record (commonly ACM Crossref) stored only `Main`.
/// The reverse direction (`"bert"` citing `"BERT: Pre-training..."`) stays a
/// title drift issue so sloppy short citations are still caught.
fn is_record_truncated_subtitle(local: &str, remote: &str) -> bool {
    let Some((head, _)) = local.split_once(':') else {
        return false;
    };
    if remote.contains(':') {
        return false;
    }
    let head_key = title_similarity_key(head);
    let remote_key = title_similarity_key(remote);
    !head_key.is_empty() && head_key == remote_key
}

fn not_found_entry(
    citation: &super::Citation,
    checked: &[&str],
    throttled: &[&str],
) -> CitationCheckEntry {
    let ref_kind = classify_reference_kind(citation, None);
    let checked_names = if checked.is_empty() {
        "Crossref, OpenAlex, arXiv, Semantic Scholar".to_string()
    } else {
        join_source_names(checked)
    };
    let issue = if throttled.is_empty() {
        make_issue(
            "not-found",
            "not_found",
            &[("checked", checked_names.clone())],
            format!(
                "no matching record found in {checked_names} — possibly a hallucinated or misspelled reference"
            ),
        )
    } else {
        let throttled_names = join_source_names(throttled);
        make_issue(
            "not-found",
            "not_found_partial",
            &[
                ("checked", checked_names.clone()),
                ("throttled", throttled_names.clone()),
            ],
            format!(
                "no matching record found in {checked_names} ({throttled_names} temporarily rate-limited) — verify this reference"
            ),
        )
    };
    CitationCheckEntry {
        citation_id: citation.id.clone(),
        status: "major".to_string(),
        ref_kind: Some(ref_kind.to_string()),
        issues: vec![issue],
        matched: None,
        entry_fingerprint: None,
    }
}

fn issue_error_entry(citation: &super::Citation, issue: CitationCheckIssue) -> CitationCheckEntry {
    let ref_kind = classify_reference_kind(citation, None);
    CitationCheckEntry {
        citation_id: citation.id.clone(),
        status: "error".to_string(),
        ref_kind: Some(ref_kind.to_string()),
        issues: vec![issue],
        matched: None,
        entry_fingerprint: None,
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
/// reference; an incremental run skips settled entries whose `.bib` metadata
/// fingerprint has not changed since they were verified.
fn resolve_targets(
    citations: &[super::Citation],
    previous: Option<&CitationCheckSidecar>,
    retry_failed_only: bool,
) -> HashSet<String> {
    let all = || -> HashSet<String> { citations.iter().map(|c| c.id.clone()).collect() };
    if !retry_failed_only {
        return all();
    }
    let Some(previous) = previous else {
        return all();
    };
    let prev_by_id: HashMap<&str, &CitationCheckEntry> = previous
        .entries
        .iter()
        .map(|entry| (entry.citation_id.as_str(), entry))
        .collect();
    citations
        .iter()
        .filter(|citation| {
            let Some(prev) = prev_by_id.get(citation.id.as_str()) else {
                return true;
            };
            if prev.status == "error" {
                return true;
            }
            if let Some(prev_fp) = prev.entry_fingerprint.as_deref() {
                return prev_fp != citation_fingerprint(citation);
            }
            false
        })
        .map(|citation| citation.id.clone())
        .collect()
}

struct IncrementalBuffer {
    by_id: HashMap<String, CitationCheckEntry>,
    unsaved: usize,
    last_flush: Instant,
}

fn persist_snapshot(
    project: &super::source::AuditProject,
    vault: &Path,
    target_rel: &str,
    ordered_ids: &[String],
    by_id: &HashMap<String, CitationCheckEntry>,
) -> Result<CitationCheckSidecar, AppError> {
    let _lock = project.lock()?;
    let latest_project =
        super::source::AuditProject::resolve(vault, target_rel).unwrap_or_else(|_| project.clone());
    let latest_cite = latest_project.cite_sidecar();
    let latest_fps: HashMap<String, String> = latest_cite
        .citations
        .iter()
        .map(|c| (c.id.clone(), citation_fingerprint(c)))
        .collect();

    let mut merged_entries: Vec<CitationCheckEntry> = Vec::with_capacity(by_id.len());
    for id in ordered_ids {
        if let Some(entry) = by_id.get(id) {
            if latest_fps
                .get(&entry.citation_id)
                .is_some_and(|cur_fp| entry.entry_fingerprint.as_deref() == Some(cur_fp.as_str()))
            {
                merged_entries.push(entry.clone());
            }
        }
    }
    let summary = summarize(&merged_entries);
    let sidecar = CitationCheckSidecar {
        schema_version: CHECK_SCHEMA_VERSION,
        generated_at: crate::time::now_rfc3339_millis(),
        summary,
        entries: merged_entries,
    };
    write_check_sidecar(&project.sidecar_path(), &sidecar)?;
    Ok(sidecar)
}

/// Evaluate a cloud batch proxy response for one citation through the exact
/// same local candidate-selection, multi-source fusion, and OpenAlex edition
/// reconciliation logic used by direct lookups.
///
/// Returns `None` whenever the cloud response is incomplete or rate-limited so
/// `check_citations` transparently falls back to local direct resolution.
fn resolve_from_cloud(
    citation: &super::Citation,
    item: &super::cloud::CloudItemResponse,
) -> Option<ResolveOutcome> {
    use super::cloud::CloudMatchBasis;

    let build_report = || {
        let mut report = SourceReport::default();
        for &src in &item.checked {
            report.note_clean(src);
        }
        for &src in &item.throttled {
            report.note_throttled(src);
        }
        report
    };

    match item.match_basis {
        Some(CloudMatchBasis::Doi) => {
            let pairs: Vec<(ApiPaper, &'static str)> = item
                .candidates
                .iter()
                .map(|c| (c.paper.clone(), c.source))
                .collect();
            let (mut fused, source) = fuse_candidates(citation, pairs)?;
            for cand in &item.candidates {
                if cand.source == "openalex" && !cand.editions.is_empty() {
                    apply_openalex_alt_edition(citation, &mut fused, &cand.paper, &cand.editions);
                }
            }
            Some(ResolveOutcome::Matched(
                Box::new(fused),
                source,
                MatchBasis::Doi,
            ))
        }
        Some(CloudMatchBasis::Arxiv) => {
            let bare = citation
                .metadata
                .arxiv_id
                .as_deref()
                .map(str::trim)
                .map(latex::strip_arxiv_version)
                .filter(|s| !s.is_empty());
            let arxiv_anchor = item
                .candidates
                .iter()
                .find(|c| c.source == "arxiv")
                .map(|c| &c.paper);
            let mut primary_pairs: Vec<(ApiPaper, &'static str)> = Vec::new();
            let mut crossref_rows: Vec<ApiPaper> = Vec::new();
            for cand in &item.candidates {
                match cand.source {
                    "arxiv" | "s2" => primary_pairs.push((cand.paper.clone(), cand.source)),
                    "openalex" => {
                        if openalex_confirms_arxiv_work(bare, arxiv_anchor, citation, &cand.paper) {
                            primary_pairs.push((cand.paper.clone(), cand.source));
                        }
                    }
                    "crossref" => crossref_rows.push(cand.paper.clone()),
                    _ => {}
                }
            }
            let (mut fused, source) = fuse_candidates(citation, primary_pairs)?;
            if let Some(bare_id) = bare {
                if fused.identifiers.arxiv_id.is_none() {
                    fused.identifiers.arxiv_id = Some(bare_id.to_string());
                }
                if fused.urls.pdf.is_none() {
                    fused.urls.pdf = Some(format!("https://arxiv.org/pdf/{bare_id}"));
                }
            }
            if citation_has_real_venue(citation) && paper_has_preprint_only_venue(&fused) {
                let title_key = title_similarity_key(&fused.title);
                if !title_key.is_empty() {
                    if let Some(published) = crossref_rows
                        .into_iter()
                        .filter(|cand| {
                            !paper_has_preprint_only_venue(cand)
                                && title_similarity(&title_key, &title_similarity_key(&cand.title))
                                    >= 90
                                && same_first_author_papers(&fused, cand)
                        })
                        .max_by_key(|cand| {
                            (
                                venue_agrees(citation, cand),
                                same_year(citation, cand),
                                title_similarity(&title_key, &title_similarity_key(&cand.title)),
                                cand.identifiers.doi.is_some(),
                            )
                        })
                    {
                        merge_published_details(&mut fused, &published);
                    }
                }
            }
            // Reconcile alternate conference/journal editions against the
            // authoritative fused work (even when the user mistyped the local
            // title in `.bib`).
            for cand in &item.candidates {
                if cand.source == "openalex"
                    && !cand.editions.is_empty()
                    && (openalex_confirms_arxiv_work(bare, Some(&fused), citation, &cand.paper)
                        || papers_refer_to_same_work(&fused, &cand.paper))
                {
                    apply_openalex_alt_edition(citation, &mut fused, &cand.paper, &cand.editions);
                }
            }
            if citation_has_real_venue(citation)
                && paper_has_preprint_only_venue(&fused)
                && !item.checked.contains(&"crossref")
            {
                return None;
            }
            Some(ResolveOutcome::Matched(
                Box::new(fused),
                source,
                MatchBasis::Arxiv,
            ))
        }
        Some(CloudMatchBasis::Title) => {
            let comparison_title = citation
                .metadata
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| citation.raw.as_deref().and_then(raw_title_guess))?;
            let local_key = title_similarity_key(&comparison_title);
            let mut confirmed: Vec<(ApiPaper, &'static str)> = Vec::new();
            let mut unconfirmed: Option<CitationCheckIssue> = None;

            for src in ["openalex", "crossref", "arxiv", "s2"] {
                let rows: Vec<ApiPaper> = item
                    .candidates
                    .iter()
                    .filter(|c| c.source == src)
                    .map(|c| c.paper.clone())
                    .collect();
                if rows.is_empty() {
                    continue;
                }
                match pick_best_candidate(rows, citation, &local_key) {
                    CandidatePick::Confirmed(paper) => confirmed.push((*paper, src)),
                    CandidatePick::Unconfirmed(issue) => {
                        unconfirmed.get_or_insert(issue);
                    }
                    CandidatePick::None => {}
                }
            }

            if let Some((mut fused, source)) = fuse_candidates(citation, confirmed) {
                for cand in &item.candidates {
                    if cand.source == "openalex"
                        && !cand.editions.is_empty()
                        && papers_refer_to_same_work(&fused, &cand.paper)
                    {
                        apply_openalex_alt_edition(
                            citation,
                            &mut fused,
                            &cand.paper,
                            &cand.editions,
                        );
                    }
                }
                if citation_has_real_venue(citation)
                    && paper_has_preprint_only_venue(&fused)
                    && !item.checked.contains(&"crossref")
                {
                    return None;
                }
                return Some(ResolveOutcome::Matched(
                    Box::new(fused),
                    source,
                    MatchBasis::Title,
                ));
            }

            if let Some(issue) = unconfirmed {
                let report = build_report();
                if matches!(
                    classify_unresolved(&report),
                    ResolveOutcome::NotFound { .. }
                ) {
                    return Some(ResolveOutcome::Unconfirmed(issue));
                }
                return None;
            }

            let report = build_report();
            match classify_unresolved(&report) {
                outcome @ ResolveOutcome::NotFound { .. } => Some(outcome),
                _ => None,
            }
        }
        None => {
            let report = build_report();
            match classify_unresolved(&report) {
                outcome @ ResolveOutcome::NotFound { .. } => Some(outcome),
                _ => None,
            }
        }
    }
}

/// Check every reference of a writing target (`.tex` project or standalone `.bib`)
/// against scholarly databases and web URLs, persisting verdicts incrementally
/// under `{vault}/.agentero/writing-audit/<key>/citation-audit.json`.
///
/// Unrelated `.tex` edits during the run never discard results, and cancelling
/// mid-run preserves every entry already verified on disk.
pub async fn check_citations(
    vault: &Path,
    target_rel: &str,
    hooks: CheckHooks,
    retry_failed_only: bool,
) -> Result<CitationCheckSidecar, AppError> {
    let project = super::source::AuditProject::resolve(vault, target_rel)?;
    let cite = project.cite_sidecar();
    let out_path = project.sidecar_path();
    let previous = read_check_sidecar(&out_path);
    let targets = resolve_targets(&cite.citations, previous.as_ref(), retry_failed_only);
    let previous_by_id: HashMap<String, CitationCheckEntry> = previous
        .map(|sidecar| {
            sidecar
                .entries
                .into_iter()
                .map(|entry| (entry.citation_id.clone(), entry))
                .collect()
        })
        .unwrap_or_default();

    let citations = cite.citations;
    let total = citations.len();
    let ordered_ids: Vec<String> = citations.iter().map(|c| c.id.clone()).collect();

    let cancelled_hook = hooks.cancelled.clone();
    let progress_hook = hooks.progress.clone();

    // Seed incremental persistence with untouched reused entries so partial
    // flushes never erase previously verified citations.
    let mut initial_map: HashMap<String, CitationCheckEntry> = HashMap::new();
    for citation in &citations {
        if !targets.contains(&citation.id) {
            if let Some(prev) = previous_by_id.get(&citation.id) {
                let mut entry = prev.clone();
                if entry.entry_fingerprint.is_none() {
                    entry.entry_fingerprint = Some(citation_fingerprint(citation));
                }
                initial_map.insert(citation.id.clone(), entry);
            }
        }
    }

    // 1. Try cloud batch citation proxy first (global KV cache + server-keyed
    //    OpenAlex/Crossref/arXiv). Fail-open: any error or partial result falls
    //    through cleanly to local direct lookups below.
    let cloud_items = super::cloud::build_request_items(
        &citations,
        &targets,
        |c| {
            let kind = classify_reference_kind(c, None);
            is_web_resource_kind(kind) && citation_url(c).is_some()
        },
        |c| c.raw.as_deref().and_then(raw_title_guess),
    );
    let cloud_responses = super::cloud::resolve_batch(cloud_items, &cancelled_hook).await;
    let mut settled_cloud: HashMap<String, ResolveOutcome> = HashMap::new();
    for citation in &citations {
        if let Some(resp) = cloud_responses.get(&citation.id) {
            if let Some(outcome) = resolve_from_cloud(citation, resp) {
                settled_cloud.insert(citation.id.clone(), outcome);
            }
        }
    }
    let local_targets: HashSet<String> = targets
        .iter()
        .filter(|id| !settled_cloud.contains_key(*id))
        .cloned()
        .collect();
    let cloud_outcomes = Arc::new(Mutex::new(settled_cloud));

    // 2. Batch-prefetch arXiv IDs only for references still needing local lookup.
    let arxiv_cache =
        Arc::new(prefetch_arxiv_ids(&citations, &local_targets, &cancelled_hook).await);

    let buffer = Arc::new(Mutex::new(IncrementalBuffer {
        by_id: initial_map,
        unsaved: 0,
        last_flush: Instant::now(),
    }));
    let done = AtomicUsize::new(0);
    let done_counter = &done;
    let cancelled_seen = AtomicBool::new(false);
    let cancelled_flag = &cancelled_seen;
    let vault_buf = vault.to_path_buf();
    let target_owned = target_rel.to_string();

    let _entries: Vec<()> = stream::iter(citations)
        .map(|citation| {
            let cancelled_hook = cancelled_hook.clone();
            let progress_hook = progress_hook.clone();
            let arxiv_cache = arxiv_cache.clone();
            let cloud_outcomes = cloud_outcomes.clone();
            let buffer = buffer.clone();
            let project_ref = &project;
            let vault_ref = &vault_buf;
            let target_ref = &target_owned;
            let ordered_ref = &ordered_ids;
            let fp = citation_fingerprint(&citation);
            let reused = if targets.contains(&citation.id) {
                None
            } else {
                previous_by_id.get(&citation.id).cloned()
            };
            async move {
                if cancelled_hook.as_ref().is_some_and(|cancelled| cancelled()) {
                    cancelled_flag.store(true, Ordering::Relaxed);
                    return;
                }
                let mut entry = match reused {
                    Some(entry) => entry,
                    None => {
                        let initial_kind = classify_reference_kind(&citation, None);
                        if is_web_resource_kind(initial_kind) && citation_url(&citation).is_some() {
                            verify_web_reference(&citation, initial_kind).await
                        } else {
                            let cloud_hit = cloud_outcomes
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(&citation.id);
                            let outcome = match cloud_hit {
                                Some(hit) => hit,
                                None => {
                                    resolve_reference(&citation, &arxiv_cache, &cancelled_hook)
                                        .await
                                }
                            };
                            match outcome {
                                ResolveOutcome::Matched(paper, source, basis) => {
                                    compare_citation(&citation, &paper, source, basis)
                                }
                                ResolveOutcome::NotFound { checked, throttled } => {
                                    if is_web_resource_kind(initial_kind) {
                                        verify_web_reference(&citation, initial_kind).await
                                    } else if let Some(url_kind) = web_kind_from_url(&citation) {
                                        verify_web_reference(&citation, url_kind).await
                                    } else {
                                        not_found_entry(&citation, &checked, &throttled)
                                    }
                                }
                                ResolveOutcome::Unconfirmed(issue)
                                | ResolveOutcome::Failed(issue) => {
                                    issue_error_entry(&citation, issue)
                                }
                            }
                        }
                    }
                };
                if cancelled_hook.as_ref().is_some_and(|cancelled| cancelled()) {
                    cancelled_flag.store(true, Ordering::Relaxed);
                }
                if entry.entry_fingerprint.is_none() {
                    entry.entry_fingerprint = Some(fp);
                }

                let snapshot_to_flush = {
                    let mut guard = buffer.lock().unwrap_or_else(|e| e.into_inner());
                    guard.by_id.insert(entry.citation_id.clone(), entry);
                    guard.unsaved += 1;
                    if guard.unsaved >= INCREMENTAL_FLUSH_EVERY
                        || guard.last_flush.elapsed() >= INCREMENTAL_FLUSH_INTERVAL
                    {
                        guard.unsaved = 0;
                        guard.last_flush = Instant::now();
                        Some(guard.by_id.clone())
                    } else {
                        None
                    }
                };
                if let Some(snapshot) = snapshot_to_flush {
                    let _ = persist_snapshot(
                        project_ref,
                        vault_ref,
                        target_ref,
                        ordered_ref,
                        &snapshot,
                    );
                }

                let done_now = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                if let Some(progress) = progress_hook.as_ref() {
                    progress(done_now, total);
                }
            }
        })
        .buffer_unordered(RESOLVE_CONCURRENCY)
        .collect()
        .await;

    // Always persist whatever completed before checking cancellation so partial
    // runs resume cleanly instead of throwing away verified entries.
    let final_map = buffer
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .by_id
        .clone();
    let sidecar = persist_snapshot(&project, vault, target_rel, &ordered_ids, &final_map)?;

    if cancelled_seen.load(Ordering::Relaxed) || cancelled_hook.as_ref().is_some_and(|f| f()) {
        return Err(AppError::domain("cancelled", "citation check cancelled"));
    }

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
        let cite = crate::features::paper::analyze::refs::read_sidecar(
            &vault.join("papers/2603.21528/source").join(SIDECAR_FILE),
        )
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
                ref_kind: None,
                issues: vec![],
                matched: None,
                entry_fingerprint: None,
            },
            CitationCheckEntry {
                citation_id: "2".into(),
                status: "minor".into(),
                ref_kind: None,
                issues: vec![],
                matched: None,
                entry_fingerprint: None,
            },
            CitationCheckEntry {
                citation_id: "3".into(),
                status: "major".into(),
                ref_kind: None,
                issues: vec![],
                matched: None,
                entry_fingerprint: None,
            },
            CitationCheckEntry {
                citation_id: "4".into(),
                status: "error".into(),
                ref_kind: None,
                issues: vec![],
                matched: None,
                entry_fingerprint: None,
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
    fn retry_targets_unsettled_and_edited_references() {
        let citations = vec![
            citation("a", "A", Some(2020), None, None),
            citation("b", "B", Some(2021), None, None),
            citation("c", "C", None, None, None),
            citation("d", "D Updated", Some(2024), None, None),
        ];
        let old_d = citation("d", "D Old", Some(2023), None, None);
        let previous = CitationCheckSidecar {
            schema_version: CHECK_SCHEMA_VERSION,
            generated_at: String::new(),
            summary: CitationCheckSummary::default(),
            entries: vec![
                CitationCheckEntry {
                    citation_id: "a".into(),
                    status: "verified".into(),
                    ref_kind: None,
                    issues: Vec::new(),
                    matched: None,
                    entry_fingerprint: Some(citation_fingerprint(&citations[0])),
                },
                CitationCheckEntry {
                    citation_id: "b".into(),
                    status: "error".into(),
                    ref_kind: None,
                    issues: Vec::new(),
                    matched: None,
                    entry_fingerprint: Some(citation_fingerprint(&citations[1])),
                },
                CitationCheckEntry {
                    citation_id: "d".into(),
                    status: "minor".into(),
                    ref_kind: None,
                    issues: Vec::new(),
                    matched: None,
                    entry_fingerprint: Some(citation_fingerprint(&old_d)),
                },
            ],
        };

        // A full run resolves everything.
        assert_eq!(resolve_targets(&citations, Some(&previous), false).len(), 4);
        // A retry run keeps untouched settled entries (`a`), and re-checks failed (`b`),
        // missing (`c`), AND metadata-edited (`d`) entries.
        let retry = resolve_targets(&citations, Some(&previous), true);
        assert_eq!(retry.len(), 3);
        assert!(retry.contains("b"));
        assert!(retry.contains("c"));
        assert!(retry.contains("d"));
        assert!(!retry.contains("a"));
        // Without an earlier run there is nothing to keep.
        assert_eq!(resolve_targets(&citations, None, true).len(), 4);
    }

    #[test]
    fn classify_unresolved_settles_crossref_plus_arxiv_under_anonymous_throttling() {
        let mut report = SourceReport::default();
        report.note_clean("crossref");
        report.note_clean("arxiv");
        report.note_throttled("openalex");
        report.note_throttled("s2");

        match classify_unresolved(&report) {
            ResolveOutcome::NotFound { checked, throttled } => {
                assert_eq!(checked, vec!["crossref", "arxiv"]);
                assert_eq!(throttled, vec!["openalex", "s2"]);
            }
            _ => panic!("expected NotFound when Crossref and arXiv both answered cleanly"),
        }

        // If Crossref itself failed and only arXiv answered, keep it retryable.
        let mut outage = SourceReport::default();
        outage.note_error("crossref", ApiError::Network("connection timed out".into()));
        outage.note_clean("arxiv");
        outage.note_throttled("openalex");
        match classify_unresolved(&outage) {
            ResolveOutcome::Failed(issue) => {
                assert_eq!(issue.code.as_deref(), Some("lookup_network"));
            }
            _ => panic!("expected retryable network failure when Crossref failed"),
        }

        // If every source was rate-limited, report rate_limited.
        let mut all_429 = SourceReport::default();
        all_429.note_throttled("crossref");
        all_429.note_throttled("openalex");
        all_429.note_throttled("s2");
        match classify_unresolved(&all_429) {
            ResolveOutcome::Failed(issue) => {
                assert_eq!(issue.code.as_deref(), Some("lookup_rate_limited"));
                assert_eq!(
                    issue.params.get("sources").map(String::as_str),
                    Some("Crossref, OpenAlex, Semantic Scholar")
                );
            }
            _ => panic!("expected rate-limited error"),
        }
    }

    #[tokio::test]
    async fn crossref_micro_retry_recovers_single_glitch_without_retrying_404() {
        let calls = AtomicUsize::new(0);
        let ok = crossref_with_micro_retry(
            || {
                let n = calls.fetch_add(1, Ordering::Relaxed);
                async move {
                    if n == 0 {
                        Err(ApiError::RateLimited)
                    } else {
                        Ok(42)
                    }
                }
            },
            &None,
        )
        .await;
        assert_eq!(ok.unwrap(), 42);
        assert_eq!(calls.load(Ordering::Relaxed), 2);

        let calls_404 = AtomicUsize::new(0);
        let err = crossref_with_micro_retry(
            || {
                calls_404.fetch_add(1, Ordering::Relaxed);
                async { Err::<i32, _>(ApiError::NotFound) }
            },
            &None,
        )
        .await;
        assert!(matches!(err, Err(ApiError::NotFound)));
        assert_eq!(calls_404.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn raw_title_guess_handles_ieee_quoted_titles() {
        let ieee =
            r#"A. Vaswani et al., "Attention is all you need," in Advances in NeurIPS, 2017."#;
        assert_eq!(
            raw_title_guess(ieee).as_deref(),
            Some("Attention is all you need")
        );
        let smart = "K. He et al., \u{201c}Deep Residual Learning for Image Recognition.\u{201d} CVPR 2016.";
        assert_eq!(
            raw_title_guess(smart).as_deref(),
            Some("Deep Residual Learning for Image Recognition")
        );
    }

    #[test]
    fn author_family_folds_diacritics_and_strips_punctuation() {
        assert_eq!(
            first_author_family("Bernhard Schölkopf"),
            first_author_family("Scholkopf, B.")
        );
        assert_eq!(
            first_author_family("K. He."),
            first_author_family("Kaiming He")
        );
    }

    #[test]
    fn fabricated_coauthors_flag_minor_author_issue() {
        let mut c = citation("c1", "A Study of Things", Some(2020), None, None);
        c.metadata.authors = vec![
            "Jacob Devlin".into(),
            "Fake Person One".into(),
            "Fake Person Two".into(),
        ];
        let mut p = api_paper("A Study of Things", Some(2020), None, None);
        p.authors = vec![
            "Jacob Devlin".into(),
            "Ming-Wei Chang".into(),
            "Kenton Lee".into(),
        ];
        let entry = compare_citation(&c, &p, "openalex", MatchBasis::Title);
        assert_eq!(entry.status, "minor");
        assert!(entry.issues.iter().any(|i| i.field == "authors"));
    }

    #[test]
    fn venue_key_ignores_years_and_ordinals_and_handles_extended_aliases() {
        assert!(same_venue(
            "IJCV",
            "International Journal of Computer Vision"
        ));
        assert!(same_venue(
            "WACV",
            "2023 IEEE/CVF Winter Conference on Applications of Computer Vision"
        ));
        assert!(same_venue(
            "CVPR",
            "Proceedings of the 31st IEEE/CVF Conference on Computer Vision and Pattern Recognition"
        ));
        assert!(same_venue("arXiv (Cornell University)", "ICML"));
    }

    #[test]
    fn pick_best_candidate_prefers_matching_author_and_venue_over_reprint() {
        let mut c = citation(
            "kriz",
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2012),
            Some("NeurIPS"),
            None,
        );
        c.metadata.authors = vec!["Alex Krizhevsky".into()];
        let wrong_author = ApiPaper {
            authors: vec!["Someone Else".into()],
            year: Some(2022),
            ..api_paper(
                "ImageNet Classification with Deep Convolutional Neural Networks",
                Some(2022),
                Some("Some Book"),
                None,
            )
        };
        let mut right_preprint = api_paper(
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2012),
            Some("arXiv (Cornell University)"),
            None,
        );
        right_preprint.authors = vec!["Alex Krizhevsky".into()];
        let mut right_published = api_paper(
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2012),
            Some("Advances in Neural Information Processing Systems"),
            Some("10.1145/3065386"),
        );
        right_published.authors = vec!["Alex Krizhevsky".into()];

        let key = title_similarity_key(c.metadata.title.as_deref().unwrap());
        match pick_best_candidate(
            vec![wrong_author, right_preprint, right_published],
            &c,
            &key,
        ) {
            CandidatePick::Confirmed(paper) => {
                assert_eq!(
                    paper.venue.as_deref(),
                    Some("Advances in Neural Information Processing Systems")
                );
            }
            _ => panic!("expected confirmed published record"),
        }
    }

    #[test]
    fn arxiv_match_derives_pdf_url_when_record_lacks_one() {
        let mut c = citation("c1", "Attention Is All You Need", Some(2017), None, None);
        c.metadata.arxiv_id = Some("1706.03762v7".into());
        let p = api_paper("Attention Is All You Need", Some(2017), None, None);
        let entry = compare_citation(&c, &p, "crossref", MatchBasis::Arxiv);
        let matched = entry.matched.expect("matched");
        assert_eq!(matched.arxiv_id.as_deref(), Some("1706.03762"));
        assert_eq!(
            matched.pdf_url.as_deref(),
            Some("https://arxiv.org/pdf/1706.03762")
        );
    }

    #[test]
    fn east_asian_swapped_author_order_matches_same_person() {
        assert!(authors_match_person("Jin Xu", "Xu Jin"));
        assert!(authors_match_person("Jin Hong Xu", "Xu Jin"));
        assert!(!authors_match_person("Jin Xu", "Jin Li"));
        assert!(!authors_match_person("Alice Smith", "Bob Jones"));

        let mut c = citation(
            "qwen3",
            "Qwen3-Omni Technical Report",
            Some(2025),
            None,
            None,
        );
        c.metadata.authors = vec!["Jin Xu".into(), "Zhifang Guo".into()];
        let mut p = api_paper(
            "Qwen3-Omni Technical Report",
            Some(2025),
            Some("arXiv"),
            None,
        );
        p.authors = vec!["Xu Jin".into(), "Zhifang Guo".into()];
        let entry = compare_citation(&c, &p, "openalex", MatchBasis::Arxiv);
        assert_eq!(entry.status, "verified");
        assert_eq!(entry.ref_kind.as_deref(), Some("tech-report"));
    }

    #[test]
    fn tex_s2_overwritten_author_and_synthesized_arxiv_doi_do_not_false_flag() {
        // S2 enrichment overwrote authors with "Alibaba Token Foundry" while raw leads with Chuanmeng Bian.
        let mut c = citation(
            "asr",
            "Qwen-Audio-3.1-ASR Technical Report",
            Some(2026),
            None,
            Some("10.48550/arXiv.2610.28711"),
        );
        c.raw = Some(
            "Chuanmeng Bian, Daren Chen, et al. Qwen-Audio-3.1-ASR Technical Report. arXiv preprint arXiv:2610.28711, 2026."
                .into(),
        );
        c.metadata.authors = vec!["Alibaba Token Foundry".into()];
        let mut p = api_paper(
            "Qwen-Audio-3.1-ASR Technical Report",
            Some(2026),
            Some("arXiv"),
            Some("10.48550/arxiv.2610.28711"),
        );
        p.authors = vec!["Chuanmeng Bian".into(), "Daren Chen".into()];
        let entry = compare_citation(&c, &p, "openalex", MatchBasis::Doi);
        assert_eq!(entry.status, "verified");

        // S2 enrichment synthesized an arXiv DOI that was never in citation.raw.
        let mut c2 = citation(
            "gama",
            "GAMA: A Large Audio-Language Model",
            Some(2024),
            Some("EMNLP"),
            Some("10.48550/arXiv.2406.11768"),
        );
        c2.raw = Some(
            "Sreyan Ghosh et al. GAMA: A Large Audio-Language Model. In EMNLP, 2024. https://aclanthology.org/2024.emnlp-main.361/."
                .into(),
        );
        let p2 = api_paper(
            "GAMA: A Large Audio-Language Model",
            Some(2024),
            Some("Conference on Empirical Methods in Natural Language Processing"),
            Some("10.18653/v1/2024.emnlp-main.361"),
        );
        let entry2 = compare_citation(&c2, &p2, "openalex", MatchBasis::Title);
        assert_eq!(entry2.status, "verified");
    }

    #[test]
    fn classifies_blog_code_dataset_docs_webpage_and_preprint_kinds() {
        let mut blog = citation(
            "b1",
            "Introducing System One Models & Jev",
            Some(2026),
            Some("TypeSafe AI Blog"),
            None,
        );
        blog.metadata.url =
            Some("https://typesafe.ai/blog/introducing-system-one-models-and-jev".into());
        assert_eq!(classify_reference_kind(&blog, None), "blog");

        let mut gblog = citation("b2", "Gemini Decisions API", Some(2026), None, None);
        gblog.metadata.url = Some(
            "https://blog.google/innovation-and-ai/technology/developers-tools/gemini-decisions-api/"
                .into(),
        );
        assert_eq!(classify_reference_kind(&gblog, None), "blog");

        let mut repo = citation("c1", "PyTorch", Some(2024), None, None);
        repo.metadata.url = Some("https://github.com/pytorch/pytorch".into());
        assert_eq!(classify_reference_kind(&repo, None), "code");

        let mut hf = citation("d1", "AudioSet", Some(2024), None, None);
        hf.metadata.url = Some("https://huggingface.co/datasets/agkphysics/AudioSet".into());
        assert_eq!(classify_reference_kind(&hf, None), "dataset");

        let mut docs = citation("doc1", "CUDA Guide", Some(2024), None, None);
        docs.metadata.url = Some("https://docs.nvidia.com/cuda/".into());
        assert_eq!(classify_reference_kind(&docs, None), "docs");

        let mut preprint = citation("p1", "Some Preprint", Some(2025), None, None);
        preprint.metadata.arxiv_id = Some("2501.00001".into());
        assert_eq!(classify_reference_kind(&preprint, None), "preprint");

        let mut notion = citation("n1", "Oat-Zero Pilot Study", Some(2025), None, None);
        notion.metadata.url = Some("https://oatllm.notion.site/oat-zero".into());
        assert_eq!(classify_reference_kind(&notion, None), "blog");

        let mut openai_idx = citation(
            "o1",
            "Introducing SimpleQA",
            Some(2024),
            Some("OpenAI"),
            None,
        );
        openai_idx.metadata.url = Some("https://openai.com/index/introducing-simpleqa/".into());
        assert_eq!(classify_reference_kind(&openai_idx, None), "blog");
    }

    #[test]
    fn venue_handles_iso_abbreviations_and_hlt_naacl_and_colon_subtitles() {
        assert!(same_venue(
            "Trans. Mach. Learn. Res.",
            "Transactions on machine learning research"
        ));
        assert!(same_venue(
            "Trans. Assoc. Comput. Linguistics",
            "Transactions of the Association for Computational Linguistics"
        ));
        assert!(same_venue(
            "North American Chapter of the Association for Computational Linguistics",
            "Proceedings of the main conference on Human Language Technology Conference of the North American Chapter of the Association for Computational Linguistics  -"
        ));
        assert!(same_venue(
            "Thirty-seventh Conference on Neural Information Processing Systems",
            "Advances in Neural Information Processing Systems 36"
        ));
        assert!(is_record_truncated_subtitle(
            "Singe: leveraging warp specialization for high performance on GPUs",
            "Singe"
        ));
        assert!(!is_record_truncated_subtitle(
            "bert",
            "BERT: Pre-training of Deep Bidirectional Transformers"
        ));
        let gsm8k = citation(
            "gsm8k",
            "Training verifiers to solve math word problems",
            Some(2021),
            None,
            None,
        );
        let corrupted = api_paper(
            "Socratic guiding questions in synthetic arithmetic data: matched LoRA runs (revision v2)",
            Some(2025),
            None,
            None,
        );
        assert!(!arxiv_openalex_title_agrees(&gsm8k, &corrupted));
        let real_gsm8k = api_paper(
            "Training Verifiers to Solve Math Word Problems",
            Some(2021),
            None,
            None,
        );
        assert!(arxiv_openalex_title_agrees(&gsm8k, &real_gsm8k));
    }

    #[test]
    fn fuse_candidates_merges_complementary_fields_across_sources() {
        let mut c = citation(
            "singe",
            "Singe: leveraging warp specialization for high performance on GPUs",
            Some(2014),
            Some("PPoPP"),
            None,
        );
        c.metadata.authors = vec!["Michael Bauer".into(), "Sean Treichler".into()];

        let crossref = ApiPaper {
            identifiers: PaperIdentifiers {
                doi: Some("10.1145/2555243.2555258".into()),
                arxiv_id: None,
                isbn: None,
                pmid: None,
            },
            title: "Singe".into(),
            authors: vec!["Michael Bauer".into()],
            year: Some(2014),
            venue: Some("PPoPP".into()),
            urls: PaperUrls::default(),
            source: "crossref",
            ..ApiPaper::default()
        };
        let arxiv = ApiPaper {
            identifiers: PaperIdentifiers {
                doi: Some("10.48550/arXiv.1401.1234".into()),
                arxiv_id: Some("1401.1234".into()),
                isbn: None,
                pmid: None,
            },
            title: "Singe: leveraging warp specialization for high performance on GPUs".into(),
            authors: vec!["Michael Bauer".into(), "Sean Treichler".into()],
            year: Some(2014),
            venue: Some("arXiv".into()),
            urls: PaperUrls {
                pdf: Some("https://arxiv.org/pdf/1401.1234".into()),
                html: None,
                landing: None,
            },
            source: "arxiv",
            ..ApiPaper::default()
        };

        let (fused, source) = fuse_candidates(&c, vec![(crossref, "crossref"), (arxiv, "arxiv")])
            .expect("fused record");
        assert_eq!(source, "crossref");
        assert_eq!(
            fused.title,
            "Singe: leveraging warp specialization for high performance on GPUs"
        );
        assert_eq!(
            fused.identifiers.doi.as_deref(),
            Some("10.1145/2555243.2555258")
        );
        assert_eq!(fused.identifiers.arxiv_id.as_deref(), Some("1401.1234"));
        assert_eq!(
            fused.urls.pdf.as_deref(),
            Some("https://arxiv.org/pdf/1401.1234")
        );
        assert_eq!(fused.authors.len(), 2);
        assert_eq!(fused.venue.as_deref(), Some("PPoPP"));
    }

    #[test]
    fn openalex_alt_edition_reconciles_conference_reprint_without_masking_drifts() {
        let mut alexnet = citation(
            "krizhevsky2012",
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2012),
            Some("NeurIPS"),
            None,
        );
        alexnet.metadata.authors = vec!["Alex Krizhevsky".into(), "Ilya Sutskever".into()];

        let mut cacm_reprint = api_paper(
            "ImageNet classification with deep convolutional neural networks",
            Some(2017),
            Some("Communications of the ACM"),
            Some("10.1145/3065386"),
        );
        cacm_reprint.authors = vec!["Alex Krizhevsky".into(), "Ilya Sutskever".into()];
        let editions = vec![
            OpenAlexEdition {
                venue: "Communications of the ACM".into(),
                source_type: Some("journal".into()),
                year_hint: None,
                landing_url: Some("https://doi.org/10.1145/3065386".into()),
                pdf_url: None,
            },
            OpenAlexEdition {
                venue: "neural information processing systems".into(),
                source_type: Some("conference".into()),
                year_hint: None,
                landing_url: None,
                pdf_url: Some("https://proceedings.neurips.cc/paper/4824.pdf".into()),
            },
        ];

        let oa_snap = cacm_reprint.clone();
        apply_openalex_alt_edition(&alexnet, &mut cacm_reprint, &oa_snap, &editions);
        let verdict = compare_citation(&alexnet, &cacm_reprint, "crossref", MatchBasis::Title);
        assert_eq!(verdict.status, "verified");

        // Negative control 1: wrong venue (JMLR) must NOT be excused.
        let mut wrong_venue = alexnet.clone();
        wrong_venue.metadata.venue = Some("Journal of Machine Learning Research".into());
        let mut base_wv = oa_snap.clone();
        apply_openalex_alt_edition(&wrong_venue, &mut base_wv, &oa_snap, &editions);
        assert_eq!(
            compare_citation(&wrong_venue, &base_wv, "crossref", MatchBasis::Title).status,
            "minor"
        );

        // Negative control 2: future year on the same venue must NOT be excused.
        let mut future_year = alexnet.clone();
        future_year.metadata.year = Some(2020);
        let mut base_fy = oa_snap.clone();
        apply_openalex_alt_edition(&future_year, &mut base_fy, &oa_snap, &editions);
        assert_eq!(
            compare_citation(&future_year, &base_fy, "crossref", MatchBasis::Title).status,
            "minor"
        );
    }

    #[test]
    fn resolve_from_cloud_reconciles_editions_settles_clean_misses_and_falls_back_on_throttling() {
        use super::super::cloud::{CloudItemResponse, CloudMatchBasis, CloudResolvedCandidate};

        let mut alexnet = citation(
            "krizhevsky2012",
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2012),
            Some("NeurIPS"),
            None,
        );
        alexnet.metadata.authors = vec!["Alex Krizhevsky".into(), "Ilya Sutskever".into()];

        let mut cacm = api_paper(
            "ImageNet Classification with Deep Convolutional Neural Networks",
            Some(2017),
            Some("Communications of the ACM"),
            Some("10.1145/3065386"),
        );
        cacm.authors = vec!["Alex Krizhevsky".into(), "Ilya Sutskever".into()];

        let cloud_hit = CloudItemResponse {
            cached: true,
            match_basis: Some(CloudMatchBasis::Title),
            candidates: vec![CloudResolvedCandidate {
                paper: cacm,
                source: "openalex",
                editions: vec![OpenAlexEdition {
                    venue: "Advances in Neural Information Processing Systems".into(),
                    source_type: Some("conference".into()),
                    year_hint: Some(2012),
                    landing_url: None,
                    pdf_url: Some("https://proceedings.neurips.cc/paper.pdf".into()),
                }],
            }],
            checked: vec!["openalex"],
            throttled: vec![],
        };

        let outcome = resolve_from_cloud(&alexnet, &cloud_hit).expect("cloud should settle");
        match outcome {
            ResolveOutcome::Matched(paper, source, MatchBasis::Title) => {
                assert_eq!(source, "openalex");
                let verdict = compare_citation(&alexnet, &paper, source, MatchBasis::Title);
                assert_eq!(verdict.status, "verified");
            }
            _ => panic!("expected Matched outcome"),
        }

        // Clean cross-index miss settles immediately as NotFound.
        let fake = citation(
            "fake1",
            "Quantum Banana Attention for Underwater Giraffes",
            Some(2024),
            Some("ICML"),
            None,
        );
        let clean_miss = CloudItemResponse {
            cached: false,
            match_basis: None,
            candidates: vec![],
            checked: vec!["openalex", "crossref"],
            throttled: vec![],
        };
        assert!(matches!(
            resolve_from_cloud(&fake, &clean_miss),
            Some(ResolveOutcome::NotFound { .. })
        ));

        // Throttled cloud miss returns None so check_citations falls back locally.
        let throttled_miss = CloudItemResponse {
            cached: false,
            match_basis: None,
            candidates: vec![],
            checked: vec![],
            throttled: vec!["openalex"],
        };
        assert!(resolve_from_cloud(&fake, &throttled_miss).is_none());
    }

    #[test]
    fn arxiv_cloud_match_with_mistyped_title_still_reconciles_openalex_conference_venue() {
        use super::super::cloud::{CloudItemResponse, CloudMatchBasis, CloudResolvedCandidate};

        let mut gan_wrong_title = citation(
            "goodfellow2014_wrong_title",
            "Generative Adversarial Diffusion Networks for Image Synthesis",
            Some(2014),
            Some("NeurIPS"),
            None,
        );
        gan_wrong_title.metadata.arxiv_id = Some("1406.2661".into());
        gan_wrong_title.metadata.authors = vec!["Ian J. Goodfellow".into()];

        let mut arxiv_paper = api_paper("Generative Adversarial Networks", Some(2014), None, None);
        arxiv_paper.authors = vec!["Ian J. Goodfellow".into()];
        arxiv_paper.identifiers.arxiv_id = Some("1406.2661".into());

        let mut oa_paper = api_paper(
            "Generative Adversarial Networks",
            Some(2014),
            Some("neural information processing systems"),
            Some("10.48550/arxiv.1406.2661"),
        );
        oa_paper.authors = vec!["Ian J. Goodfellow".into()];
        oa_paper.identifiers.arxiv_id = Some("1406.2661".into());

        let mut cacm_reprint = api_paper(
            "Generative Adversarial Networks",
            Some(2020),
            Some("Communications of the ACM"),
            Some("10.1145/3422622"),
        );
        cacm_reprint.authors = vec!["Ian J. Goodfellow".into()];

        let cloud_resp = CloudItemResponse {
            cached: true,
            match_basis: Some(CloudMatchBasis::Arxiv),
            candidates: vec![
                CloudResolvedCandidate {
                    paper: arxiv_paper,
                    source: "arxiv",
                    editions: vec![],
                },
                CloudResolvedCandidate {
                    paper: oa_paper,
                    source: "openalex",
                    editions: vec![OpenAlexEdition {
                        venue: "neural information processing systems".into(),
                        source_type: Some("conference".into()),
                        year_hint: Some(2014),
                        landing_url: None,
                        pdf_url: None,
                    }],
                },
                CloudResolvedCandidate {
                    paper: cacm_reprint,
                    source: "crossref",
                    editions: vec![],
                },
            ],
            checked: vec!["arxiv", "openalex", "crossref"],
            throttled: vec![],
        };

        let outcome =
            resolve_from_cloud(&gan_wrong_title, &cloud_resp).expect("cloud arXiv should settle");
        match outcome {
            ResolveOutcome::Matched(paper, source, MatchBasis::Arxiv) => {
                let entry = compare_citation(&gan_wrong_title, &paper, source, MatchBasis::Arxiv);
                assert_eq!(entry.status, "minor");
                // Only `title` should be flagged — NOT a false CACM `venue` mismatch!
                let fields: Vec<&str> = entry.issues.iter().map(|i| i.field.as_str()).collect();
                assert_eq!(fields, vec!["title"]);
            }
            _ => panic!("expected Matched arXiv outcome"),
        }
    }
}
