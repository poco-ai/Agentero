//! Title/keyword search orchestration across `scholar_api` sources.
//!
//! Replaces the previous hard-coded source-racing logic with a configurable
//! `SourceScope`: callers pick which sources to query, the module fires them
//! concurrently, then deduplicates, merges, and ranks the results using
//! lexical/topic relevance, RRF multi-source consensus, source priority,
//! citation impact, and open-access availability.

use std::collections::HashMap;
use std::time::Duration;

use crate::features::paper::import::api_mapper::merge_api_paper_candidates;
use crate::features::scholar_api::client::{self, SourceBucket};
use crate::features::scholar_api::identifiers::{
    normalized_arxiv_id, normalized_doi, normalized_isbn, normalized_pmid, strong_identifiers_agree,
};
use crate::features::scholar_api::scoring::{
    discovery_text_relevance, is_same_paper, same_normalized_title, title_similarity,
    title_similarity_key,
};
use crate::features::scholar_api::sources::{
    alphaxiv::AlphaxivApi, arxiv::ArxivApi, crossref::CrossrefApi, openalex::OpenAlexApi,
    pubmed::PubMedApi, semantic_scholar::SemanticScholarApi,
};
use crate::features::scholar_api::traits::AcademicApi;
use crate::features::scholar_api::{ApiError, ApiPaper, ApiQuery, SearchQuery, SearchSort};

/// Budget for S2's `/paper/search/match` fast path.
const MATCH_BUDGET: Duration = Duration::from_secs(3);

/// Budget for a single source's title/discovery search.
const FETCH_BUDGET: Duration = Duration::from_secs(12);

/// Default title-similarity threshold for strict title-matching mode.
const MATCH_THRESHOLD: i32 = 70;

/// Minimum lexical relevance for a single-source discovery hit to be kept.
const DISCOVERY_MIN_RELEVANCE: f64 = 0.15;

/// RRF constant: `1 / (k + rank)`.
const RRF_K: f64 = 60.0;

/// Weight of title similarity in strict title-match fusion.
const SCORE_TITLE_WEIGHT: f64 = 0.50;
/// Weight of RRF (multi-source consensus) in strict title-match fusion.
const SCORE_RRF_WEIGHT: f64 = 0.30;
/// Weight of source priority in strict title-match fusion.
const SCORE_PRIORITY_WEIGHT: f64 = 0.10;
/// Weight of citation count in strict title-match fusion.
const SCORE_CITATION_WEIGHT: f64 = 0.10;

/// All sources capable of title/discovery search, ordered by descending priority.
const ALL_TITLE_SOURCES: &[&'static dyn AcademicApi] = &[
    &SemanticScholarApi,
    &CrossrefApi,
    &OpenAlexApi,
    &ArxivApi,
    &PubMedApi,
    &AlphaxivApi,
];

/// Preset scopes for title/keyword search.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum SourceScope {
    /// All sources capable of title/keyword search.
    #[default]
    All,
    /// OpenAlex directly (full server-side filtering, sorting, and OA coverage).
    OpenAlex,
    /// General scholarly sources: S2, Crossref, OpenAlex.
    Scholarly,
    /// Open-access-friendly sources: OpenAlex, arXiv, S2, alphaXiv.
    OpenAccess,
    /// Preprints only: arXiv.
    Preprint,
    /// Biomedical sources: PubMed, OpenAlex, S2, Crossref.
    Biomedical,
    /// Explicit source list by machine-readable name, e.g. `["s2", "openalex"]`.
    /// Names are filtered against available sources and then sorted by priority.
    Custom(Vec<String>),
}

impl SourceScope {
    /// Expand the scope to a concrete, priority-ordered list of sources.
    fn sources(&self) -> Vec<&'static dyn AcademicApi> {
        match self {
            SourceScope::All => ALL_TITLE_SOURCES.to_vec(),
            SourceScope::OpenAlex => vec![&OpenAlexApi],
            SourceScope::Scholarly => vec![&SemanticScholarApi, &CrossrefApi, &OpenAlexApi],
            SourceScope::OpenAccess => {
                vec![&OpenAlexApi, &ArxivApi, &SemanticScholarApi, &AlphaxivApi]
            }
            SourceScope::Preprint => vec![&ArxivApi],
            SourceScope::Biomedical => {
                vec![&PubMedApi, &OpenAlexApi, &SemanticScholarApi, &CrossrefApi]
            }
            SourceScope::Custom(names) => ALL_TITLE_SOURCES
                .iter()
                .filter(|s| names.contains(&s.name().to_string()))
                .copied()
                .collect(),
        }
    }
}

