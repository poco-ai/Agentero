//! Shared HTTP plumbing for `scholar_api` sources.
//!
//! Centralizes timeout, User-Agent, proxy, request concurrency, and error
//! wrapping so that individual sources only need to build URLs and parse
//! responses.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};

use crate::error::AppError;
use crate::features::scholar_api::ApiError;

/// Rate-limit / cooldown bucket for external scholarly APIs.
///
/// OpenAlex throttles anonymous search queries (`?search=` / `?filter=`)
/// separately from direct entity/DOI lookups (`/works/doi:...`), so they track
/// independent cooldown windows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SourceBucket {
    Crossref,
    OpenAlexSearch,
    OpenAlexDoi,
    Arxiv,
    SemanticScholar,
}

impl SourceBucket {
    fn default_cooldown_secs(self) -> u64 {
        match self {
            Self::Crossref => 20,
            Self::OpenAlexSearch => 45,
            Self::OpenAlexDoi => 30,
            Self::Arxiv => 25,
            Self::SemanticScholar => 45,
        }
    }
}

const MIN_COOLDOWN_SECS: u64 = 10;
const MAX_COOLDOWN_SECS: u64 = 180;
/// Crossref polite pool enforces `3 req / 1s` (`x-rate-limit-limit: 3`,
/// `x-rate-limit-interval: 1s`). Combining a concurrency cap of 2 with 500 ms
/// start spacing stays safely under both Crossref's burst and in-flight limits.
const CROSSREF_CONCURRENCY: usize = 2;
const CROSSREF_MIN_SPACING: Duration = Duration::from_millis(500);
/// Minimum interval between consecutive `export.arxiv.org` requests so bursty
/// citation checks never trigger arXiv's HTTP 503 rate guard.
const ARXIV_MIN_SPACING: Duration = Duration::from_millis(1100);

static CROSSREF_COOLDOWN_UNTIL: AtomicU64 = AtomicU64::new(0);
static OPENALEX_SEARCH_COOLDOWN_UNTIL: AtomicU64 = AtomicU64::new(0);
static OPENALEX_DOI_COOLDOWN_UNTIL: AtomicU64 = AtomicU64::new(0);
static ARXIV_COOLDOWN_UNTIL: AtomicU64 = AtomicU64::new(0);
static S2_COOLDOWN_UNTIL: AtomicU64 = AtomicU64::new(0);

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn cooldown_slot(bucket: SourceBucket) -> &'static AtomicU64 {
    match bucket {
        SourceBucket::Crossref => &CROSSREF_COOLDOWN_UNTIL,
        SourceBucket::OpenAlexSearch => &OPENALEX_SEARCH_COOLDOWN_UNTIL,
        SourceBucket::OpenAlexDoi => &OPENALEX_DOI_COOLDOWN_UNTIL,
        SourceBucket::Arxiv => &ARXIV_COOLDOWN_UNTIL,
        SourceBucket::SemanticScholar => &S2_COOLDOWN_UNTIL,
    }
}

/// Classify a scholarly request URL into its independent rate-limit bucket.
pub fn bucket_for_url(url: &str) -> Option<SourceBucket> {
    if url.starts_with("https://api.crossref.org/") {
        Some(SourceBucket::Crossref)
    } else if url.starts_with("https://api.openalex.org/works/doi:") {
        Some(SourceBucket::OpenAlexDoi)
    } else if url.starts_with("https://api.openalex.org/") {
        Some(SourceBucket::OpenAlexSearch)
    } else if url.starts_with("https://export.arxiv.org/") {
        Some(SourceBucket::Arxiv)
    } else if url.starts_with(S2_API_HOST_PREFIX) {
        Some(SourceBucket::SemanticScholar)
    } else {
        None
    }
}

/// True while `bucket` is inside a recorded 429/503 cooldown window.
pub fn bucket_cooled_down(bucket: SourceBucket) -> bool {
    unix_now_secs() < cooldown_slot(bucket).load(Ordering::Relaxed)
}

