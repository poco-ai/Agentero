//! Semantic Scholar Graph API source.

use async_trait::async_trait;
use serde_json::Value;
use std::time::Duration;

use crate::features::paper::date::PublicationDate;
use crate::features::paper::util::{str_field, str_field_at};
use crate::features::scholar_api::client;
use crate::features::scholar_api::identifiers::strip_arxiv_version;
use crate::features::scholar_api::traits::AcademicApi;
use crate::features::scholar_api::{
    ApiCapability, ApiError, ApiPaper, ApiQuery, PaperIdentifiers, PaperUrls, SearchQuery,
};

const SOURCE: &str = "s2";
const API_BASE: &str = "https://api.semanticscholar.org/graph/v1";
const SEARCH_FIELDS: &str = "title,authors,year,publicationDate,venue,publicationVenue,journal,externalIds,citationCount,url,openAccessPdf,abstract";

/// Semantic Scholar metadata source.
#[derive(Debug, Clone, Default)]
pub struct SemanticScholarApi;

#[async_trait]
impl AcademicApi for SemanticScholarApi {
    fn name(&self) -> &'static str {
        SOURCE
    }

    fn capabilities(&self) -> ApiCapability {
        ApiCapability::SEARCH_BY_TITLE
            | ApiCapability::FETCH_BY_DOI
            | ApiCapability::FETCH_BY_ARXIV
            | ApiCapability::PROVIDE_ABSTRACT
            | ApiCapability::PROVIDE_CITATION_COUNT
            | ApiCapability::PROVIDE_VENUE
            | ApiCapability::FETCH_REFERENCES
    }

    fn priority(&self) -> i32 {
        100
    }

    async fn fetch(&self, query: &ApiQuery) -> Result<Vec<ApiPaper>, ApiError> {
        match query {
            ApiQuery::Title(title) => search_by_title(title, 5).await,
            ApiQuery::Doi(doi) => fetch_by_id(&format!("DOI:{doi}")).await.map(|p| vec![p]),
            ApiQuery::ArxivId(id) => fetch_by_id(&format!("ARXIV:{id}")).await.map(|p| vec![p]),
            _ => Err(ApiError::UnsupportedQuery(query.clone())),
        }
    }

    async fn search(&self, request: &SearchQuery) -> Result<Vec<ApiPaper>, ApiError> {
        search_with_options(request).await
    }

    async fn fetch_references(
        &self,
        doi: Option<&str>,
        arxiv_id: Option<&str>,
    ) -> Result<Vec<ApiPaper>, ApiError> {
        let ext_id = arxiv_id
            .map(|a| format!("ARXIV:{}", strip_arxiv_version(a)))
            .or_else(|| doi.map(|d| format!("DOI:{}", d.trim())));
        let Some(ext_id) = ext_id else {
            return Ok(Vec::new());
        };
        let url = format!(
            "{API_BASE}/paper/{}/references?fields=title,authors,year,venue,publicationVenue,journal,externalIds,url&limit=1000",
            urlencoding::encode(&ext_id)
        );
        let value = client::get_json(&url).await?;
        let Some(items) = value.get("data").and_then(|v| v.as_array()) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for item in items {
            let Some(cp) = item.get("citedPaper") else {
                continue;
            };
            if let Some(paper) = map_paper(cp) {
                out.push(paper);
            }
        }
        Ok(out)
    }
}

impl SemanticScholarApi {
    /// `/paper/search/match` returns the single best title match.
    /// This endpoint is S2-specific and not part of the generic `AcademicApi`
    /// trait, so it is exposed as an inherent method.
    pub async fn search_match(&self, title: &str) -> Result<Option<ApiPaper>, ApiError> {
        let url = format!(
            "{API_BASE}/paper/search/match?query={}&fields={SEARCH_FIELDS}",
            urlencoding::encode(title)
        );
        let value = client::get_json(&url).await?;

        // The endpoint usually returns a single paper object. The `/search`
        // family wraps results in `data`; accept both shapes.
        let item = if let Some(arr) = value.get("data").and_then(|v| v.as_array()) {
            arr.first()
        } else {
            Some(&value)
        };

        let Some(item) = item else {
            return Ok(None);
        };

        // Unlike the regular search endpoint, keep a match even if it has no
        // DOI/arXiv id — this path is used for metadata refresh.
        map_paper(item).map(Some).ok_or(ApiError::NotFound)
    }

