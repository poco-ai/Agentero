//! Citation-count lookup and catalog refresh across Crossref, Semantic Scholar,
//! and OpenAlex.
//!
//! Citation counts are stored on `papers.citation_count` (and mirrored to
//! `metadata.json`). Most import paths (Zotero, Translator Runtime, BibTeX,
//! browser connector) do not include citation counts, so this module fills and
//! refreshes them without touching `meta_source` or overwriting user-edited
//! bibliographic fields.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::features::paper::scholar_api::identifiers::strip_arxiv_version;
use crate::features::paper::scholar_api::search::{resolve_best_by_title, SourceScope};
use crate::features::paper::scholar_api::sources::crossref::CrossrefApi;
use crate::features::paper::scholar_api::sources::openalex::OpenAlexApi;
use crate::features::paper::scholar_api::sources::semantic_scholar::SemanticScholarApi;
use crate::features::paper::scholar_api::ApiError;

/// Summary of one citation-count refresh pass.
///
/// Invariant: `total == updated + unchanged + empty + failed`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationRefreshReport {
    /// Papers considered in scope (after `only_missing` filtering).
    pub total: usize,
    /// Papers whose stored `citation_count` was newly written or changed.
    pub updated: usize,
    /// Papers whose citation count resolved to the existing stored value.
    pub unchanged: usize,
    /// Papers with no citation count found (and no upstream lookup error).
    pub empty: usize,
    /// Papers with no citation count resolved because an upstream request failed.
    pub failed: usize,
    /// Vault-relative paths whose upstream lookup failed.
    pub failed_paths: Vec<String>,
}

/// Normalize a raw DOI (`https://doi.org/...`, `doi:...`, mixed case) into a
/// trimmed lowercase bare DOI (`10.xxxx/...`).
pub(crate) fn normalize_doi(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let bare = lower
        .strip_prefix("https://doi.org/")
        .or_else(|| lower.strip_prefix("http://doi.org/"))
        .or_else(|| lower.strip_prefix("https://dx.doi.org/"))
        .or_else(|| lower.strip_prefix("http://dx.doi.org/"))
        .or_else(|| lower.strip_prefix("doi:"))
        .unwrap_or(&lower)
        .trim();
    if !bare.starts_with("10.") || !bare.contains('/') {
        return None;
    }
    Some(bare.to_string())
}

/// Whether a normalized lowercase DOI is an arXiv-issued DataCite DOI
/// (`10.48550/arxiv.<id>`). Crossref does not index DataCite DOIs, while
/// Semantic Scholar and OpenAlex do.
pub(crate) fn is_arxiv_doi(doi: &str) -> bool {
    doi.to_ascii_lowercase().starts_with("10.48550/arxiv.")
}

/// Extract a bare versionless arXiv identifier from an arXiv DataCite DOI.
pub(crate) fn arxiv_id_from_doi(doi: &str) -> Option<String> {
    let lower = doi.trim().to_ascii_lowercase();
    let rest = lower.strip_prefix("10.48550/arxiv.")?;
    normalize_arxiv_id(rest)
}

/// Normalize a raw arXiv identifier (`arXiv:...`, URL, version suffix) into a
/// bare versionless ID.
pub(crate) fn normalize_arxiv_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let bare = lower
        .strip_prefix("https://arxiv.org/abs/")
        .or_else(|| lower.strip_prefix("http://arxiv.org/abs/"))
        .or_else(|| lower.strip_prefix("https://arxiv.org/pdf/"))
        .or_else(|| lower.strip_prefix("http://arxiv.org/pdf/"))
        .or_else(|| lower.strip_prefix("arxiv:"))
        .unwrap_or(&lower)
        .trim()
        .trim_end_matches(".pdf");
    let bare = strip_arxiv_version(bare);
    if bare.is_empty() {
        return None;
    }
    Some(bare)
}