/// Seconds remaining in `bucket`'s cooldown window (`0` when ready).
pub fn bucket_cooldown_remaining_secs(bucket: SourceBucket) -> u64 {
    cooldown_slot(bucket)
        .load(Ordering::Relaxed)
        .saturating_sub(unix_now_secs())
}

/// Record a cooldown for `bucket`, honoring an upstream `Retry-After` duration
/// when provided and clamping to a safe window.
pub fn note_bucket_backoff(bucket: SourceBucket, retry_after_secs: Option<u64>) {
    let wait = retry_after_secs
        .unwrap_or_else(|| bucket.default_cooldown_secs())
        .clamp(MIN_COOLDOWN_SECS, MAX_COOLDOWN_SECS);
    let until = unix_now_secs().saturating_add(wait);
    cooldown_slot(bucket).fetch_max(until, Ordering::Relaxed);
}

fn parse_retry_after_secs(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let trimmed = raw.trim();
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(secs);
    }
    if let Ok(secs_f) = trimmed.parse::<f64>() {
        if secs_f.is_finite() && secs_f > 0.0 {
            return Some(secs_f.ceil() as u64);
        }
    }
    None
}

fn crossref_limiter() -> &'static Arc<Semaphore> {
    static LIMITER: OnceLock<Arc<Semaphore>> = OnceLock::new();
    LIMITER.get_or_init(|| Arc::new(Semaphore::new(CROSSREF_CONCURRENCY)))
}

async fn acquire_bucket_permit(bucket: Option<SourceBucket>) -> Option<OwnedSemaphorePermit> {
    if bucket == Some(SourceBucket::Crossref) {
        Some(
            crossref_limiter()
                .clone()
                .acquire_owned()
                .await
                .expect("crossref limiter should not be closed"),
        )
    } else {
        None
    }
}

fn crossref_pacer() -> &'static Mutex<Option<Instant>> {
    static PACER: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    PACER.get_or_init(|| Mutex::new(None))
}

fn arxiv_pacer() -> &'static Mutex<Option<Instant>> {
    static PACER: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    PACER.get_or_init(|| Mutex::new(None))
}

async fn pace_if_needed(bucket: Option<SourceBucket>) {
    let (pacer, spacing) = match bucket {
        Some(SourceBucket::Crossref) => (crossref_pacer(), CROSSREF_MIN_SPACING),
        Some(SourceBucket::Arxiv) => (arxiv_pacer(), ARXIV_MIN_SPACING),
        _ => return,
    };
    let mut last = pacer.lock().await;
    if let Some(prev) = *last {
        let elapsed = prev.elapsed();
        if elapsed < spacing {
            tokio::time::sleep(spacing - elapsed).await;
        }
    }
    *last = Some(Instant::now());
}

/// Default timeout for one metadata HTTP request.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);

/// Default timeout for slower endpoints (PDF URL probes, translation-server import).
pub const LONG_TIMEOUT: Duration = Duration::from_secs(60);

/// Product User-Agent sent by all `scholar_api` clients.
pub const USER_AGENT: &str = concat!(
    "Agentero/",
    env!("CARGO_PKG_VERSION"),
    " (+https://github.com/poco-ai/agentero; mailto:agentero@users.noreply.github.com)"
);

/// Global concurrency limit across all `scholar_api` HTTP calls. High enough
/// that all 6 distinct discovery sources run concurrently without queueing
/// behind a slow host, while per-host pacers/semaphores keep Crossref and
/// arXiv within their polite-pool limits.
const GLOBAL_CONCURRENCY: usize = 8;

/// Semantic Scholar API host that `auth_headers` gates on.
const S2_API_HOST_PREFIX: &str = "https://api.semanticscholar.org/";