    /// Lightweight single-paper lookup for OA PDF and cross-ID hints (`arxiv_id`,
    /// `pmid`, `openAccessPdf`) during the download cascade.
    pub async fn fetch_oa_hints(
        &self,
        doi: Option<&str>,
        arxiv_id: Option<&str>,
    ) -> Result<Option<ApiPaper>, ApiError> {
        if client::bucket_cooled_down(client::SourceBucket::SemanticScholar) {
            return Err(ApiError::RateLimited);
        }
        let id = arxiv_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|a| format!("ARXIV:{}", strip_arxiv_version(a)))
            .or_else(|| {
                doi.map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|d| format!("DOI:{d}"))
            });
        let Some(id) = id else {
            return Ok(None);
        };
        match fetch_by_id(&id).await {
            Ok(p) => Ok(Some(p)),
            Err(ApiError::NotFound) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

async fn fetch_by_id(paper_id: &str) -> Result<ApiPaper, ApiError> {
    let (prefix, rest) = paper_id.split_once(':').unwrap_or(("", paper_id));
    let url = if prefix.is_empty() {
        format!(
            "{API_BASE}/paper/{}?fields={SEARCH_FIELDS}",
            urlencoding::encode(paper_id)
        )
    } else {
        format!(
            "{API_BASE}/paper/{}:{}?fields={SEARCH_FIELDS}",
            prefix,
            urlencoding::encode(rest)
        )
    };
    let value = client::get_json(&url).await?;
    map_paper(&value).ok_or(ApiError::NotFound)
}

async fn search_by_title(title: &str, limit: usize) -> Result<Vec<ApiPaper>, ApiError> {
    let req = SearchQuery::new(title, limit);
    search_with_options(&req).await
}

pub(crate) fn build_search_url(request: &SearchQuery) -> String {
    let mut query_text = request.query.trim().to_string();
    if let Some(author) = request
        .author
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !query_text
            .to_ascii_lowercase()
            .contains(&author.to_ascii_lowercase())
        {
            query_text.push(' ');
            query_text.push_str(author);
        }
    }
    let fetch_limit = request.per_source_limit().saturating_mul(2).clamp(10, 100);
    let mut url = format!(
        "{API_BASE}/paper/search?query={}&limit={fetch_limit}&fields={SEARCH_FIELDS}",
        urlencoding::encode(&query_text)
    );
    match (request.year.from, request.year.to) {
        (Some(from), Some(to)) if from == to => url.push_str(&format!("&year={from}")),
        (Some(from), Some(to)) => url.push_str(&format!("&year={from}-{to}")),
        (Some(from), None) => url.push_str(&format!("&year={from}-")),
        (None, Some(to)) => url.push_str(&format!("&year=-{to}")),
        (None, None) => {}
    }
    if let Some(min_cites) = request.min_citations.filter(|&c| c > 0) {
        url.push_str(&format!("&minCitationCount={min_cites}"));
    }
    if request.open_access {
        url.push_str("&openAccessPdf");
    }
    if let Some(venue) = request
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        url.push_str(&format!("&venue={}", urlencoding::encode(venue)));
    }
    url
}

