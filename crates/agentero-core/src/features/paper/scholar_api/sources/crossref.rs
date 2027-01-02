//! Crossref REST API source.

use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;

use crate::features::paper::date::PublicationDate;
use crate::features::paper::util::{collapse_ws, str_field};
use crate::features::scholar_api::client;
use crate::features::scholar_api::traits::AcademicApi;
use crate::features::scholar_api::{
    ApiCapability, ApiError, ApiPaper, ApiQuery, PaperIdentifiers, PaperUrls, SearchQuery,
    SearchSort,
};

const SOURCE: &str = "crossref";
const API_BASE: &str = "https://api.crossref.org/works";

/// Crossref metadata source.
#[derive(Debug, Clone, Default)]
pub struct CrossrefApi;

#[async_trait]
impl AcademicApi for CrossrefApi {
    fn name(&self) -> &'static str {
        SOURCE
    }

    fn capabilities(&self) -> ApiCapability {
        ApiCapability::SEARCH_BY_TITLE
            | ApiCapability::FETCH_BY_DOI
            | ApiCapability::PROVIDE_ABSTRACT
            | ApiCapability::PROVIDE_CITATION_COUNT
            | ApiCapability::PROVIDE_VENUE
            | ApiCapability::FETCH_REFERENCES
    }

    fn priority(&self) -> i32 {
        90
    }

    async fn fetch(&self, query: &ApiQuery) -> Result<Vec<ApiPaper>, ApiError> {
        match query {
            ApiQuery::Doi(doi) => fetch_by_doi(doi).await.map(|p| vec![p]),
            ApiQuery::Title(title) => search_by_title(title, 5).await,
            _ => Err(ApiError::UnsupportedQuery(query.clone())),
        }
    }

    async fn search(&self, request: &SearchQuery) -> Result<Vec<ApiPaper>, ApiError> {
        let url = discovery_search_url(request);
        let value = client::get_json(&url).await?;
        let Some(items) = value.pointer("/message/items").and_then(|v| v.as_array()) else {
            return Ok(Vec::new());
        };
        Ok(items
            .iter()
            .filter_map(|item| map_work(item, None))
            .collect())
    }

    async fn fetch_references(
        &self,
        doi: Option<&str>,
        _arxiv_id: Option<&str>,
    ) -> Result<Vec<ApiPaper>, ApiError> {
        let Some(doi) = doi.filter(|d| !d.trim().is_empty()) else {
            return Ok(Vec::new());
        };
        let url = format!(
            "{API_BASE}/{}?mailto={CROSSREF_MAILTO}",
            urlencoding::encode(strip_doi_url(doi))
        );
        let value = client::get_json(&url).await?;
        let Some(items) = value
            .pointer("/message/reference")
            .and_then(|v| v.as_array())
        else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for item in items {
            if let Some(paper) = map_reference(item) {
                out.push(paper);
            }
        }
        Ok(out)
    }
}

const CROSSREF_MAILTO: &str = "agentero@users.noreply.github.com";

fn strip_doi_url(raw: &str) -> &str {
    let s = raw.trim();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
    ] {
        if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
            return s[prefix.len()..].trim();
        }
    }
    s
}

impl CrossrefApi {
    /// Max DOIs per `/works?filter=doi:...` batch request (keeps URLs well under 2 KB).
    pub const CITATION_BATCH_MAX: usize = 25;

