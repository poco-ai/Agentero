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
/// reference" fixes and deep links.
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
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Plain write, matching the cite sidecar: rebuildable state, and a
    // tmp+rename would surface as an unverified-rename watcher toast.
    std::fs::write(path, serde_json::to_string_pretty(sidecar)?)?;
    Ok(())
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

/// Resolve one reference against Semantic Scholar → Crossref → OpenAlex.
/// Returns the matched record (plus which identifier matched) or `None`
/// when no source knows the reference; `Err` only when every source that
/// could answer failed (network / rate limit).
async fn resolve_reference(
    citation: &super::Citation,
) -> Result<Option<(ApiPaper, &'static str, MatchBasis)>, AppError> {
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
            Err(e) => last_error = Some(e),
        }
    }

    // Title match: Semantic Scholar's `search/match` handles unstructured
    // citation strings too, so unresolved (raw-only) entries still verify.
    let query = m
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            citation
                .raw
                .as_deref()
                .map(|raw| raw.trim().chars().take(300).collect::<String>())
                .filter(|s| !s.is_empty())
        });
    let Some(query) = query else {
        return Ok(None);
    };

    if let Ok(Some(paper)) = SemanticScholarApi.search_match(&query).await {
        answered = true;
        // Acceptance: with a local title, S2's best match must clear the
        // similarity gate — identifiers alone cannot excuse a wrong match.
        // Without a local title (raw-only reference) require identifiers so
        // an unrelated match cannot silently verify it.
        let solid = paper.identifiers.doi.is_some() || paper.identifiers.arxiv_id.is_some();
        let accept = match m.title.as_deref() {
            Some(local) => {
                title_similarity(
                    &title_similarity_key(local),
                    &title_similarity_key(&paper.title),
                ) >= 70
            }
            None => solid,
        };
        if accept {
            return Ok(Some((paper, "s2", MatchBasis::Title)));
        }
    }
    for (api, source) in [
        (&CrossrefApi as &dyn AcademicApi, "crossref"),
        (&OpenAlexApi as &dyn AcademicApi, "openalex"),
    ] {
        match api.fetch(&ApiQuery::Title(query.clone())).await {
            Ok(rows) => {
                answered = true;
                let local_title = m.title.as_deref().map(title_similarity_key);
                let best = rows
                    .into_iter()
                    .filter(|paper| {
                        local_title.as_deref().is_none_or(|local| {
                            title_similarity(local, &title_similarity_key(&paper.title)) >= 80
                        })
                    })
                    .max_by_key(|paper| {
                        local_title.as_deref().map(|local| {
                            title_similarity(local, &title_similarity_key(&paper.title))
                        })
                    });
                if let Some(paper) = best {
                    return Ok(Some((paper, source, MatchBasis::Title)));
                }
            }
            Err(e) => last_error = Some(e),
        }
    }
    if !answered {
        if let Some(error) = last_error {
            return Err(error.into());
        }
    }
    Ok(None)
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
    ("neurips", "advances in neural information processing systems"),
    ("nips", "advances in neural information processing systems"),
    ("icml", "international conference on machine learning"),
    ("iclr", "international conference on learning representations"),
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
    ("iccv", "international conference on computer vision"),
    ("european conference on computer vision", "eccv"),
    ("eccv", "european conference on computer vision"),
    ("aaai", "aaai conference on artificial intelligence"),
    ("ijcai", "international joint conference on artificial intelligence"),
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
    ("coling", "international conference computational linguistics"),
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
/// (alias table, direct key equality, or token containment).
fn same_venue(a: &str, b: &str) -> bool {
    let (ka, kb) = (venue_key(a), venue_key(b));
    if ka.is_empty() || kb.is_empty() {
        return true; // Nothing to compare on one side: never a mismatch.
    }
    if ka == kb || ka.contains(&kb) || kb.contains(&ka) {
        return true;
    }
    for (short, full) in VENUE_ALIASES {
        let (short_key, full_key) = (venue_key(short), venue_key(full));
        let a_matches = |key: &str| ka == key || ka.contains(key) || key.contains(&ka);
        let b_matches = |key: &str| kb == key || kb.contains(key) || key.contains(&kb);
        if (a_matches(&short_key) && b_matches(&full_key))
            || (a_matches(&full_key) && b_matches(&short_key))
        {
            return true;
        }
    }
    false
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
    // noise.
    if let (Some(local), Some(remote)) = (m.year, paper.year) {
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

/// Check every reference of one paper against the scholarly databases and
/// persist the sidecar. Requires the cite sidecar to exist (the panel only
/// offers the check once references are parsed). Cancellation aborts
/// without writing a sidecar.
pub async fn check_citations(
    vault: &Path,
    paper_path: &str,
    hooks: CheckHooks,
) -> Result<CitationCheckSidecar, AppError> {
    let sidecar_path = vault
        .join(paper_path)
        .join("source")
        .join(super::SIDECAR_FILE);
    let Some(cite) = super::read_sidecar(&sidecar_path) else {
        return Err(AppError::message(
            "references have not been parsed for this paper yet",
        ));
    };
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
            async move {
                if cancelled_hook.as_ref().is_some_and(|cancelled| cancelled()) {
                    cancelled_flag.store(true, Ordering::Relaxed);
                    return error_entry(&citation, "cancelled".into());
                }
                let entry = match resolve_reference(&citation).await {
                    Ok(Some((paper, source, basis))) => {
                        compare_citation(&citation, &paper, source, basis)
                    }
                    Ok(None) => not_found_entry(&citation),
                    Err(e) => error_entry(&citation, e.to_string()),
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

    if cancelled_seen.load(Ordering::Relaxed) {
        return Err(AppError::domain("cancelled", "citation check cancelled"));
    }
    let summary = summarize(&entries);
    let sidecar = CitationCheckSidecar {
        schema_version: CHECK_SCHEMA_VERSION,
        generated_at: crate::time::now_rfc3339_millis(),
        summary,
        entries,
    };
    let out_path = vault
        .join(paper_path)
        .join("source")
        .join(CHECK_SIDECAR_FILE);
    write_check_sidecar(&out_path, &sidecar)?;
    Ok(sidecar)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::analyze::refs::{Citation, CitationMeta};
    use crate::features::paper::scholar_api::{PaperIdentifiers, PaperUrls};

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
            ("NeurIPS", "Advances in Neural Information Processing Systems"),
            ("Proc. of ICML 2020", "International Conference on Machine Learning"),
            ("ACL", "Annual Meeting of the Association for Computational Linguistics"),
        ] {
            let c = citation("c1", "A Study of Things", Some(2020), Some(short), None);
            let p = api_paper("A Study of Things", Some(2020), Some(full), None);
            let entry = compare_citation(&c, &p, "s2", MatchBasis::Title);
            assert_eq!(
                entry.status,
                "verified",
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
            entry.status,
            "verified",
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
}