/// Fused candidate returned by discovery search, carrying cross-source
/// provenance (`sources`) and final ranking `score`.
#[derive(Debug, Clone)]
pub struct FusedSearchHit {
    pub paper: ApiPaper,
    pub sources: Vec<&'static str>,
    pub score: f64,
}

fn source_bucket(name: &str) -> Option<SourceBucket> {
    match name {
        "s2" => Some(SourceBucket::SemanticScholar),
        "crossref" => Some(SourceBucket::Crossref),
        "openalex" => Some(SourceBucket::OpenAlexSearch),
        "arxiv" => Some(SourceBucket::Arxiv),
        _ => None,
    }
}

/// Why one source's title search failed (kept `ApiError`-free so failure
/// policies are comparable in tests).
#[derive(Debug, Clone, PartialEq, Eq)]
enum FailureKind {
    RateLimited,
    Timeout,
    Other(String),
}

/// One source's failure, retained for end-of-search summarization.
#[derive(Debug, Clone)]
struct SearchFailure {
    source: &'static str,
    kind: FailureKind,
}

fn failure_kind(e: &ApiError) -> FailureKind {
    match e {
        ApiError::RateLimited => FailureKind::RateLimited,
        other => FailureKind::Other(other.to_string()),
    }
}

/// Decide whether a zero-hit title search should surface an error instead of
/// an empty result. Pure so the policy is unit-testable without network.
///
/// - `None` when any source answered (even with zero hits), when there are
///   hits, or when nothing was attempted — keep the historical `Ok(vec![])`.
///   A single authoritative "no such paper" beats guessing rate limiting.
/// - `Some(RateLimited)` when every attempted source failed and at least one
///   was rate limited (otherwise the caller would misreport "no search
///   results" while the sources were merely throttled — #524).
/// - `Some(Network(summary))` when every source failed without a rate limit.
fn search_failure_error(
    failures: &[SearchFailure],
    attempted: usize,
    hit_count: usize,
) -> Option<ApiError> {
    if attempted == 0 || hit_count > 0 || failures.len() < attempted {
        return None;
    }
    if failures.iter().any(|f| f.kind == FailureKind::RateLimited) {
        return Some(ApiError::RateLimited);
    }
    let names = failures
        .iter()
        .map(|f| f.source)
        .collect::<Vec<_>>()
        .join(", ");
    Some(ApiError::Network(format!(
        "all {attempted} title-search sources failed ({names})"
    )))
}

/// One scoped source's search outcome.
enum SourceOutcome {
    Hits(Vec<RankedHit>),
    Failed(SearchFailure),
}

/// A single search hit together with its rank inside the source that produced it.
struct RankedHit {
    paper: ApiPaper,
    source_name: &'static str,
    source_rank: usize,
}

/// A group of duplicate hits from one or more sources.
struct DuplicateGroup {
    papers: Vec<ApiPaper>,
    source_ranks: Vec<(&'static str, usize)>,
}

/// Search papers by title across the sources selected by `scope` (strict title
/// lookup path used by metadata resolution and PDF recognition).
///
/// Honors `limit`, skips sources currently inside a rate-limit cooldown, and
/// runs S2's `/paper/search/match` fast path concurrently when S2 is in scope.
pub async fn search_papers_by_title(
    query: &str,
    scope: SourceScope,
    limit: usize,
) -> Result<Vec<ApiPaper>, ApiError> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }

    let sources = scope.sources();
    if sources.is_empty() {
        return Ok(Vec::new());
    }

    let request = SearchQuery::new(query, limit.clamp(1, 50));
    let ranked_hits = fetch_ranked_hits(&request, &sources, false).await?;
    Ok(ranked_hits.into_iter().map(|h| h.paper).collect())
}

/// Multi-source literature discovery search honoring keyword/topic queries,
/// year bounds, citation floor, open-access filter, venue/author filters,
/// sort order, and `limit`.
pub async fn search_papers_discovery(
    request: &SearchQuery,
    scope: SourceScope,
) -> Result<Vec<FusedSearchHit>, ApiError> {
    let query = request.query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let sources = scope.sources();
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    let mut normalized = request.clone();
    normalized.query = query.to_string();
    normalized.limit = normalized.limit.clamp(1, 50);

    let ranked_hits = fetch_ranked_hits(&normalized, &sources, true).await?;
    Ok(fuse_and_rank_discovery_ranked(ranked_hits, &normalized))
}