async fn search_with_options(request: &SearchQuery) -> Result<Vec<ApiPaper>, ApiError> {
    let url = build_search_url(request);
    let limit = request.per_source_limit();
    let value = client::get_json(&url).await?;
    let Some(items) = value.get("data").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for item in items {
        let Some(paper) = map_paper(item) else {
            continue;
        };
        // Skip entries that cannot be imported (no DOI, arXiv, or PMID).
        if paper.identifiers.doi.is_none()
            && paper.identifiers.arxiv_id.is_none()
            && paper.identifiers.pmid.is_none()
        {
            continue;
        }
        out.push(paper);
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

fn map_paper(item: &Value) -> Option<ApiPaper> {
    let title = str_field(item, "title")?;
    let doi = str_field_at(item, "/externalIds/DOI");
    let arxiv_id = str_field_at(item, "/externalIds/ArXiv").map(|s| strip_arxiv_version(&s));
    let pmid = str_field_at(item, "/externalIds/PubMed");

    let authors: Vec<String> = item
        .get("authors")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| str_field(a, "name"))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let raw_year = item.get("year").and_then(|v| v.as_i64()).map(|y| y as i32);
    let raw_date = str_field(item, "publicationDate");
    let parsed_date = PublicationDate::from_fields(raw_date.as_deref(), raw_year);
    let year = parsed_date.map(PublicationDate::year).or(raw_year);
    let date = parsed_date.map(PublicationDate::canonical).or(raw_date);
    let venue = venue_from_paper(item);

    let pdf = str_field_at(item, "/openAccessPdf/url").or_else(|| {
        arxiv_id
            .as_deref()
            .map(|id| format!("https://arxiv.org/pdf/{id}"))
    });
    let abstract_text = str_field(item, "abstract");

    Some(ApiPaper {
        identifiers: PaperIdentifiers {
            doi,
            arxiv_id,
            isbn: None,
            pmid,
        },
        title,
        authors,
        year,
        date,
        venue,
        volume: None,
        issue: None,
        pages: None,
        publisher: None,
        abstract_text,
        urls: PaperUrls {
            pdf,
            html: None,
            landing: str_field(item, "url"),
        },
        citation_count: item.get("citationCount").and_then(|v| v.as_i64()),
        language: None,
        source: SOURCE,
        raw: None,
    })
}

pub fn venue_from_paper(v: &Value) -> Option<String> {
    let pv = v.get("publicationVenue").and_then(|pv| {
        let is_repo = pv
            .get("type")
            .and_then(|t| t.as_str())
            .is_some_and(|t| t.eq_ignore_ascii_case("repository"));
        if is_repo {
            None
        } else {
            str_field(pv, "name").filter(|s| is_usable_publication(s))
        }
    });
    let journal = str_field_at(v, "/journal/name").filter(|s| is_usable_publication(s));
    let venue = str_field(v, "venue").filter(|s| is_usable_publication(s));
    better_publication(
        better_publication(pv.as_deref(), journal.as_deref()).as_deref(),
        venue.as_deref(),
    )
}

pub fn is_usable_publication(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return false;
    }
    let n = t.to_ascii_lowercase();
    !matches!(
        n.as_str(),
        "arxiv" | "arxiv.org" | "corr" | "biorxiv" | "medrxiv" | "preprint" | "preprints"
    ) && !n.starts_with("arxiv:")
}

pub fn better_publication(primary: Option<&str>, other: Option<&str>) -> Option<String> {
    let a = primary.map(str::trim).filter(|s| is_usable_publication(s));
    let b = other.map(str::trim).filter(|s| is_usable_publication(s));
    match (a, b) {
        (Some(x), Some(y)) => {
            if y.len() > x.len() {
                Some(y.to_string())
            } else {
                Some(x.to_string())
            }
        }
        (Some(x), None) => Some(x.to_string()),
        (None, Some(y)) => Some(y.to_string()),
        _ => None,
    }
}