/// Optional BYOK credential read from the environment at request time.
/// Empty/whitespace values are ignored so the unauthenticated free tier stays
/// the default.
fn env_credential(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// `x-api-key` header value for Semantic Scholar (free key from
/// semanticscholar.org/product/api; raises the shared-pool rate limit).
/// Pure so the header shape is unit-testable without touching the environment.
fn s2_key_header(key: Option<&str>) -> Option<(&'static str, String)> {
    let key = key?.trim();
    (!key.is_empty()).then(|| ("x-api-key", key.to_string()))
}

/// Extra request headers derived from `url` and BYOK environment variables.
fn auth_headers(url: &str) -> Vec<(&'static str, String)> {
    let mut headers = Vec::new();
    if url.starts_with(S2_API_HOST_PREFIX) {
        if let Some(header) = s2_key_header(env_credential("SEMANTIC_SCHOLAR_API_KEY").as_deref()) {
            headers.push(header);
        }
    }
    headers
}

fn global_limiter() -> &'static Arc<Semaphore> {
    static LIMITER: OnceLock<Arc<Semaphore>> = OnceLock::new();
    LIMITER.get_or_init(|| Arc::new(Semaphore::new(GLOBAL_CONCURRENCY)))
}

async fn acquire_permit() -> OwnedSemaphorePermit {
    global_limiter()
        .clone()
        .acquire_owned()
        .await
        .expect("scholar_api limiter should not be closed")
}

/// Shared HTTP client for scholarly APIs — reuses TCP keep-alive connections
/// and TLS sessions across requests instead of building a fresh client per call.
fn http_client() -> Result<reqwest::Client, ApiError> {
    crate::http::shared_client().map_err(|e| ApiError::Network(e.to_string()))
}

/// Fetch `url` and return the raw response body as text.
///
/// Returns `ApiError::Network` on transport failures and `ApiError::Parse`
/// on non-2xx status codes.
pub async fn get_text(url: &str) -> Result<String, ApiError> {
    get_text_with_timeout(url, DEFAULT_TIMEOUT).await
}

pub async fn get_text_with_timeout(url: &str, timeout: Duration) -> Result<String, ApiError> {
    let bucket = bucket_for_url(url);
    let _bucket_permit = acquire_bucket_permit(bucket).await;
    pace_if_needed(bucket).await;
    let _permit = acquire_permit().await;
    let client = http_client()?;
    let mut request = client
        .get(url)
        .timeout(timeout)
        .header(reqwest::header::USER_AGENT, USER_AGENT);
    for (name, value) in auth_headers(url) {
        request = request.header(name, value);
    }
    let res = request
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    handle_response(res, bucket).await
}

/// Fetch `url` and parse the response as JSON.
pub async fn get_json(url: &str) -> Result<Value, ApiError> {
    get_json_with_timeout(url, DEFAULT_TIMEOUT).await
}

pub async fn get_json_with_timeout(url: &str, timeout: Duration) -> Result<Value, ApiError> {
    let text = get_text_with_timeout(url, timeout).await?;
    serde_json::from_str(&text).map_err(|e| ApiError::Parse(format!("json: {e}")))
}

pub async fn post_text_json_with_timeout(
    url: &str,
    body: String,
    timeout: Duration,
) -> Result<Value, ApiError> {
    let bucket = bucket_for_url(url);
    pace_if_needed(bucket).await;
    let _permit = acquire_permit().await;
    let client = http_client()?;
    let mut request = client
        .post(url)
        .timeout(timeout)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("Content-Type", "text/plain")
        .body(body);
    for (name, value) in auth_headers(url) {
        request = request.header(name, value);
    }
    let res = request
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    let text = handle_response(res, bucket).await?;
    serde_json::from_str(&text).map_err(|e| ApiError::Parse(format!("json: {e}")))
}