async fn fetch_ranked_hits(
    request: &SearchQuery,
    sources: &[&'static dyn AcademicApi],
    discovery: bool,
) -> Result<Vec<RankedHit>, ApiError> {
    let mut ranked_hits: Vec<RankedHit> = Vec::new();

    // S2 match fast path: when scope includes S2 (and S2 is not cooled down),
    // try `/paper/search/match` concurrently so pasted exact paper titles get
    // an immediate hit.
    let s2_in_scope = sources.iter().any(|s| s.name() == "s2")
        && !client::bucket_cooled_down(SourceBucket::SemanticScholar);
    let match_future = async {
        if !s2_in_scope {
            return Vec::new();
        }
        match tokio::time::timeout(
            MATCH_BUDGET,
            SemanticScholarApi.search_match(&request.query),
        )
        .await
        {
            Ok(Ok(Some(paper))) => vec![RankedHit {
                paper,
                source_name: "s2",
                source_rank: 0,
            }],
            Ok(Ok(None)) => Vec::new(),
            Ok(Err(e)) => {
                log::warn!("title search: S2 match failed ({e}); continuing with search");
                Vec::new()
            }
            Err(_) => {
                log::warn!(
                    "title search: S2 match exceeded {}s budget",
                    MATCH_BUDGET.as_secs()
                );
                Vec::new()
            }
        }
    };

    // Concurrent search across all scoped sources, skipping cooled-down buckets.
    let fetch_futures = sources.iter().map(|source| {
        let req = request.clone();
        let source: &'static dyn AcademicApi = *source;
        async move {
            let name = source.name();
            if let Some(bucket) = source_bucket(name) {
                if client::bucket_cooled_down(bucket) {
                    log::debug!(
                        target: "agentero::search",
                        "skipping {name} (rate-limit cooldown active for {}s)",
                        client::bucket_cooldown_remaining_secs(bucket)
                    );
                    return SourceOutcome::Failed(SearchFailure {
                        source: name,
                        kind: FailureKind::RateLimited,
                    });
                }
            }
            let fut = async {
                if discovery {
                    source.search(&req).await
                } else {
                    let api_query = ApiQuery::Title(req.query.clone());
                    source.fetch(&api_query).await
                }
            };
            match tokio::time::timeout(FETCH_BUDGET, fut).await {
                Ok(Ok(hits)) => SourceOutcome::Hits(
                    hits.into_iter()
                        .enumerate()
                        .map(|(rank, paper)| RankedHit {
                            paper,
                            source_name: name,
                            source_rank: rank,
                        })
                        .collect::<Vec<_>>(),
                ),
                Ok(Err(e)) => {
                    log::warn!("search: {name} failed ({e})");
                    SourceOutcome::Failed(SearchFailure {
                        source: name,
                        kind: failure_kind(&e),
                    })
                }
                Err(_) => {
                    log::warn!("search: {name} exceeded {}s budget", FETCH_BUDGET.as_secs());
                    SourceOutcome::Failed(SearchFailure {
                        source: name,
                        kind: FailureKind::Timeout,
                    })
                }
            }
        }
    });

    let (match_hits, fetch_results) =
        tokio::join!(match_future, futures_util::future::join_all(fetch_futures));

    let attempted = sources.len();
    let mut failures: Vec<SearchFailure> = Vec::new();
    ranked_hits.extend(match_hits);
    for outcome in fetch_results {
        match outcome {
            SourceOutcome::Hits(mut hits) => ranked_hits.append(&mut hits),
            SourceOutcome::Failed(failure) => failures.push(failure),
        }
    }
    if let Some(e) = search_failure_error(&failures, attempted, ranked_hits.len()) {
        return Err(e);
    }

    // Sort by source priority descending (keeping intra-source rank order) so
    // deduplication keeps the highest-priority source as the merge base.
    ranked_hits.sort_by(|a, b| {
        source_priority(b.source_name)
            .cmp(&source_priority(a.source_name))
            .then_with(|| a.source_rank.cmp(&b.source_rank))
    });

    Ok(ranked_hits)
}

/// Resolve the best single candidate for a title query.
///
/// Searches across `scope`, fuses the results, and returns the top-scoring
/// candidate if it clears the default match threshold.
pub async fn resolve_best_by_title(query: &str, scope: SourceScope) -> Result<ApiPaper, ApiError> {
    let hits = search_papers_by_title(query, scope, 5).await?;
    let ranked = fuse_and_rank_candidates(hits, query, 1);
    ranked.into_iter().next().ok_or(ApiError::NotFound)
}

/// Fuse, deduplicate, merge, and rank raw search hits using strict title
/// matching (`title_similarity >= 70`). Used for exact title resolution (PDF
/// metadata recognition, citation refresh title fallback).
pub fn fuse_and_rank_candidates(hits: Vec<ApiPaper>, query: &str, limit: usize) -> Vec<ApiPaper> {
    if hits.is_empty() || query.trim().is_empty() {
        return Vec::new();
    }

    let ranked_hits = attach_source_ranks(hits);
    let groups = group_duplicates(ranked_hits);
    let merged: Vec<MergedCandidate> = groups
        .into_iter()
        .map(|g| {
            let paper = merge_api_paper_candidates(&g.papers);
            let rrf = compute_rrf(&g.source_ranks);
            let sources = unique_sources(&g.source_ranks);
            MergedCandidate {
                paper,
                rrf,
                sources,
            }
        })
        .collect();

    let norm_query = title_similarity_key(query);
    let mut scored: Vec<ScoredCandidate> = merged
        .into_iter()
        .map(|m| {
            let title_sim =
                title_similarity(&norm_query, &title_similarity_key(&m.paper.title)) as f64 / 100.0;
            let priority_boost = source_priority(m.paper.source) as f64 / 100.0;
            let citation_boost = m
                .paper
                .citation_count
                .map(|c| ((c as f64 + 1.0).log10()) / 10.0)
                .unwrap_or(0.0);
            let score = title_sim * SCORE_TITLE_WEIGHT
                + m.rrf * SCORE_RRF_WEIGHT
                + priority_boost * SCORE_PRIORITY_WEIGHT
                + citation_boost * SCORE_CITATION_WEIGHT;
            ScoredCandidate {
                paper: m.paper,
                score,
                title_sim: (title_sim * 100.0) as i32,
            }
        })
        .filter(|s| s.title_sim >= MATCH_THRESHOLD)
        .collect();

    let target = title_similarity_key(query);
    scored.sort_by(|a, b| {
        let exact_a = title_similarity_key(&a.paper.title) == target;
        let exact_b = title_similarity_key(&b.paper.title) == target;
        exact_a
            .cmp(&exact_b)
            .reverse()
            .then_with(|| a.score.total_cmp(&b.score).reverse())
            .then_with(|| {
                source_priority(a.paper.source)
                    .cmp(&source_priority(b.paper.source))
                    .reverse()
            })
            .then_with(|| {
                a.paper
                    .citation_count
                    .cmp(&b.paper.citation_count)
                    .reverse()
            })
    });

    scored.truncate(limit.max(1));
    scored.into_iter().map(|s| s.paper).collect()
}

/// Fuse, deduplicate, filter, and rank hits for keyword/topic discovery.
///
/// Unlike [`fuse_and_rank_candidates`], this does not drop topic hits with long
/// titles via Levenshtein `< 70`; it blends token coverage across title and
/// abstract, exact phrase bonus, multi-source RRF consensus, citation impact,
/// and open-access availability, and enforces structured [`SearchQuery`] filters
/// and sort order.
pub fn fuse_and_rank_discovery(hits: Vec<ApiPaper>, request: &SearchQuery) -> Vec<FusedSearchHit> {
    if hits.is_empty() || request.query.trim().is_empty() {
        return Vec::new();
    }
    let ranked_hits = attach_source_ranks(hits);
    fuse_and_rank_discovery_ranked(ranked_hits, request)
}

fn fuse_and_rank_discovery_ranked(
    ranked_hits: Vec<RankedHit>,
    request: &SearchQuery,
) -> Vec<FusedSearchHit> {
    if ranked_hits.is_empty() || request.query.trim().is_empty() {
        return Vec::new();
    }
    let groups = group_duplicates(ranked_hits);
    let target_key = title_similarity_key(&request.query);

    let mut fused: Vec<FusedSearchHit> = groups
        .into_iter()
        .filter_map(|g| {
            let paper = merge_api_paper_candidates(&g.papers);
            if !matches_discovery_filters(&paper, request) {
                return None;
            }
            let sources = unique_sources(&g.source_ranks);
            let rrf = compute_rrf(&g.source_ranks);
            let text_rel = discovery_text_relevance(
                &request.query,
                &paper.title,
                paper.abstract_text.as_deref(),
            );
            // Drop single-source noise that shares almost no tokens with the query,
            // while keeping multi-source consensus hits and strong lexical hits.
            if text_rel < DISCOVERY_MIN_RELEVANCE && sources.len() < 2 {
                return None;
            }
            // Normalize RRF relative to 3 top-ranked sources so consensus across
            // OpenAlex / S2 / Crossref / arXiv lifts authoritative papers cleanly.
            let rrf_norm = (rrf / (3.0 / RRF_K)).clamp(0.0, 1.0);
            let citation_norm = paper
                .citation_count
                .filter(|&c| c > 0)
                .map(|c| ((c as f64 + 1.0).log10() / 6.0).clamp(0.0, 1.0))
                .unwrap_or(0.0);
            let priority_norm = source_priority(paper.source) as f64 / 100.0;
            let oa_bonus = if is_paper_open_access(&paper) {
                0.04
            } else {
                0.0
            };
            let score = text_rel * 0.55
                + rrf_norm * 0.23
                + citation_norm * 0.12
                + priority_norm * 0.06
                + oa_bonus;
            Some(FusedSearchHit {
                paper,
                sources,
                score,
            })
        })
        .collect();

    fused.sort_by(|a, b| match request.sort {
        SearchSort::Relevance => {
            let exact_a = title_similarity_key(&a.paper.title) == target_key;
            let exact_b = title_similarity_key(&b.paper.title) == target_key;
            exact_a
                .cmp(&exact_b)
                .reverse()
                .then_with(|| a.score.total_cmp(&b.score).reverse())
                .then_with(|| {
                    a.paper
                        .citation_count
                        .cmp(&b.paper.citation_count)
                        .reverse()
                })
                .then_with(|| a.paper.year.cmp(&b.paper.year).reverse())
        }
        SearchSort::Citations => a
            .paper
            .citation_count
            .unwrap_or(-1)
            .cmp(&b.paper.citation_count.unwrap_or(-1))
            .reverse()
            .then_with(|| a.score.total_cmp(&b.score).reverse())
            .then_with(|| a.paper.year.cmp(&b.paper.year).reverse()),
        SearchSort::Date => publication_sort_key(&b.paper)
            .cmp(&publication_sort_key(&a.paper))
            .then_with(|| a.score.total_cmp(&b.score).reverse())
            .then_with(|| {
                a.paper
                    .citation_count
                    .cmp(&b.paper.citation_count)
                    .reverse()
            }),
    });

    fused.truncate(request.limit.max(1));
    fused
}

fn is_paper_open_access(paper: &ApiPaper) -> bool {
    paper.urls.pdf.is_some() || paper.identifiers.arxiv_id.is_some()
}

fn publication_sort_key(paper: &ApiPaper) -> String {
    if let Some(date) = paper
        .date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        date.to_string()
    } else if let Some(year) = paper.year {
        format!("{year:04}")
    } else {
        String::new()
    }
}