impl SemanticScholarApi {
    /// Fetch the published venue for a paper via S2 `publicationVenue`/`journal`.
    /// `paper_id` may be a bare S2 id, `DOI:...`, or `ARXIV:...`.
    pub async fn fetch_venue(&self, paper_id: &str) -> Option<String> {
        let (prefix, rest) = paper_id.split_once(':').unwrap_or(("", paper_id));
        let url = if prefix.is_empty() {
            format!(
                "{API_BASE}/paper/{}?fields=venue,publicationVenue,journal",
                urlencoding::encode(paper_id)
            )
        } else {
            format!(
                "{API_BASE}/paper/{}:{}?fields=venue,publicationVenue,journal",
                prefix,
                urlencoding::encode(rest)
            )
        };
        match client::get_json(&url).await {
            Ok(value) => venue_from_paper(&value),
            Err(e) => {
                log::debug!(
                    target: "agentero::lookup",
                    "s2 venue lookup for {paper_id} failed: {e}"
                );
                None
            }
        }
    }

    /// Convenience wrapper for an arXiv id.
    pub async fn fetch_venue_by_arxiv(&self, arxiv_id: &str) -> Option<String> {
        let bare = strip_arxiv_version(arxiv_id);
        self.fetch_venue(&format!("ARXIV:{bare}")).await
    }

    /// Convenience wrapper for a DOI, skipping arXiv-issued DOIs.
    pub async fn fetch_venue_by_doi(&self, doi: &str) -> Option<String> {
        let doi = doi.trim();
        if doi.is_empty() || is_arxiv_doi(doi) {
            return None;
        }
        self.fetch_venue(&format!("DOI:{doi}")).await
    }

    /// Try arXiv first, then DOI.
    pub async fn fetch_venue_by_ids(
        &self,
        arxiv_id: Option<&str>,
        doi: Option<&str>,
    ) -> Option<String> {
        if let Some(id) = arxiv_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(venue) = self.fetch_venue_by_arxiv(id).await {
                return Some(venue);
            }
        }
        if let Some(doi) = doi.map(str::trim).filter(|s| !s.is_empty()) {
            return self.fetch_venue_by_doi(doi).await;
        }
        None
    }

    /// `POST /paper/batch` — up to 500 ids in one request; entries align with the
    /// input and are `null` for unknown ids.
    pub async fn batch_papers(
        &self,
        ids: &[String],
        fields: &str,
    ) -> Result<Vec<Option<Value>>, ApiError> {
        const BATCH_TIMEOUT: Duration = Duration::from_secs(120);
        const MAX_RETRIES: usize = 6;
        let url = format!("{API_BASE}/paper/batch?fields={fields}");
        let body = serde_json::json!({ "ids": ids });
        for attempt in 0..MAX_RETRIES {
            match client::post_json_with_timeout(&url, body.clone(), BATCH_TIMEOUT).await {
                Ok(value) => {
                    let Some(arr) = value.as_array() else {
                        return Err(ApiError::Parse("s2 batch: expected array".to_string()));
                    };
                    return Ok(arr
                        .iter()
                        .map(|v| if v.is_null() { None } else { Some(v.clone()) })
                        .collect());
                }
                Err(ApiError::RateLimited) if attempt + 1 < MAX_RETRIES => {
                    tokio::time::sleep(Duration::from_secs(2 + attempt as u64 * 2)).await;
                }
                Err(e) => return Err(e),
            }
        }
        Err(ApiError::RateLimited)
    }

    /// Max IDs per fast interactive citation-count batch request.
    pub const CITATION_BATCH_MAX: usize = 100;

    /// Fast best-effort batch citation lookup (`POST /paper/batch?fields=citationCount`).
    /// Uses short timeout and at most one quick retry on 429 so interactive refreshes
    /// do not block when S2's free tier throttles.
    pub async fn batch_citation_counts(
        &self,
        ids: &[String],
    ) -> Result<Vec<Option<i64>>, ApiError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        const FAST_TIMEOUT: Duration = Duration::from_secs(20);
        const MAX_ATTEMPTS: usize = 2;
        let url = format!("{API_BASE}/paper/batch?fields=citationCount");
        let body = serde_json::json!({ "ids": ids });
        for attempt in 0..MAX_ATTEMPTS {
            match client::post_json_with_timeout(&url, body.clone(), FAST_TIMEOUT).await {
                Ok(value) => return parse_batch_citation_counts(&value),
                Err(ApiError::RateLimited) if attempt + 1 < MAX_ATTEMPTS => {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                }
                Err(e) => return Err(e),
            }
        }
        Err(ApiError::RateLimited)
    }

    /// All citers of one paper. Paginated at 1000; the offset cap means the tail
    /// of a mega-cited paper is unreachable — callers should skip those upstream.
    pub async fn citations(&self, s2_id: &str) -> Result<Vec<Value>, ApiError> {
        const CITATION_PAGE: usize = 1000;
        const OFFSET_CAP: usize = 10000;
        const CITATION_TIMEOUT: Duration = Duration::from_secs(90);
        const MAX_RETRIES: usize = 6;
        let mut out = Vec::new();
        let mut offset = 0usize;
        loop {
            let url = format!(
                "{API_BASE}/paper/{}/citations?fields=title,publicationDate,year,externalIds,citationCount,openAccessPdf&limit={CITATION_PAGE}&offset={offset}",
                urlencoding::encode(s2_id)
            );
            let mut value = None;
            for attempt in 0..MAX_RETRIES {
                match client::get_json_with_timeout(&url, CITATION_TIMEOUT).await {
                    Ok(v) => {
                        value = Some(v);
                        break;
                    }
                    Err(ApiError::RateLimited) if attempt + 1 < MAX_RETRIES => {
                        tokio::time::sleep(Duration::from_secs(2 + attempt as u64 * 2)).await;
                    }
                    Err(e) => return Err(e),
                }
            }
            let Some(value) = value else {
                return Err(ApiError::RateLimited);
            };
            let Some(items) = value.get("data").and_then(|v| v.as_array()) else {
                break;
            };
            for item in items {
                if let Some(cp) = item.get("citingPaper") {
                    out.push(cp.clone());
                }
            }
            let next = value
                .get("next")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            match next {
                Some(n) if n + CITATION_PAGE <= OFFSET_CAP => offset = n,
                _ => break,
            }
        }
        Ok(out)
    }
}

