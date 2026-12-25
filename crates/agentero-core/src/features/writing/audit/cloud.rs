//! Optional cloud batch citation proxy client (`POST /api/public/citations/resolve`).
//!
//! Privacy guarantee: only minimal bibliography lookup fields (`doi`,
//! `arxivId`, `title`, `firstAuthor`, `year`, `venue`) are sent — never
//! manuscript prose or local file paths.
//!
//! Fail-open guarantee: any timeout, network failure, non-2xx status (including
//! 404 before backend deployment or 429 rate-limit), or invalid payload simply
//! omits those items so `check.rs` falls back seamlessly to local direct
//! scholarly lookups.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};

use crate::features::paper::scholar_api::sources::openalex::{clean_venue_name, OpenAlexEdition};
use crate::features::paper::scholar_api::{ApiPaper, PaperIdentifiers, PaperUrls};

/// Production cloud citation proxy endpoint on `api.agentero.app`.
pub const DEFAULT_CLOUD_ENDPOINT: &str = "https://api.agentero.app/api/public/citations/resolve";

/// Env var overriding the cloud citation proxy URL (set to `"off"` / `"disabled"`
/// to force local-only direct lookups).
pub const CLOUD_ENDPOINT_ENV: &str = "AGENTERO_CITATION_API_URL";

/// Items per cloud batch request (kept <=10 so every Cloudflare Worker
/// invocation stays comfortably below subrequest limits even on cold cache).
const CLOUD_BATCH_SIZE: usize = 10;

/// Maximum concurrent cloud batch requests per audit run.
const CLOUD_BATCH_CONCURRENCY: usize = 3;

/// Per-batch HTTP timeout before failing open to local resolution.
const CLOUD_BATCH_TIMEOUT: Duration = Duration::from_secs(20);

const USER_AGENT: &str = "Agentero/1.0 (https://agentero.app)";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloudMatchBasis {
    Doi,
    Arxiv,
    Title,
}

#[derive(Debug, Clone)]
pub(crate) struct CloudResolvedCandidate {
    pub paper: ApiPaper,
    pub source: &'static str,
    pub editions: Vec<OpenAlexEdition>,
}