fn matches_discovery_filters(paper: &ApiPaper, request: &SearchQuery) -> bool {
    if !request.year.matches(paper.year) {
        return false;
    }
    if request.open_access && !is_paper_open_access(paper) {
        return false;
    }
    if let Some(min_cites) = request.min_citations.filter(|&c| c > 0) {
        if paper.citation_count.is_none_or(|c| c < min_cites as i64) {
            return false;
        }
    }
    if let Some(venue_filter) = request
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let needle = title_similarity_key(venue_filter);
        let venue_ok = paper
            .venue
            .as_deref()
            .is_some_and(|v| title_similarity_key(v).contains(&needle))
            || paper
                .publisher
                .as_deref()
                .is_some_and(|p| title_similarity_key(p).contains(&needle));
        if !venue_ok {
            return false;
        }
    }
    if let Some(author_filter) = request
        .author
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let needle = title_similarity_key(author_filter);
        let tokens: Vec<&str> = needle.split_whitespace().collect();
        let author_ok = paper.authors.iter().any(|author| {
            let hay = title_similarity_key(author);
            tokens.iter().all(|t| hay.contains(t))
        });
        if !author_ok {
            return false;
        }
    }
    true
}

fn attach_source_ranks(hits: Vec<ApiPaper>) -> Vec<RankedHit> {
    let mut per_source_counts: HashMap<&'static str, usize> = HashMap::new();
    hits.into_iter()
        .map(|paper| {
            let source = paper.source;
            let rank = *per_source_counts.get(source).unwrap_or(&0);
            per_source_counts.insert(source, rank + 1);
            RankedHit {
                paper,
                source_name: source,
                source_rank: rank,
            }
        })
        .collect()
}

