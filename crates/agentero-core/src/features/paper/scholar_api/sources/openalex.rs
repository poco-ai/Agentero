//! OpenAlex API source.

use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;

use crate::features::paper::date::PublicationDate;
use crate::features::scholar_api::client;
use crate::features::scholar_api::traits::AcademicApi;
use crate::features::scholar_api::{
    ApiCapability, ApiError, ApiPaper, ApiQuery, PaperIdentifiers, PaperUrls,
};

const SOURCE: &str = "openalex";
const API_BASE: &str = "https://api.openalex.org/works";
const MAILTO: &str = "agentero@users.noreply.github.com";

/// Polite-pool contact for OpenAlex requests. `OPENALEX_MAILTO` (a real
/// contact address) overrides the project default so users join the polite
/// pool under their own identity. Pure so the override is unit-testable.
fn mailto(env_override: Option<&str>) -> String {
    env_override
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or(MAILTO)
        .to_string()
}

fn env_mailto() -> String {
    mailto(std::env::var("OPENALEX_MAILTO").ok().as_deref())
}

fn api_key_query_suffix(env_override: Option<&str>) -> String {
    env_override
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(|k| format!("&api_key={}", urlencoding::encode(k)))
        .unwrap_or_default()
}

fn env_api_key_suffix() -> String {
    api_key_query_suffix(std::env::var("OPENALEX_API_KEY").ok().as_deref())
}

/// Keep API keys out of errors and logs. Reqwest includes the full request URL
/// in transport errors; replace only the credential, retaining the other query
/// parameters needed for diagnosis.
fn redact_api_key(message: &str, suffix: &str) -> String {
    if suffix.is_empty() {
        return message.to_string();
    }
    message.replace(suffix.trim_start_matches('&'), "api_key=[redacted]")
}

async fn get_citation_json(url: &str) -> Result<serde_json::Value, ApiError> {
    client::get_json(url).await.map_err(|err| match err {
        ApiError::Network(message) => {
            ApiError::Network(redact_api_key(&message, &env_api_key_suffix()))
        }
        other => other,
    })
}

/// One alternate publication venue listed in OpenAlex's `locations[]` array
/// (for example, an original conference proceedings edition when `primary_location`
/// points to a later journal reprint such as CACM / TPAMI, or vice versa).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenAlexEdition {
    pub venue: String,
    pub source_type: Option<String>,
    pub year_hint: Option<i32>,
    pub landing_url: Option<String>,
    pub pdf_url: Option<String>,
}

/// OpenAlex metadata source.
#[derive(Debug, Clone, Default)]
pub struct OpenAlexApi;

impl OpenAlexApi {
    /// Max DOIs per `/works?filter=doi:...` pipe-separated batch request.
    pub const CITATION_BATCH_MAX: usize = 25;

    /// True when `OPENALEX_API_KEY` is configured in the environment (unlocks
    /// high-throughput search without anonymous shared-IP rate limits).
    pub fn has_api_key() -> bool {
        !env_api_key_suffix().is_empty()
    }

    /// Fetch a work by DOI (zero-cost entity lookup on OpenAlex) along with all
    /// alternate publication venues reported in `locations[]`.
    pub async fn fetch_doi_with_editions(
        &self,
        doi: &str,
    ) -> Result<(ApiPaper, Vec<OpenAlexEdition>), ApiError> {
        let bare = strip_doi_url(doi);
        if bare.is_empty() {
            return Err(ApiError::NotFound);
        }
        let url = format!(
            "{API_BASE}/doi:{}?select=title,display_name,publication_year,doi,authorships,primary_location,locations,best_oa_location,open_access,abstract_inverted_index,biblio,cited_by_count,id&mailto={}{}",
            urlencoding::encode(bare),
            env_mailto(),
            env_api_key_suffix()
        );
        let value = get_citation_json(&url).await?;
        let paper = map_work(&value).ok_or(ApiError::NotFound)?;
        let editions = extract_alt_editions(&value);
        Ok((paper, editions))
    }