pub async fn post_json_with_timeout(
    url: &str,
    body: Value,
    timeout: Duration,
) -> Result<Value, ApiError> {
    let bucket = bucket_for_url(url);
    pace_if_needed(bucket).await;
    let _permit = acquire_permit().await;
    let client = http_client()?;
    let mut request = client
        .post(url)
        .timeout(timeout)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("Content-Type", "application/json")
        .json(&body);
    for (name, value) in auth_headers(url) {
        request = request.header(name, value);
    }
    let res = request
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    let text = handle_response(res, bucket).await?;
    serde_json::from_str(&text).map_err(|e| ApiError::Parse(format!("json: {e}")))
}

async fn handle_response(
    res: reqwest::Response,
    bucket: Option<SourceBucket>,
) -> Result<String, ApiError> {
    let status = res.status();
    let retry_after = parse_retry_after_secs(res.headers());
    // Classify these before reading the body so a truncated 429/404 still
    // keeps its variant.
    if status.as_u16() == 429 {
        if let Some(bucket) = bucket {
            // Crossref's polite-pool window is 1 second (3 req/s): never
            // impose a multi-second global blackout unless Crossref explicitly
            // sends a long Retry-After header.
            if bucket != SourceBucket::Crossref || retry_after.is_some_and(|s| s >= 5) {
                note_bucket_backoff(bucket, retry_after);
            }
        }
        return Err(ApiError::RateLimited);
    }
    if status.as_u16() == 404 {
        return Err(ApiError::NotFound);
    }
    let text = res
        .text()
        .await
        .map_err(|e| ApiError::Network(format!("read body: {e}")))?;
    if !status.is_success() {
        let err = classify_http_error(status, &text);
        if matches!(err, ApiError::Unavailable(_)) {
            if let Some(bucket) = bucket {
                if bucket != SourceBucket::Crossref || retry_after.is_some_and(|s| s >= 5) {
                    note_bucket_backoff(bucket, retry_after);
                }
            }
        }
        return Err(err);
    }
    Ok(text)
}

/// Classify a non-success HTTP response.
///
/// 429 and 404 keep their existing variants. HTTP 503 and a body that carries
/// `error code: 1102` (Cloudflare worker resource limit) become
/// [`ApiError::Unavailable`] so the translator can retry and then degrade
/// instead of failing the import.
pub(crate) fn classify_http_error(status: reqwest::StatusCode, body: &str) -> ApiError {
    if status.as_u16() == 429 {
        return ApiError::RateLimited;
    }
    if status.as_u16() == 404 {
        return ApiError::NotFound;
    }
    let code = upstream_error_code(body);
    let detail: String = body.chars().take(180).collect();
    if status.as_u16() == 503 || code == Some(1102) {
        return ApiError::Unavailable(crate::features::scholar_api::HttpUnavailable {
            status: status.as_u16(),
            code,
            detail,
        });
    }
    ApiError::Network(format!("HTTP {status}: {detail}"))
}

/// `true` for the translator failures we retry: HTTP 503, or error code 1102
/// on any status. Other 5xx and transport errors are not retried here.
pub(crate) fn is_retryable_unavailable(err: &ApiError) -> bool {
    match err {
        ApiError::Unavailable(err) => err.status == 503 || err.code == Some(1102),
        _ => false,
    }
}

