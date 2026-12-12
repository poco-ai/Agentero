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
use crate::features::paper::scholar_api::{ApiPaper, ApiQuery};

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

    if let Some(doi) = doi {
        for (api, source) in [
            (&s2 as &dyn AcademicApi, "s2"),
            (&CrossrefApi as &dyn AcademicApi, "crossref"),
            (&OpenAlexApi as &dyn AcademicApi, "openalex"),
        ] {
            if let Ok(rows) = api.fetch(&ApiQuery::Doi(doi.to_string())).await {
                if let Some(first) = rows.into_iter().next() {
                    return Ok(Some((first, source, MatchBasis::Doi)));
                }
            }
        }
    } else if let Some(arxiv) = arxiv {
        // Semantic Scholar is the only source that fetches by arXiv id.
        if let Ok(rows) = s2.fetch(&ApiQuery::ArxivId(arxiv.to_string())).await {
            if let Some(first) = rows.into_iter().next() {
                return Ok(Some((first, "s2", MatchBasis::Arxiv)));
            }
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
        // Trust a DOI/arXiv-backed match outright; gate loose title matches
        // so a wrong "best match" cannot silently verify a reference.
        let solid = paper.identifiers.doi.is_some() || paper.identifiers.arxiv_id.is_some();
        let similar = m.title.as_deref().is_none_or(|local| {
            title_similarity(
                &title_similarity_key(local),
                &title_similarity_key(&paper.title),
            ) >= 70
        });
        if solid || similar {
            return Ok(Some((paper, "s2", MatchBasis::Title)));
        }
    }
    for (api, source) in [
        (&CrossrefApi as &dyn AcademicApi, "crossref"),
        (&OpenAlexApi as &dyn AcademicApi, "openalex"),
    ] {
        let Ok(rows) = api.fetch(&ApiQuery::Title(query.clone())).await else {
            continue;
        };
        let local_title = m.title.as_deref().map(title_similarity_key);
        let best = rows
            .into_iter()
            .filter(|paper| {
                local_title.as_deref().is_none_or(|local| {
                    title_similarity(local, &title_similarity_key(&paper.title)) >= 80
                })
            })
            .max_by_key(|paper| {
                local_title
                    .as_deref()
                    .map(|local| title_similarity(local, &title_similarity_key(&paper.title)))
            });
        if let Some(paper) = best {
            return Ok(Some((paper, source, MatchBasis::Title)));
        }
    }
    Ok(None)
}

fn first_author_family(authors: &[String]) -> Option<String> {
    authors.first().map(|a| {
        a.split(',')
            .next()
            .unwrap_or(a)
            .split_whitespace()
            .next()
            .unwrap_or(a)
            .trim()
            .to_lowercase()
    })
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

    // Year.
    if let (Some(local), Some(remote)) = (m.year, paper.year) {
        if local != remote {
            issues.push(CitationCheckIssue {
                field: "year".into(),
                message: format!("cited year {local}, record year {remote}"),
            });
        }
    }

    // Venue (abbreviation-tolerant similarity).
    if let (Some(local), Some(remote)) = (
        m.venue.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        paper
            .venue
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        let sim = title_similarity(&title_similarity_key(local), &title_similarity_key(remote));
        let contained = title_similarity_key(local).contains(&title_similarity_key(remote))
            || title_similarity_key(remote).contains(&title_similarity_key(local));
        if sim < 70 && !contained {
            issues.push(CitationCheckIssue {
                field: "venue".into(),
                message: format!("cited venue “{local}”, record venue “{remote}”"),
            });
        }
    }

    // First author family.
    if let (Some(local), Some(remote)) = (
        m.authors.first().map(|a| a.to_string()),
        paper.authors.first().map(|a| a.to_string()),
    ) {
        let (l, r) = (
            first_author_family(std::slice::from_ref(&local)),
            first_author_family(std::slice::from_ref(&remote)),
        );
        if let (Some(l), Some(r)) = (l, r) {
            if !l.is_empty() && !r.is_empty() && l != r {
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

    let _commit = target.begin(None)?;
    if cancelled_seen.load(Ordering::Relaxed) || cancelled_hook.as_ref().is_some_and(|f| f()) {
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
            Some(2018),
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
        // "NAACL" is contained in the record venue: no venue issue.
        assert!(!fields.contains(&"venue"));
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