/// Canonical DataCite DOI for an arXiv identifier (indexed by OpenAlex).
pub(crate) fn arxiv_datacite_doi(arxiv_id: &str) -> String {
    format!("10.48550/arxiv.{}", arxiv_id.trim().to_ascii_lowercase())
}

/// Decide the persisted citation count given the existing stored value, the
/// freshly fetched maximum across responding sources, and whether every
/// applicable source responded without error.
///
/// When a secondary source fails (e.g. Semantic Scholar 429 while Crossref
/// succeeds), a lower count never regresses a higher previously stored count.
pub(crate) fn resolve_next_citation_count(
    existing: Option<i64>,
    fetched: Option<i64>,
    all_sources_ok: bool,
) -> Option<i64> {
    let fetched = fetched.filter(|&c| c >= 0)?;
    match existing {
        None => Some(fetched),
        Some(prev) if fetched >= prev => Some(fetched),
        Some(_prev) if all_sources_ok => Some(fetched),
        Some(prev) => Some(prev),
    }
}

/// Fast single-paper citation-count lookup used to enrich identifier resolution
/// when Translator Runtime succeeds without a citation count.
pub async fn fetch_citation_count_for_ids(
    doi: Option<&str>,
    arxiv_id: Option<&str>,
) -> Option<i64> {
    let norm_doi = doi.and_then(normalize_doi);
    let non_arxiv_doi = norm_doi.as_deref().filter(|d| !is_arxiv_doi(d));
    let norm_arxiv = arxiv_id
        .and_then(normalize_arxiv_id)
        .or_else(|| norm_doi.as_deref().and_then(arxiv_id_from_doi));

    if non_arxiv_doi.is_none() && norm_arxiv.is_none() {
        return None;
    }

    let mut s2_ids = Vec::new();
    if let Some(d) = non_arxiv_doi {
        s2_ids.push(format!("DOI:{d}"));
    }
    if let Some(ref a) = norm_arxiv {
        s2_ids.push(format!("ARXIV:{a}"));
    }

    let crossref_fut = async {
        let d = non_arxiv_doi?;
        let list = [d.to_string()];
        match CrossrefApi.batch_citation_counts(&list).await {
            Ok(map) => map.get(d).copied(),
            Err(err) => {
                log::debug!(
                    target: "agentero::paper",
                    "crossref citation lookup failed for {d}: {err}"
                );
                None
            }
        }
    };

    let s2_fut = async {
        if s2_ids.is_empty() {
            return None;
        }
        match SemanticScholarApi.batch_citation_counts(&s2_ids).await {
            Ok(counts) => counts.into_iter().flatten().max(),
            Err(err) => {
                log::debug!(
                    target: "agentero::paper",
                    "s2 citation lookup failed for {:?}: {err}",
                    s2_ids
                );
                None
            }
        }
    };

    let (cr_count, s2_count) = tokio::join!(crossref_fut, s2_fut);
    if let Some(best) = [cr_count, s2_count].into_iter().flatten().max() {
        return Some(best);
    }

    // Fallback to OpenAlex singleton lookup (free tier) when Crossref and S2
    // both missed or throttled.
    let oa_doi = non_arxiv_doi
        .map(str::to_string)
        .or_else(|| norm_arxiv.as_deref().map(arxiv_datacite_doi));
    if let Some(doi) = oa_doi {
        match OpenAlexApi.fetch_citation_count_by_doi(&doi).await {
            Ok(count) => return count,
            Err(err) => {
                log::debug!(
                    target: "agentero::paper",
                    "openalex citation lookup failed for {doi}: {err}"
                );
            }
        }
    }
    None
}

use super::normalize_paper_path;

struct TargetPaper {
    record: PaperRecord,
    non_arxiv_doi: Option<String>,
    arxiv_id: Option<String>,
    openalex_doi: Option<String>,
    s2_ids: Vec<String>,
}