/// Deduplicated RRF across unique sources (taking each source's best rank so
/// S2 match + S2 search never double-count the same provider).
fn compute_rrf(source_ranks: &[(&'static str, usize)]) -> f64 {
    let mut best_by_source: HashMap<&'static str, usize> = HashMap::new();
    for &(source, rank) in source_ranks {
        best_by_source
            .entry(source)
            .and_modify(|prev| {
                if rank < *prev {
                    *prev = rank;
                }
            })
            .or_insert(rank);
    }
    best_by_source
        .values()
        .map(|&rank| 1.0 / (RRF_K + rank as f64))
        .sum()
}

fn unique_sources(source_ranks: &[(&'static str, usize)]) -> Vec<&'static str> {
    let mut sources: Vec<&'static str> = Vec::new();
    for &(source, _) in source_ranks {
        if !sources.contains(&source) {
            sources.push(source);
        }
    }
    sources.sort_by_key(|name| std::cmp::Reverse(source_priority(name)));
    sources
}

fn source_priority(name: &str) -> i32 {
    ALL_TITLE_SOURCES
        .iter()
        .find(|s| s.name() == name)
        .map(|s| s.priority())
        .unwrap_or(0)
}

fn group_duplicates(ranked_hits: Vec<RankedHit>) -> Vec<DuplicateGroup> {
    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for hit in ranked_hits {
        let source_name = hit.source_name;
        let source_rank = hit.source_rank;
        let mut paper = Some(hit.paper);
        for group in &mut groups {
            if let Some(ref p) = paper {
                if group.papers.iter().any(|gp| is_duplicate(gp, p)) {
                    group.papers.push(paper.take().unwrap());
                    group.source_ranks.push((source_name, source_rank));
                    break;
                }
            }
        }
        if let Some(p) = paper {
            groups.push(DuplicateGroup {
                papers: vec![p],
                source_ranks: vec![(source_name, source_rank)],
            });
        }
    }
    groups
}

fn is_duplicate(a: &ApiPaper, b: &ApiPaper) -> bool {
    if !strong_identifiers_agree(
        a.identifiers.doi.as_deref(),
        a.identifiers.arxiv_id.as_deref(),
        a.identifiers.pmid.as_deref(),
        b.identifiers.doi.as_deref(),
        b.identifiers.arxiv_id.as_deref(),
        b.identifiers.pmid.as_deref(),
    ) {
        return false;
    }
    if strong_identifier_overlap(a, b) {
        return true;
    }
    if shared_isbn_same_title(a, b) {
        return true;
    }
    is_same_paper(a, b, 1)
}

fn strong_identifier_overlap(a: &ApiPaper, b: &ApiPaper) -> bool {
    fn same(a: Option<&str>, b: Option<&str>, norm: fn(&str) -> Option<String>) -> bool {
        match (a.and_then(norm), b.and_then(norm)) {
            (Some(x), Some(y)) => x == y,
            _ => false,
        }
    }
    same(
        a.identifiers.doi.as_deref(),
        b.identifiers.doi.as_deref(),
        normalized_doi,
    ) || same(
        a.identifiers.arxiv_id.as_deref(),
        b.identifiers.arxiv_id.as_deref(),
        normalized_arxiv_id,
    ) || same(
        a.identifiers.pmid.as_deref(),
        b.identifiers.pmid.as_deref(),
        normalized_pmid,
    )
}

/// Proceedings papers share an ISBN, so ISBN overlap counts as the same work
/// only when the normalized titles match as well.
fn shared_isbn_same_title(a: &ApiPaper, b: &ApiPaper) -> bool {
    let same_isbn = match (
        a.identifiers.isbn.as_deref().and_then(normalized_isbn),
        b.identifiers.isbn.as_deref().and_then(normalized_isbn),
    ) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    };
    same_isbn && same_normalized_title(&a.title, &b.title)
}

struct MergedCandidate {
    paper: ApiPaper,
    rrf: f64,
    #[allow(dead_code)]
    sources: Vec<&'static str>,
}

struct ScoredCandidate {
    paper: ApiPaper,
    score: f64,
    title_sim: i32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::scholar_api::{PaperIdentifiers, PaperUrls, YearRange};

    fn paper(
        source: &'static str,
        title: &str,
        authors: &[&str],
        year: Option<i32>,
        identifiers: PaperIdentifiers,
    ) -> ApiPaper {
        ApiPaper {
            title: title.into(),
            authors: authors.iter().map(|s| (*s).to_string()).collect(),
            year,
            date: year.map(|y| y.to_string()),
            venue: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            abstract_text: None,
            language: None,
            citation_count: None,
            identifiers,
            urls: PaperUrls::default(),
            source,
            raw: None,
        }
    }

    #[test]
    fn source_scope_expands_and_sorts_by_priority() {
        let scholarly = SourceScope::Scholarly.sources();
        assert_eq!(scholarly.len(), 3);
        assert_eq!(scholarly[0].name(), "s2");
        assert_eq!(scholarly[1].name(), "crossref");
        assert_eq!(scholarly[2].name(), "openalex");

        let open_access = SourceScope::OpenAccess.sources();
        assert_eq!(
            open_access.iter().map(|s| s.name()).collect::<Vec<_>>(),
            vec!["openalex", "arxiv", "s2", "alphaxiv"]
        );

        let openalex = SourceScope::OpenAlex.sources();
        assert_eq!(openalex.len(), 1);
        assert_eq!(openalex[0].name(), "openalex");
    }

    #[test]
    fn custom_scope_filters_and_sorts_by_priority() {
        let custom = SourceScope::Custom(vec!["crossref".into(), "arxiv".into()]).sources();
        assert_eq!(custom.len(), 2);
        assert_eq!(custom[0].name(), "crossref");
        assert_eq!(custom[1].name(), "arxiv");

        let unknown = SourceScope::Custom(vec!["not-a-source".into()]).sources();
        assert!(unknown.is_empty());
    }

    #[test]
    fn fuse_prefers_exact_title_match() {
        let hits = vec![
            paper(
                "s2",
                "Not Attention",
                &[],
                None,
                PaperIdentifiers::default(),
            ),
            paper(
                "s2",
                "Attention Is All You Need",
                &["Vaswani"],
                Some(2017),
                PaperIdentifiers::default(),
            ),
        ];
        let ranked = fuse_and_rank_candidates(hits, "attention is all you need", 2);
        assert_eq!(ranked[0].title, "Attention Is All You Need");
    }

    #[test]
    fn fuse_filters_below_threshold() {
        let hits = vec![paper(
            "s2",
            "Completely Unrelated",
            &[],
            None,
            PaperIdentifiers::default(),
        )];
        let ranked = fuse_and_rank_candidates(hits, "attention is all you need", 5);
        assert!(ranked.is_empty());
    }

    #[test]
    fn discovery_keeps_topic_hits_tracks_sources_and_applies_filters_and_sort() {
        let mut p1 = paper(
            "openalex",
            "Scaling LLM Test-Time Compute Optimally can be More Effective than Scaling Model Parameters",
            &["Charlie Snell", "Jaehoon Lee"],
            Some(2024),
            PaperIdentifiers {
                arxiv_id: Some("2408.03314".into()),
                ..Default::default()
            },
        );
        p1.citation_count = Some(600);
        p1.venue = Some("ICLR".into());
        p1.urls.pdf = Some("https://arxiv.org/pdf/2408.03314".into());

        let mut p1_s2 = p1.clone();
        p1_s2.source = "s2";
        p1_s2.citation_count = Some(650);

        let mut p2 = paper(
            "openalex",
            "Test-Time Scaling for Complex Reasoning in 2025",
            &["Alice Wang"],
            Some(2025),
            PaperIdentifiers {
                doi: Some("10.1000/tts.2025".into()),
                ..Default::default()
            },
        );
        p2.citation_count = Some(120);
        p2.venue = Some("NeurIPS".into());

        let noise = paper(
            "crossref",
            "Quantum Chromodynamics on the Lattice",
            &["Bob"],
            Some(2024),
            PaperIdentifiers {
                doi: Some("10.1000/qcd".into()),
                ..Default::default()
            },
        );

        let req = SearchQuery::new("test-time scaling llm", 10);
        let hits =
            fuse_and_rank_discovery(vec![p1.clone(), p1_s2.clone(), p2.clone(), noise], &req);
        assert_eq!(hits.len(), 2, "topic hits survive while noise is dropped");
        assert_eq!(
            hits[0].paper.identifiers.arxiv_id.as_deref(),
            Some("2408.03314")
        );
        assert_eq!(hits[0].sources, vec!["s2", "openalex"]);
        assert_eq!(hits[0].paper.citation_count, Some(650));

        // Sort by date puts 2025 paper first.
        let mut by_date = req.clone();
        by_date.sort = SearchSort::Date;
        let dated = fuse_and_rank_discovery(vec![p1.clone(), p2.clone()], &by_date);
        assert_eq!(dated[0].paper.year, Some(2025));

        // OA filter keeps only the arXiv/OA paper.
        let mut oa_only = req.clone();
        oa_only.open_access = true;
        let oa = fuse_and_rank_discovery(vec![p1.clone(), p2.clone()], &oa_only);
        assert_eq!(oa.len(), 1);
        assert_eq!(
            oa[0].paper.identifiers.arxiv_id.as_deref(),
            Some("2408.03314")
        );

        // Year + min_citations + venue + author filters.
        let filtered_req = SearchQuery {
            query: "test-time scaling".into(),
            limit: 10,
            year: YearRange {
                from: Some(2024),
                to: Some(2024),
            },
            sort: SearchSort::Citations,
            open_access: false,
            min_citations: Some(500),
            venue: Some("ICLR".into()),
            author: Some("Snell".into()),
        };
        let filtered = fuse_and_rank_discovery(vec![p1, p2], &filtered_req);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].paper.venue.as_deref(), Some("ICLR"));
    }

    #[test]
    fn fuse_deduplicates_by_identifier_and_keeps_higher_priority() {
        let hits = vec![
            paper(
                "s2",
                "Attention Is All You Need",
                &["Vaswani"],
                Some(2017),
                PaperIdentifiers {
                    arxiv_id: Some("1706.03762".into()),
                    ..Default::default()
                },
            ),
            paper(
                "crossref",
                "Attention is all you need",
                &["Vaswani, Ashish"],
                Some(2017),
                PaperIdentifiers {
                    doi: Some("10.1/attention".into()),
                    ..Default::default()
                },
            ),
        ];
        let ranked = fuse_and_rank_candidates(hits, "attention is all you need", 5);
        assert_eq!(ranked.len(), 1);
        // S2 has higher priority, so it becomes the base source.
        assert_eq!(ranked[0].source, "s2");
        // Crossref's DOI is merged in.
        assert_eq!(ranked[0].identifiers.doi.as_deref(), Some("10.1/attention"));
    }

    #[test]
    fn fuse_keeps_distinct_proceedings_papers_sharing_an_isbn() {
        let a = paper(
            "crossref",
            "Serverless Computing Systems",
            &["Liu"],
            Some(2024),
            PaperIdentifiers {
                isbn: Some("978-1-939133-41-0".into()),
                ..Default::default()
            },
        );
        let b = paper(
            "crossref",
            "Serverless Computing Storage",
            &["Chen"],
            Some(2024),
            PaperIdentifiers {
                isbn: Some("9781939133410".into()),
                ..Default::default()
            },
        );
        assert!(!is_duplicate(&a, &b));

        // Same title + same normalized ISBN still merges across sources.
        let mut a_copy = a.clone();
        a_copy.source = "s2";
        a_copy.identifiers.isbn = Some("9781939133410".into());
        assert!(is_duplicate(&a, &a_copy));

        // Conflicting DOIs never merge even if titles match.
        let mut a_other_doi = a.clone();
        let mut a_with_doi = a.clone();
        a_with_doi.identifiers.doi = Some("10.1145/1.1".into());
        a_other_doi.identifiers.doi = Some("10.1145/1.2".into());
        assert!(!is_duplicate(&a_with_doi, &a_other_doi));

        let ranked = fuse_and_rank_candidates(vec![a, b], "serverless computing systems", 5);
        assert_eq!(ranked.len(), 2);
    }

    #[test]
    fn empty_query_returns_empty() {
        let ranked = fuse_and_rank_candidates(vec![], "query", 5);
        assert!(ranked.is_empty());
    }

    fn failure(source: &'static str, kind: FailureKind) -> SearchFailure {
        SearchFailure { source, kind }
    }

    #[test]
    fn failure_kind_classifies_rate_limit() {
        assert_eq!(
            failure_kind(&ApiError::RateLimited),
            FailureKind::RateLimited
        );
        assert_eq!(
            failure_kind(&ApiError::Network("boom".into())),
            FailureKind::Other("network: boom".into())
        );
    }

    #[test]
    fn all_sources_rate_limited_yields_rate_limited_error() {
        let failures = vec![
            failure("s2", FailureKind::RateLimited),
            failure("crossref", FailureKind::RateLimited),
            failure("arxiv", FailureKind::RateLimited),
        ];
        assert!(matches!(
            search_failure_error(&failures, 3, 0),
            Some(ApiError::RateLimited)
        ));
    }

    #[test]
    fn mixed_rate_limited_and_network_prefers_rate_limited() {
        let failures = vec![
            failure("s2", FailureKind::Timeout),
            failure("crossref", FailureKind::RateLimited),
        ];
        assert!(matches!(
            search_failure_error(&failures, 2, 0),
            Some(ApiError::RateLimited)
        ));
    }

    #[test]
    fn all_sources_failed_without_rate_limit_yields_network_summary() {
        let failures = vec![
            failure("s2", FailureKind::Timeout),
            failure("crossref", FailureKind::Other("network: boom".into())),
        ];
        match search_failure_error(&failures, 2, 0) {
            Some(ApiError::Network(msg)) => {
                assert!(msg.contains("2"), "summary names the count: {msg}");
                assert!(msg.contains("s2") && msg.contains("crossref"), "{msg}");
            }
            other => panic!("expected network summary, got {other:?}"),
        }
    }

    #[test]
    fn one_source_answering_empty_suppresses_error() {
        // Two of three sources failed; one answered with zero hits — an
        // authoritative "no such paper" wins over a rate-limit guess.
        let failures = vec![
            failure("s2", FailureKind::RateLimited),
            failure("crossref", FailureKind::RateLimited),
        ];
        assert!(search_failure_error(&failures, 3, 0).is_none());
    }

    #[test]
    fn hits_present_suppresses_error() {
        let failures = vec![
            failure("s2", FailureKind::RateLimited),
            failure("crossref", FailureKind::RateLimited),
        ];
        assert!(search_failure_error(&failures, 2, 1).is_none());
    }

    #[test]
    fn nothing_attempted_suppresses_error() {
        assert!(search_failure_error(&[], 0, 0).is_none());
    }
}