    /// Lightweight singleton citation lookup by DOI (free tier on OpenAlex).
    pub async fn fetch_citation_count_by_doi(&self, doi: &str) -> Result<Option<i64>, ApiError> {
        let doi = strip_doi_url(doi);
        if doi.is_empty() {
            return Ok(None);
        }
        let url = format!(
            "{API_BASE}/doi:{}?select=cited_by_count&mailto={}{}",
            urlencoding::encode(doi),
            env_mailto(),
            env_api_key_suffix()
        );
        let value = get_citation_json(&url).await?;
        Ok(value
            .get("cited_by_count")
            .and_then(|v| v.as_i64())
            .filter(|&c| c >= 0))
    }

    /// Batch citation-count lookup by DOI via `/works?filter=doi:a|b|...`.
    /// Returns `lowercase_doi -> cited_by_count`.
    pub async fn batch_citation_counts(
        &self,
        dois: &[String],
    ) -> Result<HashMap<String, i64>, ApiError> {
        if dois.is_empty() {
            return Ok(HashMap::new());
        }
        let filter = dois
            .iter()
            .map(|doi| {
                let bare = strip_doi_url(doi);
                urlencoding::encode(&format!("https://doi.org/{bare}")).into_owned()
            })
            .collect::<Vec<_>>()
            .join("|");
        let per_page = dois.len().max(Self::CITATION_BATCH_MAX);
        let url = format!(
            "{API_BASE}?filter=doi:{filter}&per-page={per_page}&select=doi,cited_by_count&mailto={}{}",
            env_mailto(),
            env_api_key_suffix()
        );
        let value = get_citation_json(&url).await?;
        Ok(parse_batch_citation_counts(&value))
    }
}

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

fn parse_batch_citation_counts(value: &Value) -> HashMap<String, i64> {
    let mut out = HashMap::new();
    let Some(items) = value.get("results").and_then(|v| v.as_array()) else {
        return out;
    };
    for item in items {
        let Some(doi) = item.get("doi").and_then(|v| v.as_str()) else {
            continue;
        };
        let bare = strip_doi_url(doi).to_ascii_lowercase();
        if bare.is_empty() {
            continue;
        }
        let Some(count) = item
            .get("cited_by_count")
            .and_then(|v| v.as_i64())
            .filter(|&c| c >= 0)
        else {
            continue;
        };
        out.insert(bare, count);
    }
    out
}

#[async_trait]
impl AcademicApi for OpenAlexApi {
    fn name(&self) -> &'static str {
        SOURCE
    }

    fn capabilities(&self) -> ApiCapability {
        ApiCapability::SEARCH_BY_TITLE
            | ApiCapability::FETCH_BY_DOI
            | ApiCapability::PROVIDE_CITATION_COUNT
            | ApiCapability::PROVIDE_VENUE
    }

    fn priority(&self) -> i32 {
        80
    }

    async fn fetch(&self, query: &ApiQuery) -> Result<Vec<ApiPaper>, ApiError> {
        match query {
            ApiQuery::Title(title) => search_by_title(title, 5).await,
            ApiQuery::Doi(doi) => fetch_by_doi(doi).await.map(|p| vec![p]),
            _ => Err(ApiError::UnsupportedQuery(query.clone())),
        }
    }
}

async fn fetch_by_doi(doi: &str) -> Result<ApiPaper, ApiError> {
    let bare = strip_doi_url(doi);
    if bare.is_empty() {
        return Err(ApiError::NotFound);
    }
    let url = format!(
        "{API_BASE}/doi:{}?select=title,display_name,publication_year,doi,authorships,primary_location,locations,best_oa_location,open_access,abstract_inverted_index,biblio,cited_by_count,id&mailto={}{}",
        urlencoding::encode(bare),
        env_mailto(),
        env_api_key_suffix()
    );
    let value = get_citation_json(&url).await?;
    map_work(&value).ok_or(ApiError::NotFound)
}