/// Refresh citation counts for `paper_paths` (or all vault papers when empty).
///
/// - `only_missing`: skip papers that already have a stored `citation_count`.
/// - `allow_title_fallback`: for papers with neither DOI nor arXiv ID, fall
///   back to concurrent title search (disabled for silent post-import backfill).
pub async fn refresh_citations(
    vault_root: &Path,
    paper_paths: &[String],
    only_missing: bool,
    allow_title_fallback: bool,
) -> Result<CitationRefreshReport, AppError> {
    let records: Vec<PaperRecord> = if paper_paths.is_empty() {
        papers::list_all(vault_root)?
    } else {
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(paper_paths.len());
        for raw in paper_paths {
            let Some(path) = normalize_paper_path(raw) else {
                continue;
            };
            if !seen.insert(path.clone()) {
                continue;
            }
            if let Some(record) = papers::get_by_path(vault_root, &path)? {
                out.push(record);
            }
        }
        out
    };

    let targets: Vec<TargetPaper> = records
        .into_iter()
        .filter(|r| !only_missing || r.citation_count.is_none())
        .map(|record| {
            let norm_doi = record.doi.as_deref().and_then(normalize_doi);
            let non_arxiv_doi = norm_doi.clone().filter(|d| !is_arxiv_doi(d));
            let arxiv_id = record
                .arxiv_id
                .as_deref()
                .and_then(normalize_arxiv_id)
                .or_else(|| norm_doi.as_deref().and_then(arxiv_id_from_doi));
            let openalex_doi = non_arxiv_doi
                .clone()
                .or_else(|| arxiv_id.as_deref().map(arxiv_datacite_doi));
            let mut s2_ids = Vec::new();
            if let Some(ref d) = non_arxiv_doi {
                s2_ids.push(format!("DOI:{d}"));
            }
            if let Some(ref a) = arxiv_id {
                s2_ids.push(format!("ARXIV:{a}"));
            }
            TargetPaper {
                record,
                non_arxiv_doi,
                arxiv_id,
                openalex_doi,
                s2_ids,
            }
        })
        .collect();

    let mut report = CitationRefreshReport {
        total: targets.len(),
        ..CitationRefreshReport::default()
    };
    if targets.is_empty() {
        return Ok(report);
    }

    // Collect unique DOI / S2 query keys across the batch.
    let unique_cr_dois: Vec<String> = {
        let mut seen = HashSet::new();
        targets
            .iter()
            .filter_map(|t| t.non_arxiv_doi.as_ref())
            .filter(|d| seen.insert((*d).clone()))
            .cloned()
            .collect()
    };
    let unique_s2_ids: Vec<String> = {
        let mut seen = HashSet::new();
        targets
            .iter()
            .flat_map(|t| t.s2_ids.iter())
            .filter(|id| seen.insert((*id).clone()))
            .cloned()
            .collect()
    };

    // Stage 1: Crossref batch + Semantic Scholar batch concurrently.
    let cr_fut = async {
        let mut counts: HashMap<String, i64> = HashMap::new();
        let mut failed_dois: HashSet<String> = HashSet::new();
        for chunk in unique_cr_dois.chunks(CrossrefApi::CITATION_BATCH_MAX) {
            match CrossrefApi.batch_citation_counts(chunk).await {
                Ok(map) => counts.extend(map),
                Err(err) => {
                    log::warn!(
                        target: "agentero::paper",
                        "crossref citation batch ({} DOIs) failed: {err}",
                        chunk.len()
                    );
                    failed_dois.extend(chunk.iter().cloned());
                }
            }
        }
        (counts, failed_dois)
    };

    let s2_fut = async {
        let mut counts: HashMap<String, i64> = HashMap::new();
        let mut failed_ids: HashSet<String> = HashSet::new();
        let mut rate_limited = false;
        for chunk in unique_s2_ids.chunks(SemanticScholarApi::CITATION_BATCH_MAX) {
            if rate_limited {
                failed_ids.extend(chunk.iter().cloned());
                continue;
            }
            match SemanticScholarApi.batch_citation_counts(chunk).await {
                Ok(rows) => {
                    for (id, count) in chunk.iter().zip(rows) {
                        if let Some(c) = count {
                            counts.insert(id.clone(), c);
                        }
                    }
                }
                Err(err) => {
                    log::warn!(
                        target: "agentero::paper",
                        "s2 citation batch ({} IDs) failed: {err}",
                        chunk.len()
                    );
                    if matches!(err, ApiError::RateLimited) {
                        rate_limited = true;
                    }
                    failed_ids.extend(chunk.iter().cloned());
                }
            }
        }
        (counts, failed_ids)
    };

    let ((cr_counts, cr_failed), (s2_counts, s2_failed)) = tokio::join!(cr_fut, s2_fut);

    let mut fetched: Vec<Option<i64>> = vec![None; targets.len()];
    let mut had_error: Vec<bool> = vec![false; targets.len()];

    for (idx, target) in targets.iter().enumerate() {
        let mut best: Option<i64> = None;
        if let Some(ref doi) = target.non_arxiv_doi {
            if let Some(&c) = cr_counts.get(doi) {
                best = Some(best.map_or(c, |prev| prev.max(c)));
            }
            if cr_failed.contains(doi) {
                had_error[idx] = true;
            }
        }
        for s2_id in &target.s2_ids {
            if let Some(&c) = s2_counts.get(s2_id) {
                best = Some(best.map_or(c, |prev| prev.max(c)));
            }
            if s2_failed.contains(s2_id) {
                had_error[idx] = true;
            }
        }
        fetched[idx] = best;
    }

    // Stage 2: OpenAlex fallback for DOI / arXiv papers that still have no count.
    let missing_oa_dois: Vec<String> = {
        let mut seen = HashSet::new();
        targets
            .iter()
            .enumerate()
            .filter(|(idx, _)| fetched[*idx].is_none())
            .filter_map(|(_, t)| t.openalex_doi.as_ref())
            .filter(|d| seen.insert((*d).clone()))
            .cloned()
            .collect()
    };

    if !missing_oa_dois.is_empty() {
        let mut oa_counts: HashMap<String, i64> = HashMap::new();
        let mut oa_failed: HashSet<String> = HashSet::new();

        if missing_oa_dois.len() == 1 {
            let doi = &missing_oa_dois[0];
            match OpenAlexApi.fetch_citation_count_by_doi(doi).await {
                Ok(Some(c)) => {
                    oa_counts.insert(doi.clone(), c);
                }
                Ok(None) => {}
                Err(ApiError::NotFound) => {}
                Err(err) => {
                    log::warn!(
                        target: "agentero::paper",
                        "openalex citation lookup failed for {doi}: {err}"
                    );
                    oa_failed.insert(doi.clone());
                }
            }
        } else {
            let mut batch_throttled = false;
            for chunk in missing_oa_dois.chunks(OpenAlexApi::CITATION_BATCH_MAX) {
                if batch_throttled {
                    oa_failed.extend(chunk.iter().cloned());
                    continue;
                }
                match OpenAlexApi.batch_citation_counts(chunk).await {
                    Ok(map) => oa_counts.extend(map),
                    Err(err) => {
                        log::warn!(
                            target: "agentero::paper",
                            "openalex citation batch ({} DOIs) failed: {err}",
                            chunk.len()
                        );
                        if matches!(err, ApiError::RateLimited) {
                            batch_throttled = true;
                        }
                        oa_failed.extend(chunk.iter().cloned());
                    }
                }
            }
            // OpenAlex singleton DOI lookups sit on a separate free tier; fall
            // back to them for small failed batches so arXiv/missing DOIs still
            // resolve without an API key.
            const SINGLETON_FALLBACK_MAX: usize = 10;
            if !oa_failed.is_empty() && oa_failed.len() <= SINGLETON_FALLBACK_MAX {
                let retry_dois: Vec<String> = oa_failed.iter().cloned().collect();
                let results: Vec<(String, Result<Option<i64>, ApiError>)> =
                    stream::iter(retry_dois)
                        .map(|doi| async move {
                            let res = OpenAlexApi.fetch_citation_count_by_doi(&doi).await;
                            (doi, res)
                        })
                        .buffer_unordered(3)
                        .collect()
                        .await;
                for (doi, res) in results {
                    match res {
                        Ok(Some(c)) => {
                            oa_counts.insert(doi.clone(), c);
                            oa_failed.remove(&doi);
                        }
                        Ok(None) | Err(ApiError::NotFound) => {
                            oa_failed.remove(&doi);
                        }
                        Err(_) => {}
                    }
                }
            }
        }

        for (idx, target) in targets.iter().enumerate() {
            if fetched[idx].is_some() {
                continue;
            }
            if let Some(ref doi) = target.openalex_doi {
                if let Some(&c) = oa_counts.get(doi) {
                    fetched[idx] = Some(c);
                } else if oa_failed.contains(doi) {
                    had_error[idx] = true;
                }
            }
        }
    }

    // Stage 3: Title-search fallback for papers with neither DOI nor arXiv ID
    // (explicit manual refresh only).
    if allow_title_fallback {
        let title_targets: Vec<(usize, String)> = targets
            .iter()
            .enumerate()
            .filter(|(idx, t)| {
                fetched[*idx].is_none()
                    && t.non_arxiv_doi.is_none()
                    && t.arxiv_id.is_none()
                    && !t.record.title.trim().is_empty()
            })
            .map(|(idx, t)| (idx, t.record.title.trim().to_string()))
            .collect();

        if !title_targets.is_empty() {
            let title_results: Vec<(usize, Result<Option<i64>, ApiError>)> =
                stream::iter(title_targets)
                    .map(|(idx, title)| async move {
                        let res = resolve_best_by_title(&title, SourceScope::All)
                            .await
                            .map(|p| p.citation_count);
                        (idx, res)
                    })
                    .buffer_unordered(3)
                    .collect()
                    .await;

            for (idx, res) in title_results {
                match res {
                    Ok(count) => fetched[idx] = count,
                    Err(ApiError::NotFound) => {}
                    Err(err) => {
                        log::debug!(
                            target: "agentero::paper",
                            "title citation fallback failed for {}: {err}",
                            targets[idx].record.path
                        );
                        had_error[idx] = true;
                    }
                }
            }
        }
    }

    // Persist resolved counts without touching other metadata or `meta_source`.
    for (idx, target) in targets.iter().enumerate() {
        let all_ok = !had_error[idx];
        match resolve_next_citation_count(target.record.citation_count, fetched[idx], all_ok) {
            Some(next_count) => {
                if papers::set_citation_count(vault_root, &target.record.path, next_count)? {
                    report.updated += 1;
                } else {
                    report.unchanged += 1;
                }
            }
            None => {
                if had_error[idx] {
                    report.failed += 1;
                    report.failed_paths.push(target.record.path.clone());
                } else {
                    report.empty += 1;
                }
            }
        }
    }

    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_doi_variants() {
        assert_eq!(
            normalize_doi("https://doi.org/10.1103/PhysRevB.100.014401").as_deref(),
            Some("10.1103/physrevb.100.014401")
        );
        assert_eq!(
            normalize_doi("DOI: 10.1038/s41467-024-00001-x").as_deref(),
            Some("10.1038/s41467-024-00001-x")
        );
        assert_eq!(normalize_doi("not-a-doi"), None);
        assert_eq!(normalize_doi("   "), None);
    }

    #[test]
    fn normalizes_arxiv_and_extracts_from_datacite_doi() {
        assert_eq!(
            normalize_arxiv_id("arXiv:2301.12345v3").as_deref(),
            Some("2301.12345")
        );
        assert_eq!(
            normalize_arxiv_id("https://arxiv.org/abs/1706.03762v7").as_deref(),
            Some("1706.03762")
        );
        assert!(is_arxiv_doi("10.48550/arXiv.1706.03762"));
        assert!(!is_arxiv_doi("10.1038/nature12373"));
        assert_eq!(
            arxiv_id_from_doi("10.48550/arXiv.1706.03762v5").as_deref(),
            Some("1706.03762")
        );
        assert_eq!(
            arxiv_datacite_doi("1706.03762"),
            "10.48550/arxiv.1706.03762"
        );
    }

    #[test]
    fn resolve_next_prevents_regression_on_partial_source_error() {
        // Fill empty (including 0 citations).
        assert_eq!(resolve_next_citation_count(None, Some(0), false), Some(0));
        assert_eq!(resolve_next_citation_count(None, Some(42), false), Some(42));
        // Higher count always wins.
        assert_eq!(
            resolve_next_citation_count(Some(42), Some(51), false),
            Some(51)
        );
        // Partial failure (e.g. S2 429) keeps previously higher value.
        assert_eq!(
            resolve_next_citation_count(Some(51), Some(42), false),
            Some(51)
        );
        // Full source agreement allows legitimate upstream correction.
        assert_eq!(
            resolve_next_citation_count(Some(51), Some(49), true),
            Some(49)
        );
        // Missing or negative fetched count produces None.
        assert_eq!(resolve_next_citation_count(Some(10), None, true), None);
        assert_eq!(resolve_next_citation_count(None, Some(-1), true), None);
    }

    #[tokio::test]
    #[ignore = "live network smoke test"]
    async fn live_refresh_citations_populates_real_papers() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        std::fs::create_dir_all(vault.join("papers/nature-demo")).unwrap();
        std::fs::create_dir_all(vault.join("papers/prb-demo")).unwrap();
        std::fs::create_dir_all(vault.join("papers/arxiv-demo")).unwrap();

        let mut p1 = PaperRecord::local_pdf("nature-demo".into(), "AlphaFold".into())
            .at_path("papers/nature-demo");
        p1.doi = Some("10.1038/s41586-021-03819-2".into());
        p1.meta_source = Some("translator".into());

        let mut p2 = PaperRecord::local_pdf("prb-demo".into(), "PRB paper".into())
            .at_path("papers/prb-demo");
        p2.doi = Some("10.1103/PhysRevB.47.558".into());
        p2.meta_source = Some("translator".into());

        let mut p3 =
            PaperRecord::local_pdf("arxiv-demo".into(), "Attention Is All You Need".into())
                .at_path("papers/arxiv-demo");
        p3.arxiv_id = Some("1706.03762".into());
        p3.meta_source = Some("translator".into());

        papers::upsert_paper(vault, &p1).unwrap();
        papers::upsert_paper(vault, &p2).unwrap();
        papers::upsert_paper(vault, &p3).unwrap();

        let report = refresh_citations(vault, &[], true, false).await.unwrap();
        println!("Live citation refresh report: {report:?}");
        assert_eq!(report.total, 3);
        assert_eq!(report.failed, 0);
        assert_eq!(report.updated, 3);

        for path in ["papers/nature-demo", "papers/prb-demo", "papers/arxiv-demo"] {
            let row = papers::get_by_path(vault, path).unwrap().unwrap();
            println!(
                "{path}: citation_count={:?}, meta_source={:?}",
                row.citation_count, row.meta_source
            );
            assert!(
                row.citation_count.is_some_and(|c| c > 0),
                "{path} missing count"
            );
            assert_eq!(row.meta_source.as_deref(), Some("translator"));
        }

        // Second `only_missing = true` pass should be a no-op.
        let second = refresh_citations(vault, &[], true, false).await.unwrap();
        assert_eq!(second.total, 0);
    }
}