#[derive(Debug, Clone)]
pub(crate) struct CloudItemResponse {
    #[allow(dead_code)]
    pub cached: bool,
    pub match_basis: Option<CloudMatchBasis>,
    pub candidates: Vec<CloudResolvedCandidate>,
    pub checked: Vec<&'static str>,
    pub throttled: Vec<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloudResolveRequestItem {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
}

#[derive(Debug, Serialize)]
struct CloudResolveRequestBody<'a> {
    items: &'a [CloudResolveRequestItem],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudApiEnvelope {
    #[serde(default)]
    ok: bool,
    data: Option<CloudResolveData>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudResolveData {
    #[serde(default)]
    results: Vec<CloudResolveResultWire>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudResolveResultWire {
    id: String,
    #[serde(default)]
    cached: bool,
    match_basis: Option<String>,
    #[serde(default)]
    candidates: Vec<CloudCandidateWire>,
    #[serde(default)]
    checked: Vec<String>,
    #[serde(default)]
    throttled: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudEditionWire {
    venue: String,
    source_type: Option<String>,
    year_hint: Option<i32>,
    landing_url: Option<String>,
    pdf_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudCandidateWire {
    title: String,
    #[serde(default)]
    authors: Vec<String>,
    year: Option<i32>,
    venue: Option<String>,
    doi: Option<String>,
    arxiv_id: Option<String>,
    pdf_url: Option<String>,
    source: String,
    #[serde(default)]
    editions: Vec<CloudEditionWire>,
}

/// Resolve the configured cloud proxy endpoint, returning `None` when disabled.
pub(crate) fn resolve_endpoint(env_override: Option<&str>) -> Option<String> {
    match env_override.map(str::trim).filter(|s| !s.is_empty()) {
        None => Some(DEFAULT_CLOUD_ENDPOINT.to_string()),
        Some(val)
            if val.eq_ignore_ascii_case("off")
                || val.eq_ignore_ascii_case("false")
                || val.eq_ignore_ascii_case("disabled")
                || val == "0" =>
        {
            None
        }
        Some(val) => Some(val.to_string()),
    }
}

fn env_endpoint() -> Option<String> {
    resolve_endpoint(std::env::var(CLOUD_ENDPOINT_ENV).ok().as_deref())
}

fn map_source(raw: &str) -> Option<&'static str> {
    match raw {
        "openalex" => Some("openalex"),
        "crossref" => Some("crossref"),
        "arxiv" => Some("arxiv"),
        "s2" => Some("s2"),
        _ => None,
    }
}

fn map_basis(raw: Option<&str>) -> Option<CloudMatchBasis> {
    match raw {
        Some("doi") => Some(CloudMatchBasis::Doi),
        Some("arxiv") => Some(CloudMatchBasis::Arxiv),
        Some("title") => Some(CloudMatchBasis::Title),
        _ => None,
    }
}

fn parse_cloud_response(body: &str) -> Option<HashMap<String, CloudItemResponse>> {
    let envelope: CloudApiEnvelope = serde_json::from_str(body).ok()?;
    if !envelope.ok {
        return None;
    }
    let data = envelope.data?;
    let mut out = HashMap::with_capacity(data.results.len());
    for row in data.results {
        let mut candidates = Vec::with_capacity(row.candidates.len());
        for cand in row.candidates {
            let Some(source) = map_source(&cand.source) else {
                continue;
            };
            let title = cand.title.trim().to_string();
            if title.is_empty() {
                continue;
            }
            let paper = ApiPaper {
                identifiers: PaperIdentifiers {
                    doi: cand.doi.filter(|s| !s.trim().is_empty()),
                    arxiv_id: cand.arxiv_id.filter(|s| !s.trim().is_empty()),
                    isbn: None,
                    pmid: None,
                },
                title,
                authors: cand.authors,
                year: cand.year,
                date: cand.year.map(|y| y.to_string()),
                venue: cand.venue.as_deref().and_then(clean_venue_name),
                volume: None,
                issue: None,
                pages: None,
                publisher: None,
                abstract_text: None,
                urls: PaperUrls {
                    pdf: cand.pdf_url.filter(|s| !s.trim().is_empty()),
                    html: None,
                    landing: None,
                },
                citation_count: None,
                language: None,
                source,
                raw: None,
            };
            let editions = cand
                .editions
                .into_iter()
                .filter_map(|ed| {
                    let venue = clean_venue_name(&ed.venue)?;
                    Some(OpenAlexEdition {
                        venue,
                        source_type: ed.source_type,
                        year_hint: ed.year_hint,
                        landing_url: ed.landing_url,
                        pdf_url: ed.pdf_url,
                    })
                })
                .collect();
            candidates.push(CloudResolvedCandidate {
                paper,
                source,
                editions,
            });
        }
        let checked = row
            .checked
            .iter()
            .filter_map(|s| map_source(s))
            .collect::<Vec<_>>();
        let throttled = row
            .throttled
            .iter()
            .filter_map(|s| map_source(s))
            .collect::<Vec<_>>();
        out.insert(
            row.id,
            CloudItemResponse {
                cached: row.cached,
                match_basis: map_basis(row.match_basis.as_deref()),
                candidates,
                checked,
                throttled,
            },
        );
    }
    Some(out)
}

fn truncate_field(raw: &str, max_chars: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(max_chars).collect())
}

/// Build minimal privacy-safe request items for the subset of citations that
/// should be resolved through the cloud proxy.
pub(crate) fn build_request_items<F>(
    citations: &[super::Citation],
    targets: &HashSet<String>,
    should_skip: F,
    title_fallback: impl Fn(&super::Citation) -> Option<String>,
) -> Vec<CloudResolveRequestItem>
where
    F: Fn(&super::Citation) -> bool,
{
    let mut items = Vec::new();
    for citation in citations {
        if !targets.contains(&citation.id) || should_skip(citation) {
            continue;
        }
        let m = &citation.metadata;
        let doi = m.doi.as_deref().and_then(|s| truncate_field(s, 256));
        let arxiv_id = m.arxiv_id.as_deref().and_then(|s| truncate_field(s, 64));
        let title = m
            .title
            .as_deref()
            .and_then(|s| truncate_field(s, 500))
            .or_else(|| {
                title_fallback(citation)
                    .as_deref()
                    .and_then(|s| truncate_field(s, 500))
            });
        if doi.is_none() && arxiv_id.is_none() && title.is_none() {
            continue;
        }
        let first_author = m.authors.first().and_then(|a| truncate_field(a, 120));
        let year = m.year.filter(|y| (1800..=2100).contains(y));
        let venue = m.venue.as_deref().and_then(|s| truncate_field(s, 300));
        items.push(CloudResolveRequestItem {
            id: citation.id.clone(),
            doi,
            arxiv_id,
            title,
            first_author,
            year,
            venue,
        });
    }
    items
}

/// Query the cloud citation proxy in bounded chunks. Never fails the audit:
/// transport errors, non-2xx responses, or timeouts simply return partial/empty
/// maps so callers fall back transparently to local resolution.
pub(crate) async fn resolve_batch(
    items: Vec<CloudResolveRequestItem>,
    cancelled: &Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> HashMap<String, CloudItemResponse> {
    if items.is_empty() {
        return HashMap::new();
    }
    let Some(endpoint) = env_endpoint() else {
        return HashMap::new();
    };
    let Ok(client) = crate::http::shared_client() else {
        return HashMap::new();
    };

    let chunks: Vec<Vec<CloudResolveRequestItem>> = items
        .chunks(CLOUD_BATCH_SIZE)
        .map(|slice| slice.to_vec())
        .collect();
    let cloud_down = Arc::new(AtomicBool::new(false));

    let chunk_maps: Vec<HashMap<String, CloudItemResponse>> = stream::iter(chunks)
        .map(|chunk| {
            let endpoint = endpoint.clone();
            let client = client.clone();
            let cancelled = cancelled.clone();
            let cloud_down = cloud_down.clone();
            async move {
                if cloud_down.load(Ordering::Relaxed) || cancelled.as_ref().is_some_and(|f| f()) {
                    return HashMap::new();
                }
                let body = CloudResolveRequestBody { items: &chunk };
                let resp = match client
                    .post(&endpoint)
                    .header(reqwest::header::USER_AGENT, USER_AGENT)
                    .header(reqwest::header::ACCEPT, "application/json")
                    .timeout(CLOUD_BATCH_TIMEOUT)
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(err) => {
                        log::debug!(
                            "cloud citation proxy unreachable ({err}); falling back to local resolution"
                        );
                        cloud_down.store(true, Ordering::Relaxed);
                        return HashMap::new();
                    }
                };

                let status = resp.status();
                if !status.is_success() {
                    log::debug!(
                        "cloud citation proxy returned HTTP {}; falling back to local resolution",
                        status.as_u16()
                    );
                    if status.as_u16() == 404 || status.as_u16() == 429 || status.is_server_error()
                    {
                        cloud_down.store(true, Ordering::Relaxed);
                    }
                    return HashMap::new();
                }

                let Ok(text) = resp.text().await else {
                    return HashMap::new();
                };
                parse_cloud_response(&text).unwrap_or_default()
            }
        })
        .buffer_unordered(CLOUD_BATCH_CONCURRENCY)
        .collect()
        .await;

    let mut merged = HashMap::with_capacity(items.len());
    for map in chunk_maps {
        merged.extend(map);
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_override_supports_default_custom_and_disable() {
        assert_eq!(
            resolve_endpoint(None).as_deref(),
            Some(DEFAULT_CLOUD_ENDPOINT)
        );
        assert_eq!(
            resolve_endpoint(Some("  ")).as_deref(),
            Some(DEFAULT_CLOUD_ENDPOINT)
        );
        assert_eq!(resolve_endpoint(Some("off")), None);
        assert_eq!(resolve_endpoint(Some("DISABLED")), None);
        assert_eq!(resolve_endpoint(Some("0")), None);
        assert_eq!(
            resolve_endpoint(Some("http://127.0.0.1:8787/api/public/citations/resolve")).as_deref(),
            Some("http://127.0.0.1:8787/api/public/citations/resolve")
        );
    }

    #[test]
    fn parses_cloud_envelope_with_editions() {
        let json = r#"{
            "ok": true,
            "data": {
                "results": [
                    {
                        "id": "krizhevsky2012",
                        "cached": true,
                        "matchBasis": "title",
                        "checked": ["openalex"],
                        "throttled": [],
                        "candidates": [
                            {
                                "title": "ImageNet Classification with Deep Convolutional Neural Networks",
                                "authors": ["Alex Krizhevsky", "Ilya Sutskever"],
                                "year": 2017,
                                "venue": "Communications of the ACM",
                                "doi": "10.1145/3065386",
                                "arxivId": "1202.2745",
                                "pdfUrl": "https://proceedings.neurips.cc/paper.pdf",
                                "source": "openalex",
                                "editions": [
                                    {
                                        "venue": "Advances in Neural Information Processing Systems",
                                        "sourceType": "conference",
                                        "yearHint": 2012,
                                        "landingUrl": "https://proceedings.neurips.cc/paper/2012"
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        }"#;
        let parsed = parse_cloud_response(json).expect("valid cloud response");
        let item = parsed.get("krizhevsky2012").expect("entry present");
        assert!(item.cached);
        assert_eq!(item.match_basis, Some(CloudMatchBasis::Title));
        assert_eq!(item.checked, vec!["openalex"]);
        assert_eq!(item.candidates.len(), 1);
        assert_eq!(item.candidates[0].source, "openalex");
        assert_eq!(
            item.candidates[0].paper.identifiers.doi.as_deref(),
            Some("10.1145/3065386")
        );
        assert_eq!(item.candidates[0].editions.len(), 1);
        assert_eq!(item.candidates[0].editions[0].year_hint, Some(2012));
    }

    #[test]
    fn rejects_error_or_malformed_envelopes() {
        assert!(parse_cloud_response(r#"{"ok":false,"error":{"code":"RATE_LIMITED"}}"#).is_none());
        assert!(parse_cloud_response("not json").is_none());
    }
}