async fn search_by_title(title: &str, limit: usize) -> Result<Vec<ApiPaper>, ApiError> {
    let url = format!(
        "{API_BASE}?search={}&per_page={}&select=title,display_name,publication_year,doi,authorships,primary_location,locations,best_oa_location,open_access,abstract_inverted_index,biblio,cited_by_count,id&mailto={}{}",
        urlencoding::encode(title),
        limit,
        env_mailto(),
        env_api_key_suffix()
    );
    let value = get_citation_json(&url).await?;
    let Some(items) = value.get("results").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for item in items {
        if let Some(paper) = map_work(item) {
            out.push(paper);
        }
    }
    Ok(out)
}

fn is_repository_location(loc: &Value) -> bool {
    loc.pointer("/source/type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("repository"))
}

/// Clean noisy OpenAlex venue labels such as
/// `"IEEE Computer Society Conference on CVPR/Proceedings - IEEE Computer Society Conference on CVPR/Proceedings"`
/// and reject raw URL strings occasionally stored in `raw_source_name`.
pub(crate) fn clean_venue_name(raw: &str) -> Option<String> {
    let mut text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    for sep in [" - ", " / "] {
        if let Some((left, right)) = text.split_once(sep) {
            let l = left.trim();
            let r = right.trim();
            if !l.is_empty() && l.eq_ignore_ascii_case(r) {
                text = l.to_string();
                break;
            }
        }
    }
    if text.len() > "/proceedings".len()
        && text[text.len() - "/proceedings".len()..].eq_ignore_ascii_case("/proceedings")
    {
        text = text[..text.len() - "/proceedings".len()].trim().to_string();
    }
    (!text.is_empty()).then_some(text)
}

fn location_venue_name(loc: &Value) -> Option<String> {
    loc.pointer("/source/display_name")
        .or_else(|| loc.get("raw_source_name"))
        .and_then(Value::as_str)
        .and_then(clean_venue_name)
}

fn extract_year_hint_from_text(text: &str) -> Option<i32> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        if bytes[i..i + 4].iter().all(u8::is_ascii_digit) {
            let prev_digit = i > 0 && bytes[i - 1].is_ascii_digit();
            let next_digit = i + 4 < bytes.len() && bytes[i + 4].is_ascii_digit();
            if !prev_digit && !next_digit {
                if let Ok(year) = text[i..i + 4].parse::<i32>() {
                    if (1950..=2035).contains(&year) {
                        return Some(year);
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn extract_alt_editions(work: &Value) -> Vec<OpenAlexEdition> {
    let Some(locations) = work.get("locations").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for loc in locations {
        if is_repository_location(loc) {
            continue;
        }
        let Some(venue) = location_venue_name(loc) else {
            continue;
        };
        let source_type = loc
            .pointer("/source/type")
            .and_then(Value::as_str)
            .map(String::from);
        let landing_url = loc
            .get("landing_page_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let pdf_url = loc
            .get("pdf_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let year_hint = loc
            .get("raw_source_name")
            .and_then(Value::as_str)
            .and_then(extract_year_hint_from_text)
            .or_else(|| landing_url.as_deref().and_then(extract_year_hint_from_text));
        out.push(OpenAlexEdition {
            venue,
            source_type,
            year_hint,
            landing_url,
            pdf_url,
        });
    }
    out
}

fn map_work(work: &Value) -> Option<ApiPaper> {
    let title = work
        .get("display_name")
        .or_else(|| work.get("title"))
        .and_then(|v| v.as_str())?
        .to_string();

    let authors: Vec<String> = work
        .get("authorships")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    a.get("author")
                        .and_then(|auth| auth.get("display_name"))
                        .and_then(|v| v.as_str())
                })
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    let raw_year = work
        .get("publication_year")
        .and_then(|v| v.as_i64())
        .map(|y| y as i32);
    let raw_date = work
        .get("publication_date")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let parsed_date = PublicationDate::from_fields(raw_date, raw_year);
    let year = parsed_date.map(PublicationDate::year).or(raw_year);
    let date = parsed_date
        .map(PublicationDate::canonical)
        .or_else(|| raw_date.map(String::from));

    let doi = work
        .get("doi")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_start_matches("https://doi.org/").to_string());

    let primary_is_repo = work
        .get("primary_location")
        .is_some_and(is_repository_location);
    let formal_from_locations = work
        .get("locations")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .filter(|loc| !is_repository_location(loc))
                .find_map(location_venue_name)
        });
    let primary_venue = work
        .pointer("/primary_location/source/display_name")
        .and_then(|v| v.as_str())
        .and_then(clean_venue_name);
    let venue = if primary_is_repo {
        formal_from_locations.or(primary_venue)
    } else {
        primary_venue.or(formal_from_locations)
    }
    .or_else(|| {
        work.pointer("/biblio/venue")
            .and_then(|v| v.as_str())
            .and_then(clean_venue_name)
    });

    let volume = work
        .pointer("/biblio/volume")
        .and_then(|v| v.as_str())
        .map(String::from);
    let issue = work
        .pointer("/biblio/issue")
        .and_then(|v| v.as_str())
        .map(String::from);
    let pages = work.get("biblio").and_then(pages_from_biblio);

    // URLs: OpenAlex names the best open-access location and the primary
    // landing page; both feed the import metadata (pdf_url candidates) and
    // the search candidates' link field (#1401: OpenAlex hits used to carry
    // no URL at all).
    let best_oa = work.get("best_oa_location");
    let pdf_url = best_oa
        .and_then(|l| l.get("pdf_url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            work.pointer("/open_access/oa_url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(String::from);
    let landing_url = work
        .pointer("/primary_location/landing_page_url")
        .or_else(|| best_oa.and_then(|l| l.get("landing_page_url")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let location_arxiv_id = work
        .get("locations")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find_map(|loc| {
                loc.get("landing_page_url")
                    .and_then(Value::as_str)
                    .and_then(arxiv_id_from_text)
                    .or_else(|| {
                        loc.get("pdf_url")
                            .and_then(Value::as_str)
                            .and_then(arxiv_id_from_text)
                    })
            })
        });
    let arxiv_id = doi
        .as_deref()
        .and_then(arxiv_id_from_text)
        .or_else(|| landing_url.as_deref().and_then(arxiv_id_from_text))
        .or_else(|| pdf_url.as_deref().and_then(arxiv_id_from_text))
        .or(location_arxiv_id);
    let pdf_url = pdf_url.or_else(|| {
        arxiv_id
            .as_deref()
            .map(|id| format!("https://arxiv.org/pdf/{id}"))
    });
    let abstract_text = work
        .get("abstract_inverted_index")
        .and_then(|v| v.as_object())
        .map(rebuild_inverted_abstract);

    Some(ApiPaper {
        identifiers: PaperIdentifiers {
            doi,
            arxiv_id,
            isbn: None,
            pmid: None,
        },
        title,
        authors,
        year,
        date,
        venue,
        volume,
        issue,
        pages,
        publisher: None,
        abstract_text,
        language: None,
        urls: PaperUrls {
            pdf: pdf_url,
            html: None,
            landing: landing_url,
        },
        citation_count: work.get("cited_by_count").and_then(|v| v.as_i64()),
        source: SOURCE,
        raw: None,
    })
}

/// Rebuild the plain-text abstract from OpenAlex's inverted index
/// (`word -> [positions]`). Pure so the reconstruction is unit-testable.
fn rebuild_inverted_abstract(index: &serde_json::Map<String, Value>) -> String {
    let mut words: Vec<(usize, &str)> = Vec::new();
    for (word, positions) in index {
        let Some(list) = positions.as_array() else {
            continue;
        };
        for position in list {
            if let Some(pos) = position.as_u64() {
                words.push((pos as usize, word.as_str()));
            }
        }
    }
    words.sort_by_key(|(pos, _)| *pos);
    words
        .into_iter()
        .map(|(_, word)| word)
        .collect::<Vec<_>>()
        .join(" ")
}

fn pages_from_biblio(biblio: &Value) -> Option<String> {
    let first = biblio.get("first_page").and_then(|v| v.as_str())?;
    let last = biblio.get("last_page").and_then(|v| v.as_str());
    match last {
        Some(last) if !last.is_empty() && last != first => Some(format!("{first}--{last}")),
        _ => Some(first.to_string()),
    }
}

/// Extract a bare arXiv identifier from an arXiv DataCite DOI
/// (`10.48550/arXiv.1706.03762`) or an `arxiv.org/abs|pdf/…` URL.
fn arxiv_id_from_text(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for marker in ["10.48550/arxiv.", "arxiv.org/abs/", "arxiv.org/pdf/"] {
        if let Some(pos) = lower.find(marker) {
            let tail = &text[pos + marker.len()..];
            let token: String = tail
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '-'))
                .collect();
            let trimmed = token.trim_end_matches(".pdf");
            let bare = crate::features::scholar_api::identifiers::strip_arxiv_version(trimmed);
            if bare.len() >= 7 {
                return Some(bare);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mailto_falls_back_to_project_default() {
        assert_eq!(mailto(None), "agentero@users.noreply.github.com");
        assert_eq!(mailto(Some("  ")), "agentero@users.noreply.github.com");
    }

    #[test]
    fn mailto_prefers_env_override() {
        assert_eq!(mailto(Some(" me@example.org ")), "me@example.org");
    }

    #[test]
    fn network_errors_do_not_leak_openalex_api_keys() {
        let suffix = api_key_query_suffix(Some("test secret/123"));
        let message = format!(
            "error sending request for url ({API_BASE}/doi:10.1/x?select=cited_by_count&mailto=me@example.org{suffix})"
        );
        let redacted = redact_api_key(&message, &suffix);
        assert!(!redacted.contains("test%20secret%2F123"), "{redacted}");
        assert!(redacted.contains("api_key=[redacted]"), "{redacted}");
        assert!(redacted.contains("select=cited_by_count"), "{redacted}");
        assert!(redacted.contains("mailto=me@example.org"), "{redacted}");
        assert_eq!(redact_api_key(&message, ""), message);
    }

    #[test]
    fn maps_openalex_work() {
        let work = json!({
            "display_name": "Attention Is All You Need",
            "publication_year": 2017,
            "doi": "https://doi.org/10.48550/arXiv.1706.03762",
            "authorships": [
                { "author": { "display_name": "Ashish Vaswani" } }
            ],
            "primary_location": {
                "source": { "display_name": "Neural Information Processing Systems" },
                "landing_page_url": "https://proceedings.neurips.cc/paper/7181"
            },
            "biblio": {
                "volume": "30",
                "first_page": "5998",
                "last_page": "6008"
            }
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(paper.title, "Attention Is All You Need");
        assert_eq!(paper.year, Some(2017));
        assert_eq!(
            paper.venue.as_deref(),
            Some("Neural Information Processing Systems")
        );
        assert_eq!(paper.pages.as_deref(), Some("5998--6008"));
        assert_eq!(
            paper.urls.landing.as_deref(),
            Some("https://proceedings.neurips.cc/paper/7181")
        );
    }

    #[test]
    fn maps_openalex_oa_urls() {
        // best_oa_location.pdf_url wins; open_access.oa_url is the fallback.
        let work = json!({
            "display_name": "A paper",
            "best_oa_location": {
                "pdf_url": "https://example.org/paper.pdf",
                "landing_page_url": "https://example.org/paper"
            },
            "open_access": { "is_oa": true, "oa_url": "https://example.org/fallback.pdf" }
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(
            paper.urls.pdf.as_deref(),
            Some("https://example.org/paper.pdf")
        );
        assert_eq!(
            paper.urls.landing.as_deref(),
            Some("https://example.org/paper")
        );

        // No best_oa_location: fall back to open_access.oa_url.
        let work = json!({
            "display_name": "A paper",
            "open_access": { "is_oa": true, "oa_url": " https://example.org/fallback.pdf " }
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(
            paper.urls.pdf.as_deref(),
            Some("https://example.org/fallback.pdf")
        );

        // Blank strings never become candidates.
        let work = json!({
            "display_name": "A paper",
            "best_oa_location": { "pdf_url": " " },
            "open_access": { "oa_url": null }
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(paper.urls.pdf, None);
    }

    #[test]
    fn rebuilds_inverted_abstract() {
        let index = json!({
            "the": [0, 6],
            "dominant": [1],
            "sequence": [2],
            "transduction": [3],
            "models": [4],
            "are": [5]
        });
        let object = index.as_object().expect("object");
        let text = rebuild_inverted_abstract(object);
        assert_eq!(text, "the dominant sequence transduction models are the");
    }

    #[test]
    fn maps_citation_count() {
        let work = json!({
            "id": "https://openalex.org/W2741809807",
            "display_name": "Attention Is All You Need",
            "publication_year": 2017,
            "doi": "https://doi.org/10.48550/arXiv.1706.03762",
            "cited_by_count": 121363
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(paper.citation_count, Some(121_363));

        let without = json!({
            "id": "https://openalex.org/W2741809807",
            "display_name": "Attention Is All You Need"
        });
        assert_eq!(map_work(&without).expect("mapped").citation_count, None);
    }

    #[test]
    fn parses_batch_citation_counts() {
        let payload = json!({
            "results": [
                { "doi": "https://doi.org/10.1103/PhysRevB.100.014401", "cited_by_count": 88 },
                { "doi": "https://doi.org/10.48550/arXiv.1706.03762", "cited_by_count": 120000 },
                { "doi": null, "cited_by_count": 5 }
            ]
        });
        let map = parse_batch_citation_counts(&payload);
        assert_eq!(map.get("10.1103/physrevb.100.014401"), Some(&88));
        assert_eq!(map.get("10.48550/arxiv.1706.03762"), Some(&120_000));
        assert_eq!(map.len(), 2);
    }

    #[test]
    fn maps_formal_venue_and_arxiv_id_from_locations() {
        let work = json!({
            "display_name": "Deep Residual Learning for Image Recognition",
            "publication_year": 2016,
            "doi": "https://doi.org/10.1109/CVPR.2016.90",
            "primary_location": {
                "source": { "display_name": "arXiv", "type": "repository" },
                "landing_page_url": "https://arxiv.org/abs/1512.03385"
            },
            "locations": [
                {
                    "source": { "display_name": "arXiv", "type": "repository" },
                    "landing_page_url": "https://arxiv.org/abs/1512.03385"
                },
                {
                    "source": { "display_name": "IEEE Conference on Computer Vision and Pattern Recognition", "type": "conference" },
                    "raw_source_name": "CVPR 2016",
                    "landing_page_url": "https://openaccess.thecvf.com/content_cvpr_2016/html/He.html"
                }
            ]
        });
        let paper = map_work(&work).expect("mapped");
        assert_eq!(
            paper.venue.as_deref(),
            Some("IEEE Conference on Computer Vision and Pattern Recognition")
        );
        assert_eq!(paper.identifiers.arxiv_id.as_deref(), Some("1512.03385"));
        let editions = extract_alt_editions(&work);
        assert_eq!(editions.len(), 1);
        assert_eq!(editions[0].year_hint, Some(2016));
    }

    #[test]
    fn cleans_duplicated_proceedings_and_url_venues() {
        assert_eq!(
            clean_venue_name(
                "IEEE Computer Society Conference on Computer Vision and Pattern Recognition/Proceedings - IEEE Computer Society Conference on Computer Vision and Pattern Recognition/Proceedings"
            )
            .as_deref(),
            Some("IEEE Computer Society Conference on Computer Vision and Pattern Recognition")
        );
        assert_eq!(
            clean_venue_name("http://www.cs.toronto.edu/~hinton/absps/imagenet.pdf"),
            None
        );
        assert_eq!(clean_venue_name("NAACL-HLT").as_deref(), Some("NAACL-HLT"));
    }
}