fn parse_batch_citation_counts(value: &Value) -> Result<Vec<Option<i64>>, ApiError> {
    let Some(arr) = value.as_array() else {
        return Err(ApiError::Parse("s2 batch: expected array".to_string()));
    };
    Ok(arr
        .iter()
        .map(|v| {
            if v.is_null() {
                None
            } else {
                v.get("citationCount")
                    .and_then(|c| c.as_i64())
                    .filter(|&c| c >= 0)
            }
        })
        .collect())
}

fn is_arxiv_doi(doi: &str) -> bool {
    doi.to_ascii_lowercase().contains("10.48550/arxiv.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn venue_prefers_publication_venue_name() {
        let paper = json!({
            "venue": "NeurIPS",
            "publicationVenue": {
                "name": "Neural Information Processing Systems",
                "type": "conference"
            }
        });
        assert_eq!(
            venue_from_paper(&paper).as_deref(),
            Some("Neural Information Processing Systems")
        );
    }

    #[test]
    fn venue_skips_repository() {
        let paper = json!({
            "venue": "arXiv",
            "publicationVenue": {
                "name": "arXiv.org",
                "type": "repository"
            },
            "journal": { "name": "Nature" }
        });
        assert_eq!(venue_from_paper(&paper).as_deref(), Some("Nature"));
    }

    #[test]
    fn parses_batch_citation_counts() {
        let payload = json!([
            { "paperId": "p1", "citationCount": 42 },
            null,
            { "paperId": "p3", "citationCount": 0 }
        ]);
        assert_eq!(
            parse_batch_citation_counts(&payload).unwrap(),
            vec![Some(42), None, Some(0)]
        );
    }
}