/// Cloudflare-style `error code: 1102` marker. The page is often a short HTML
/// document; the code is the stable part.
fn upstream_error_code(body: &str) -> Option<u16> {
    let lower = body.to_ascii_lowercase();
    let rest = lower.split("error code:").nth(1)?;
    let digits: String = rest
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

/// Wrap a cancellation check so callers can short-circuit long-running work.
pub fn check_cancelled(task_id: Option<&str>) -> Result<(), ApiError> {
    if let Some(id) = task_id {
        if crate::cancel::is_cancelled(id) {
            return Err(ApiError::Cancelled);
        }
    }
    Ok(())
}

impl From<AppError> for ApiError {
    fn from(value: AppError) -> Self {
        ApiError::Other(value.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s2_key_header_ignores_missing_or_blank_key() {
        assert_eq!(s2_key_header(None), None);
        assert_eq!(s2_key_header(Some("   ")), None);
    }

    #[test]
    fn s2_key_header_builds_header_from_trimmed_key() {
        assert_eq!(
            s2_key_header(Some(" abcd1234 ")),
            Some(("x-api-key", "abcd1234".to_string()))
        );
    }

    #[test]
    fn classifies_503_with_cloudflare_1102_as_retryable() {
        let body = "<html><body>error code: 1102</body></html>";
        let err = classify_http_error(reqwest::StatusCode::SERVICE_UNAVAILABLE, body);
        assert!(is_retryable_unavailable(&err));
        match err {
            ApiError::Unavailable(err) => {
                assert_eq!(err.status, 503);
                assert_eq!(err.code, Some(1102));
                assert_eq!(
                    err.to_string(),
                    "HTTP 503 Service Unavailable, error code: 1102"
                );
            }
            other => panic!("expected unavailable, got {other}"),
        }
    }

    #[test]
    fn classifies_503_without_a_code_as_retryable() {
        let err = classify_http_error(reqwest::StatusCode::SERVICE_UNAVAILABLE, "upstream down");
        assert!(is_retryable_unavailable(&err));
        match err {
            ApiError::Unavailable(err) => {
                assert_eq!(err.status, 503);
                assert_eq!(err.code, None);
            }
            other => panic!("expected unavailable, got {other}"),
        }
    }

    #[test]
    fn classifies_1102_on_other_statuses_as_retryable() {
        let err = classify_http_error(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            "error code: 1102",
        );
        assert!(is_retryable_unavailable(&err));
        match err {
            ApiError::Unavailable(err) => assert_eq!(err.code, Some(1102)),
            other => panic!("expected unavailable, got {other}"),
        }
    }

    #[test]
    fn leaves_404_429_and_other_5xx_on_their_existing_paths() {
        assert!(matches!(
            classify_http_error(reqwest::StatusCode::NOT_FOUND, "missing"),
            ApiError::NotFound
        ));
        assert!(matches!(
            classify_http_error(reqwest::StatusCode::TOO_MANY_REQUESTS, "slow down"),
            ApiError::RateLimited
        ));
        let err = classify_http_error(reqwest::StatusCode::BAD_GATEWAY, "bad gateway");
        assert!(!is_retryable_unavailable(&err));
        assert!(matches!(err, ApiError::Network(_)));
    }

    #[test]
    fn auth_headers_skips_non_semantic_scholar_urls() {
        // Only Semantic Scholar requests carry a BYOK header; other sources
        // authenticate via query parameters owned by their source modules.
        assert!(auth_headers("https://api.openalex.org/works?search=x").is_empty());
        assert!(
            auth_headers("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi").is_empty()
        );
    }

    #[test]
    fn classifies_source_buckets_and_separates_openalex_search_from_doi() {
        assert_eq!(
            bucket_for_url("https://api.openalex.org/works?search=foo"),
            Some(SourceBucket::OpenAlexSearch)
        );
        assert_eq!(
            bucket_for_url("https://api.openalex.org/works/doi:10.1109/CVPR.2016.90"),
            Some(SourceBucket::OpenAlexDoi)
        );
        assert_eq!(
            bucket_for_url("https://api.crossref.org/works?query.title=foo"),
            Some(SourceBucket::Crossref)
        );
        assert_eq!(
            bucket_for_url("https://export.arxiv.org/api/query?id_list=1706.03762"),
            Some(SourceBucket::Arxiv)
        );
        assert_eq!(
            bucket_for_url("https://api.semanticscholar.org/graph/v1/paper/search/match?query=x"),
            Some(SourceBucket::SemanticScholar)
        );
        assert_eq!(bucket_for_url("https://example.org/"), None);
    }

    #[test]
    fn parses_retry_after_header_seconds() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("38"),
        );
        assert_eq!(parse_retry_after_secs(&headers), Some(38));

        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("12.4"),
        );
        assert_eq!(parse_retry_after_secs(&headers), Some(13));
    }
}