    /// Title search boosted by the first author's name when available, always
    /// staying inside Crossref's polite pool (`mailto`).
    pub async fn search_by_title_and_author(
        &self,
        title: &str,
        author: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ApiPaper>, ApiError> {
        search_by_title_with_author(title, author, limit).await
    }

    /// Fetch `lowercase_doi -> is-referenced-by-count` for one batch of DOIs.
    pub async fn batch_citation_counts(
        &self,
        dois: &[String],
    ) -> Result<HashMap<String, i64>, ApiError> {
        if dois.is_empty() {
            return Ok(HashMap::new());
        }
        let filter = dois
            .iter()
            .map(|doi| format!("doi:{}", urlencoding::encode(strip_doi_url(doi))))
            .collect::<Vec<_>>()
            .join(",");
        let rows = dois.len().max(Self::CITATION_BATCH_MAX);
        let url = format!(
            "{API_BASE}?filter={filter}&rows={rows}&select=DOI,is-referenced-by-count&mailto={CROSSREF_MAILTO}"
        );
        let value = client::get_json(&url).await?;
        Ok(parse_batch_citation_counts(&value))
    }
}

fn parse_batch_citation_counts(value: &Value) -> HashMap<String, i64> {
    let mut out = HashMap::new();
    let Some(items) = value.pointer("/message/items").and_then(|v| v.as_array()) else {
        return out;
    };
    for item in items {
        let Some(doi) = str_field(item, "DOI") else {
            continue;
        };
        let Some(count) = item
            .get("is-referenced-by-count")
            .and_then(|v| v.as_i64())
            .filter(|&c| c >= 0)
        else {
            continue;
        };
        out.insert(doi.to_ascii_lowercase(), count);
    }
    out
}

/// Crossref `date-parts[0]` → [`PublicationDate`]; parts the publisher did not
/// disclose are omitted.
fn date_from_parts(parts: &[Value]) -> Option<PublicationDate> {
    let year = parts
        .first()?
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())?;
    let month = parts
        .get(1)
        .and_then(|v| v.as_i64())
        .and_then(|v| u32::try_from(v).ok());
    let day = parts
        .get(2)
        .and_then(|v| v.as_i64())
        .and_then(|v| u32::try_from(v).ok());
    PublicationDate::from_parts(year, month, day)
}

fn map_reference(item: &Value) -> Option<ApiPaper> {
    let title = str_field(item, "article-title").or_else(|| str_field(item, "volume-title"));
    let doi = str_field(item, "DOI");
    let raw = str_field(item, "unstructured");
    if title.is_none() && doi.is_none() && raw.is_none() {
        return None;
    }
    let parsed_date = str_field(item, "year").and_then(|y| PublicationDate::parse(&y));
    let year = parsed_date.map(PublicationDate::year);
    Some(ApiPaper {
        identifiers: PaperIdentifiers {
            doi,
            arxiv_id: None,
            isbn: None,
            pmid: None,
        },
        title: title.unwrap_or_default(),
        authors: str_field(item, "author")
            .map(|a| vec![a])
            .unwrap_or_default(),
        year,
        date: parsed_date.map(PublicationDate::canonical),
        venue: str_field(item, "journal-title"),
        volume: None,
        issue: None,
        pages: None,
        publisher: None,
        abstract_text: None,
        urls: PaperUrls {
            pdf: None,
            html: None,
            landing: None,
        },
        citation_count: None,
        language: None,
        source: SOURCE,
        raw,
    })
}

async fn fetch_by_doi(doi: &str) -> Result<ApiPaper, ApiError> {
    let bare = strip_doi_url(doi);
    if bare.is_empty() {
        return Err(ApiError::NotFound);
    }
    let url = format!(
        "{API_BASE}/{}?mailto={CROSSREF_MAILTO}",
        urlencoding::encode(bare)
    );
    let value = client::get_json(&url).await?;
    let message = value.pointer("/message").unwrap_or(&Value::Null);
    map_work(message, Some(bare)).ok_or(ApiError::NotFound)
}

fn title_search_url(title: &str, author: Option<&str>, limit: usize) -> String {
    let author_param = author
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(|a| format!("&query.author={}", urlencoding::encode(a)))
        .unwrap_or_default();
    format!(
        "{API_BASE}?query.title={}{author_param}&rows={limit}&select=title,author,issued,published-print,published-online,container-title,volume,issue,page,DOI,publisher,URL,type,abstract,is-referenced-by-count&mailto={CROSSREF_MAILTO}",
        urlencoding::encode(title),
    )
}

fn discovery_search_url(request: &SearchQuery) -> String {
    let rows = request.per_source_limit().clamp(5, 50);
    let mut url = format!(
        "{API_BASE}?query.bibliographic={}&rows={rows}&select=title,author,issued,published-print,published-online,container-title,volume,issue,page,DOI,publisher,URL,type,abstract,is-referenced-by-count",
        urlencoding::encode(request.query.trim())
    );
    if let Some(author) = request
        .author
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        url.push_str(&format!("&query.author={}", urlencoding::encode(author)));
    }
    if let Some(venue) = request
        .venue
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        url.push_str(&format!(
            "&query.container-title={}",
            urlencoding::encode(venue)
        ));
    }
    let mut filters = Vec::new();
    if let Some(from) = request.year.from {
        filters.push(format!("from-pub-date:{from}-01-01"));
    }
    if let Some(to) = request.year.to {
        filters.push(format!("until-pub-date:{to}-12-31"));
    }
    if !filters.is_empty() {
        url.push_str(&format!("&filter={}", filters.join(",")));
    }
    match request.sort {
        SearchSort::Relevance => {}
        SearchSort::Citations => url.push_str("&sort=is-referenced-by-count&order=desc"),
        SearchSort::Date => url.push_str("&sort=published&order=desc"),
    }
    url.push_str(&format!("&mailto={CROSSREF_MAILTO}"));
    url
}

async fn search_by_title(title: &str, limit: usize) -> Result<Vec<ApiPaper>, ApiError> {
    search_by_title_with_author(title, None, limit).await
}

async fn search_by_title_with_author(
    title: &str,
    author: Option<&str>,
    limit: usize,
) -> Result<Vec<ApiPaper>, ApiError> {
    let url = title_search_url(title, author, limit);
    let value = client::get_json(&url).await?;
    let Some(items) = value.pointer("/message/items").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for item in items {
        if let Some(paper) = map_work(item, None) {
            out.push(paper);
        }
    }
    Ok(out)
}

fn map_work(message: &Value, known_doi: Option<&str>) -> Option<ApiPaper> {
    let title = message
        .get("title")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .map(collapse_ws)
        .filter(|s| !s.is_empty())?;

    let doi = known_doi
        .map(str::to_string)
        .or_else(|| str_field(message, "DOI"))?;

    let mut authors = Vec::new();
    if let Some(arr) = message.get("author").and_then(|v| v.as_array()) {
        for a in arr {
            if let Some(name) = a.get("name").and_then(|v| v.as_str()) {
                let n = collapse_ws(name);
                if !n.is_empty() {
                    authors.push(n);
                }
                continue;
            }
            let given = a.get("given").and_then(|v| v.as_str()).unwrap_or("");
            let family = a.get("family").and_then(|v| v.as_str()).unwrap_or("");
            let n = format!("{given} {family}").trim().to_string();
            if !n.is_empty() {
                authors.push(n);
            }
        }
    }

    let parsed_date = ["issued", "published-online", "published-print"]
        .iter()
        .find_map(|key| {
            message
                .pointer(&format!("/{key}/date-parts/0"))
                .and_then(|v| v.as_array())
                .and_then(|parts| date_from_parts(parts))
        });
    let date = parsed_date.map(PublicationDate::canonical);
    let year = parsed_date.map(PublicationDate::year);

    // Crossref abstracts are JATS XML; strip tags so downstream text stays plain.
    let abstract_text = str_or_first(message, "abstract").map(|s| {
        let mut plain = String::with_capacity(s.len());
        let mut in_tag = false;
        for c in s.chars() {
            match c {
                '<' => in_tag = true,
                '>' => in_tag = false,
                _ if !in_tag => plain.push(c),
                _ => {}
            }
        }
        collapse_ws(&plain)
    });

    Some(ApiPaper {
        identifiers: PaperIdentifiers {
            doi: Some(doi.clone()),
            arxiv_id: None,
            isbn: None,
            pmid: None,
        },
        title,
        authors,
        year,
        date,
        venue: str_or_first(message, "container-title"),
        volume: str_field(message, "volume"),
        issue: str_field(message, "issue"),
        pages: str_field(message, "page"),
        publisher: str_or_first(message, "publisher"),
        abstract_text,
        urls: PaperUrls {
            pdf: None,
            html: Some(format!("https://doi.org/{doi}")),
            landing: Some(format!("https://doi.org/{doi}")),
        },
        citation_count: message
            .get("is-referenced-by-count")
            .and_then(|v| v.as_i64()),
        language: str_or_first(message, "language"),
        source: SOURCE,
        raw: None,
    })
}

fn str_or_first(message: &Value, key: &str) -> Option<String> {
    let v = message.get(key)?;
    let s = match v {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => a.first().and_then(|x| x.as_str()).map(String::from),
        _ => None,
    }?;
    let s = s.trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_crossref_work() {
        let message = json!({
            "title": ["Attention Is All You Need"],
            "author": [
                { "given": "Ashish", "family": "Vaswani" },
                { "given": "Noam", "family": "Shazeer" }
            ],
            "issued": { "date-parts": [[2017]] },
            "DOI": "10.48550/arXiv.1706.03762",
            "container-title": ["NeurIPS"],
            "volume": ["30"],
            "page": ["5998-6008"],
            "publisher": ["NeurIPS"],
            "abstract": "<p>The dominant sequence transduction models.</p>"
        });
        let paper = map_work(&message, None).expect("mapped");
        assert_eq!(paper.title, "Attention Is All You Need");
        assert_eq!(
            paper.identifiers.doi.as_deref(),
            Some("10.48550/arXiv.1706.03762")
        );
        assert_eq!(paper.year, Some(2017));
        assert_eq!(paper.date.as_deref(), Some("2017"));
        assert_eq!(paper.venue.as_deref(), Some("NeurIPS"));
        assert_eq!(
            paper.abstract_text.as_deref(),
            Some("The dominant sequence transduction models.")
        );
        assert_eq!(paper.authors, vec!["Ashish Vaswani", "Noam Shazeer"]);
    }

    #[test]
    fn maps_publication_date_precision() {
        let day = json!({
            "title": ["T"], "DOI": "10.1/x",
            "issued": { "date-parts": [[2017, 6, 12]] }
        });
        let paper = map_work(&day, None).expect("mapped");
        assert_eq!(paper.date.as_deref(), Some("2017-06-12"));
        assert_eq!(paper.year, Some(2017));

        // Title search selects print/online instead of `issued`.
        let online = json!({
            "title": ["T"], "DOI": "10.1/x",
            "published-online": { "date-parts": [[2023, 8]] }
        });
        let paper = map_work(&online, None).expect("mapped");
        assert_eq!(paper.date.as_deref(), Some("2023-08"));
        assert_eq!(paper.year, Some(2023));
    }

    #[test]
    fn maps_citation_count() {
        let message = json!({
            "title": ["Attention Is All You Need"],
            "DOI": "10.48550/arXiv.1706.03762",
            "type": "journal-article",
            "container-title": ["NeurIPS"],
            "is-referenced-by-count": 121363
        });
        let paper = map_work(&message, None).expect("mapped");
        assert_eq!(paper.citation_count, Some(121_363));

        let without = json!({
            "title": ["Attention Is All You Need"],
            "DOI": "10.48550/arXiv.1706.03762",
            "type": "journal-article"
        });
        assert_eq!(
            map_work(&without, None).expect("mapped").citation_count,
            None
        );
    }

    #[test]
    fn parses_batch_citation_counts() {
        let payload = json!({
            "message": {
                "items": [
                    { "DOI": "10.1103/PhysRevB.100.014401", "is-referenced-by-count": 73 },
                    { "DOI": "10.1038/s41467-024-00001-x", "is-referenced-by-count": 0 },
                    { "DOI": "10.1000/missing-count" }
                ]
            }
        });
        let map = parse_batch_citation_counts(&payload);
        assert_eq!(map.get("10.1103/physrevb.100.014401"), Some(&73));
        assert_eq!(map.get("10.1038/s41467-024-00001-x"), Some(&0));
        assert_eq!(map.len(), 2);
    }

    #[test]
    fn title_search_includes_mailto_and_optional_author() {
        let bare = title_search_url("Deep Residual Learning", None, 5);
        assert!(bare.contains("mailto=agentero@users.noreply.github.com"));
        assert!(!bare.contains("query.author="));

        let with_author = title_search_url("Deep Residual Learning", Some("He"), 5);
        assert!(with_author.contains("query.author=He"));
        assert!(with_author.contains("mailto=agentero@users.noreply.github.com"));
    }

    #[test]
    fn strips_doi_url_and_scheme_prefixes() {
        assert_eq!(
            strip_doi_url("https://doi.org/10.1109/CVPR.2016.90"),
            "10.1109/CVPR.2016.90"
        );
        assert_eq!(strip_doi_url("DOI: 10.1145/1234.5678"), "10.1145/1234.5678");
    }
}
