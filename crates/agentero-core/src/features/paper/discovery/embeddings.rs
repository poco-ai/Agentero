//! Minimal OpenAI-compatible embeddings client shared by discovery ranking
//! and the desktop arXiv recommendation.
//!
//! Only the transport + vector math live here; caching (the catalog
//! `embed_cache`) stays with its callers.

use std::collections::HashSet;
use std::error::Error as StdError;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::error::AppError;

/// Default timeout for one embeddings request.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
/// Inputs per `/embeddings` call. Qwen text-embedding caps a request at 20
/// inputs; other compatible providers differ, so keep the default at the cap
/// and let `embed_batch` halve-and-retry when a provider is stricter.
pub const EMBED_BATCH: usize = 20;
/// Cap on `/models` response size to avoid unbounded memory usage.
const MAX_MODELS_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// Cap on model ids returned to the UI.
const MAX_RETURNED_MODELS: usize = 500;
/// Max characters retained in formatted HTTP/transport error details.
const MAX_ERROR_MESSAGE_CHARS: usize = 320;

/// An OpenAI-compatible embeddings endpoint.
#[derive(Debug, Clone)]
pub struct EmbeddingConfig {
    /// Base URL (`https://host/v1` or `https://host`) or the full `/embeddings` URL.
    pub base_url: String,
    /// Optional bearer token.
    pub api_key: Option<String>,
    pub model: String,
}

/// Models discovered from an OpenAI-compatible `/models` endpoint.
#[derive(Debug, Clone)]
pub struct DiscoveredModels {
    /// Resolved `/models` URL that answered.
    pub endpoint: String,
    /// Deduplicated model ids, with embedding-like models sorted first.
    pub models: Vec<String>,
}

/// True when a path segment looks like an API version marker (`v1`, `v4`,
/// `v1.0`, `v1beta`, `v1beta1`, `v2alpha`, `v1rc1`, `v2preview`).
fn is_api_version_segment(seg: &str) -> bool {
    let lower = seg.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix('v') else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_digit() {
        return false;
    }
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let dot_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == dot_start {
            return false;
        }
    }
    let suffix = &rest[i..];
    if suffix.is_empty() {
        return true;
    }
    for tag in ["alpha", "beta", "rc", "preview"] {
        if let Some(after) = suffix.strip_prefix(tag) {
            return after.bytes().all(|b| b.is_ascii_digit());
        }
    }
    false
}

fn format_url_with_path(parsed: &url::Url, base_path: &str, suffix: &str) -> String {
    let mut next = parsed.clone();
    let base_path = base_path.trim_end_matches('/');
    next.set_path(&format!("{base_path}{suffix}"));
    next.to_string()
}

fn endpoint_candidates(base_url: &str, suffix: &str, strip_embeddings: bool) -> Vec<String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Vec::new();
    }
    let lower = base.to_ascii_lowercase();
    let is_http = lower.starts_with("http://") || lower.starts_with("https://");
    let Ok(parsed) = url::Url::parse(base) else {
        if lower.ends_with(suffix) {
            return vec![base.to_string()];
        }
        return vec![format!("{base}{suffix}")];
    };
    if !is_http {
        if lower.ends_with(suffix) {
            return vec![base.to_string()];
        }
        return vec![format!("{base}{suffix}")];
    }

    let trimmed_path = parsed.path().trim_end_matches('/');
    let lower_path = trimmed_path.to_ascii_lowercase();
    if lower_path.ends_with(suffix) {
        let exact_path = if trimmed_path.is_empty() {
            "/".to_string()
        } else {
            trimmed_path.to_string()
        };
        let mut exact = parsed;
        exact.set_path(&exact_path);
        return vec![exact.to_string()];
    }

    let (effective_path, stripped) = if strip_embeddings && lower_path.ends_with("/embeddings") {
        (
            &trimmed_path[..trimmed_path.len() - "/embeddings".len()],
            true,
        )
    } else {
        (trimmed_path, false)
    };
    let segments: Vec<&str> = effective_path
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let ends_with_version = segments.last().is_some_and(|s| is_api_version_segment(s));
    let has_version = segments.iter().any(|s| is_api_version_segment(s));

    if ends_with_version {
        vec![format_url_with_path(&parsed, effective_path, suffix)]
    } else if has_version || stripped {
        // Already carries a versioned path (e.g. `/v1beta/openai`) or explicitly
        // targeted `/embeddings` directly: try without `/v1` first, then fall back.
        vec![
            format_url_with_path(&parsed, effective_path, suffix),
            format_url_with_path(&parsed, effective_path, &format!("/v1{suffix}")),
        ]
    } else {
        // Bare origin or unversioned prefix (e.g. `https://api.openai.com` or
        // `https://dashscope.aliyuncs.com/compatible-mode`): prefer `/v1`, then
        // fall back to the path without `/v1` on route-not-found (404/405).
        vec![
            format_url_with_path(&parsed, effective_path, &format!("/v1{suffix}")),
            format_url_with_path(&parsed, effective_path, suffix),
        ]
    }
}

/// Candidate full `/embeddings` URLs for a user-supplied base URL, in priority
/// order (handles omitted/present `/v1`, other versions like `/v4`, and full
/// `/embeddings` URLs).
pub fn embedding_endpoint_candidates(base_url: &str) -> Vec<String> {
    endpoint_candidates(base_url, "/embeddings", false)
}

/// Candidate full `/models` URLs for a user-supplied base URL, in priority
/// order (also accepts a full `/embeddings` URL and strips it).
pub fn models_endpoint_candidates(base_url: &str) -> Vec<String> {
    endpoint_candidates(base_url, "/models", true)
}

/// Resolve a base URL into the primary `/embeddings` URL.
///
/// Accepts trailing slashes, bases without `/v1`, other versioned paths (e.g.
/// `/v3`, `/v4`, `/v1beta/openai`), and bases that already end in `/embeddings`.
pub fn resolve_endpoint(base_url: &str) -> String {
    embedding_endpoint_candidates(base_url)
        .into_iter()
        .next()
        .unwrap_or_default()
}

/// Scrub an API key (and any `Bearer <token>` sequence) from an error string
/// before returning it across IPC or logs.
pub fn sanitize_secret(message: &str, api_key: Option<&str>) -> String {
    let mut out = message.to_string();
    if let Some(secret) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        out = out.replace(secret, "***");
    }
    redact_bearer_tokens(&out)
}

fn redact_bearer_tokens(text: &str) -> String {
    let bytes = text.as_bytes();
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find("bearer") {
        let start = cursor + rel;
        let is_word_start = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_keyword = start + "bearer".len();
        if !is_word_start
            || after_keyword >= bytes.len()
            || !bytes[after_keyword].is_ascii_whitespace()
        {
            out.push_str(&text[cursor..after_keyword]);
            cursor = after_keyword;
            continue;
        }
        let mut ws_end = after_keyword;
        while ws_end < bytes.len() && bytes[ws_end].is_ascii_whitespace() {
            ws_end += 1;
        }
        let mut tok_end = ws_end;
        while tok_end < bytes.len()
            && !bytes[tok_end].is_ascii_whitespace()
            && !matches!(bytes[tok_end], b',' | b';' | b'"' | b'\'' | b')' | b'}')
        {
            tok_end += 1;
        }
        if tok_end == ws_end {
            out.push_str(&text[cursor..after_keyword]);
            cursor = after_keyword;
            continue;
        }
        out.push_str(&text[cursor..start]);
        out.push_str("Bearer ***");
        cursor = tok_end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn truncate_clean(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", prefix.trim_end())
    } else {
        prefix
    }
}

fn extract_html_title(body: &str) -> Option<String> {
    let lower = body.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let after_open = lower[start..].find('>')? + start + 1;
    let end = lower[after_open..].find("</title>")? + after_open;
    let title = body[after_open..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!title.is_empty()).then_some(title)
}

/// Extract a concise, human-readable message from an error response body.
pub fn extract_error_message(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if let Some(err_obj) = value.get("error").and_then(Value::as_object) {
            let msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let code = err_obj.get("code").and_then(|c| match c {
                Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            });
            match (msg, code) {
                (Some(m), Some(c)) if !m.contains(&c) => {
                    return truncate_clean(&format!("{m} [{c}]"), MAX_ERROR_MESSAGE_CHARS);
                }
                (Some(m), _) => return truncate_clean(m, MAX_ERROR_MESSAGE_CHARS),
                (None, Some(c)) => return truncate_clean(&c, MAX_ERROR_MESSAGE_CHARS),
                (None, None) => {}
            }
        }
        for candidate in [
            value.get("error").and_then(Value::as_str),
            value.get("message").and_then(Value::as_str),
            value.get("detail").and_then(Value::as_str),
            value.get("msg").and_then(Value::as_str),
        ] {
            if let Some(msg) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
                return truncate_clean(msg, MAX_ERROR_MESSAGE_CHARS);
            }
        }
    }
    let lower_head: String = trimmed
        .chars()
        .take(64)
        .collect::<String>()
        .to_ascii_lowercase();
    if lower_head.starts_with("<!doctype html") || lower_head.starts_with("<html") {
        if let Some(title) = extract_html_title(trimmed) {
            return truncate_clean(&title, MAX_ERROR_MESSAGE_CHARS);
        }
        return "HTML error response".to_string();
    }
    truncate_clean(trimmed, MAX_ERROR_MESSAGE_CHARS)
}

fn format_http_error(endpoint: &str, status: reqwest::StatusCode, body: &str) -> String {
    let detail = extract_error_message(body);
    if detail.is_empty() {
        format!("HTTP {status} ({endpoint})")
    } else {
        format!("HTTP {status} ({endpoint}): {detail}")
    }
}

fn format_transport_error(endpoint: &str, err: reqwest::Error) -> String {
    let is_timeout = err.is_timeout();
    let is_connect = err.is_connect();
    let is_builder = err.is_builder();
    let mut causes = Vec::new();
    let mut source = StdError::source(&err);
    while let Some(s) = source {
        let msg = s.to_string();
        if !msg.is_empty() && causes.last() != Some(&msg) {
            causes.push(msg);
        }
        source = s.source();
    }
    let detail = if causes.is_empty() {
        err.without_url().to_string()
    } else {
        causes.join(": ")
    };
    let detail = truncate_clean(&detail, MAX_ERROR_MESSAGE_CHARS);
    if is_timeout {
        if detail.is_empty() {
            format!("request to {endpoint} timed out")
        } else {
            format!("request to {endpoint} timed out: {detail}")
        }
    } else if is_connect {
        format!("failed to connect to {endpoint}: {detail}")
    } else if is_builder {
        format!("invalid endpoint URL {endpoint}: {detail}")
    } else {
        format!("request to {endpoint} failed: {detail}")
    }
}

/// True when an HTTP error means "wrong endpoint path" (so trying a `/v1` vs
/// non-`/v1` fallback makes sense), and NOT "model not found".
fn is_route_not_found(status: reqwest::StatusCode, body: &str) -> bool {
    if status == reqwest::StatusCode::METHOD_NOT_ALLOWED {
        return true;
    }
    if status != reqwest::StatusCode::NOT_FOUND {
        return false;
    }
    let extracted = extract_error_message(body).to_ascii_lowercase();
    let raw = body.to_ascii_lowercase();
    let looks_like_missing_model = |text: &str| {
        text.contains("model_not_found")
            || (text.contains("model")
                && (text.contains("not found")
                    || text.contains("does not exist")
                    || text.contains("no such")
                    || text.contains("unknown")
                    || text.contains("pull")))
    };
    !(looks_like_missing_model(&extracted) || looks_like_missing_model(&raw))
}

#[derive(Serialize)]
struct EmbedRequest<'a> {
    model: &'a str,
    input: &'a [String],
}

enum BatchFailure {
    RouteNotFound(AppError),
    Other(AppError),
}

impl From<BatchFailure> for AppError {
    fn from(value: BatchFailure) -> Self {
        match value {
            BatchFailure::RouteNotFound(err) | BatchFailure::Other(err) => err,
        }
    }
}

/// `L2`-normalize a vector in place (no-op for a zero vector).
pub fn normalize(vector: &mut [f32]) {
    let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        for v in vector.iter_mut() {
            *v /= norm;
        }
    }
}

/// Dot product (cosine similarity for L2-normalized inputs).
pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

/// POST one batch of texts and return their vectors, in input order.
pub async fn embed_batch(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: Option<&str>,
    model: &str,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, AppError> {
    embed_batch_inner(client, endpoint, api_key, model, texts)
        .await
        .map_err(AppError::from)
}

async fn embed_batch_inner(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: Option<&str>,
    model: &str,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, BatchFailure> {
    let mut request = client.post(endpoint).json(&EmbedRequest {
        model,
        input: texts,
    });
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        request = request.header("Authorization", format!("Bearer {key}"));
    }
    let resp = request
        .send()
        .await
        .map_err(|e| BatchFailure::Other(AppError::message(format_transport_error(endpoint, e))))?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| BatchFailure::Other(AppError::message(format_transport_error(endpoint, e))))?;
    if !status.is_success() {
        // Provider batch caps differ (Qwen text-embedding is 20), so halve and
        // retry instead of failing the whole run.
        if texts.len() > 1 && is_batch_rejection(status, &body) {
            let mid = texts.len() / 2;
            let (head, tail) = texts.split_at(mid);
            log::warn!(
                "embeddings batch of {} rejected ({status}); retrying as {} + {}",
                texts.len(),
                head.len(),
                tail.len()
            );
            let mut out =
                Box::pin(embed_batch_inner(client, endpoint, api_key, model, head)).await?;
            out.extend(Box::pin(embed_batch_inner(client, endpoint, api_key, model, tail)).await?);
            return Ok(out);
        }
        let err = AppError::message(format_http_error(endpoint, status, &body));
        return if is_route_not_found(status, &body) {
            Err(BatchFailure::RouteNotFound(err))
        } else {
            Err(BatchFailure::Other(err))
        };
    }
    let value: Value = serde_json::from_str(&body).map_err(|e| {
        let snippet = extract_error_message(&body);
        BatchFailure::Other(AppError::message(format!(
            "embeddings response from {endpoint} is not valid JSON ({e}): {snippet}"
        )))
    })?;
    if value.get("error").is_some_and(|v| !v.is_null()) {
        return Err(BatchFailure::Other(AppError::message(format!(
            "embeddings endpoint returned error ({endpoint}): {}",
            extract_error_message(&body)
        ))));
    }
    let data = value
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| {
            BatchFailure::Other(AppError::message(format!(
                "embeddings response from {endpoint} has no data array"
            )))
        })?;
    let mut out = Vec::with_capacity(data.len());
    for entry in data {
        let vector: Vec<f32> = entry
            .get("embedding")
            .and_then(|e| e.as_array())
            .ok_or_else(|| {
                BatchFailure::Other(AppError::message(format!(
                    "embeddings response from {endpoint} has an entry with no embedding"
                )))
            })?
            .iter()
            .filter_map(|v| v.as_f64())
            .map(|v| v as f32)
            .collect();
        if vector.is_empty() {
            return Err(BatchFailure::Other(AppError::message(format!(
                "embeddings response from {endpoint} returned an empty vector"
            ))));
        }
        out.push(vector);
    }
    if out.len() != texts.len() {
        return Err(BatchFailure::Other(AppError::message(format!(
            "embeddings returned {} vectors for {} inputs ({endpoint})",
            out.len(),
            texts.len()
        ))));
    }
    Ok(out)
}

/// Try each candidate `/embeddings` endpoint, falling back only when the
/// current candidate returns a route-not-found HTTP 404/405. Returns the
/// winning endpoint URL alongside the vectors.
pub async fn embed_batch_with_fallback(
    client: &reqwest::Client,
    endpoints: &[String],
    api_key: Option<&str>,
    model: &str,
    texts: &[String],
) -> Result<(String, Vec<Vec<f32>>), AppError> {
    if endpoints.is_empty() {
        return Err(AppError::message("embeddings: empty base URL"));
    }
    let mut first_route_error: Option<AppError> = None;
    for endpoint in endpoints {
        match embed_batch_inner(client, endpoint, api_key, model, texts).await {
            Ok(vectors) => return Ok((endpoint.clone(), vectors)),
            Err(BatchFailure::RouteNotFound(err)) => {
                if first_route_error.is_none() {
                    first_route_error = Some(err);
                }
            }
            Err(BatchFailure::Other(err)) => return Err(err),
        }
    }
    Err(first_route_error.unwrap_or_else(|| AppError::message("embeddings: empty base URL")))
}

fn is_embedding_model_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    if lower.contains("rerank") {
        return false;
    }
    [
        "embed",
        "bge",
        "e5-",
        "/e5",
        "gte-",
        "/gte",
        "gte_",
        "m3e",
        "text-embedding",
        "nomic-embed",
        "mxbai",
        "snowflake-arctic",
        "paraphrase",
        "all-minilm",
        "all-mpnet",
        "multilingual-e5",
        "voyage-",
        "jina-embeddings",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_models_response(endpoint: &str, body: &str) -> Result<Vec<String>, AppError> {
    let value: Value = serde_json::from_str(body).map_err(|e| {
        AppError::message(format!(
            "models response from {endpoint} is not valid JSON ({e}): {}",
            extract_error_message(body)
        ))
    })?;
    if value.get("error").is_some_and(|v| !v.is_null()) {
        return Err(AppError::message(format!(
            "models endpoint returned error ({endpoint}): {}",
            extract_error_message(body)
        )));
    }
    let entries = value.get("data").and_then(Value::as_array).ok_or_else(|| {
        AppError::message(format!("models response from {endpoint} has no data array"))
    })?;
    let mut seen = HashSet::new();
    let (mut prioritized, mut others) = (Vec::new(), Vec::new());
    for entry in entries {
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        if seen.insert(id.to_string()) {
            if is_embedding_model_id(id) {
                prioritized.push(id.to_string());
            } else {
                others.push(id.to_string());
            }
        }
    }
    let sort_ci = |a: &String, b: &String| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    };
    prioritized.sort_by(sort_ci);
    others.sort_by(sort_ci);
    prioritized.extend(others);
    prioritized.truncate(MAX_RETURNED_MODELS);
    Ok(prioritized)
}

async fn read_capped_text(
    mut response: reqwest::Response,
    endpoint: &str,
    max_bytes: usize,
) -> Result<String, AppError> {
    if response
        .content_length()
        .is_some_and(|n| n > max_bytes as u64)
    {
        return Err(AppError::message(format!(
            "models response from {endpoint} exceeded size limit ({max_bytes} bytes)"
        )));
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| AppError::message(format_transport_error(endpoint, e)))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::message(format!(
                "models response from {endpoint} exceeded size limit ({max_bytes} bytes)"
            )));
        }
        out.extend_from_slice(&chunk);
    }
    String::from_utf8(out).map_err(|e| {
        AppError::message(format!(
            "models response from {endpoint} is not valid UTF-8: {e}"
        ))
    })
}

/// Fetch available model ids via `GET {base}/models`, trying each candidate
/// endpoint and falling back on HTTP 404/405.
pub async fn fetch_models(
    client: &reqwest::Client,
    endpoints: &[String],
    api_key: Option<&str>,
) -> Result<DiscoveredModels, AppError> {
    if endpoints.is_empty() {
        return Err(AppError::message("models: empty base URL"));
    }
    let mut first_route_error: Option<AppError> = None;
    for endpoint in endpoints {
        let mut request = client.get(endpoint);
        if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
            request = request.header("Authorization", format!("Bearer {key}"));
        }
        let resp = request
            .send()
            .await
            .map_err(|e| AppError::message(format_transport_error(endpoint, e)))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let err = AppError::message(format_http_error(endpoint, status, &body));
            if is_route_not_found(status, &body) {
                if first_route_error.is_none() {
                    first_route_error = Some(err);
                }
                continue;
            }
            return Err(err);
        }
        let body = read_capped_text(resp, endpoint, MAX_MODELS_RESPONSE_BYTES).await?;
        let models = parse_models_response(endpoint, &body)?;
        return Ok(DiscoveredModels {
            endpoint: endpoint.clone(),
            models,
        });
    }
    Err(first_route_error.unwrap_or_else(|| AppError::message("models: empty base URL")))
}

/// True when a failed response looks like "too many inputs for one request".
fn is_batch_rejection(status: reqwest::StatusCode, body: &str) -> bool {
    if !matches!(status.as_u16(), 400 | 413 | 422) {
        return false;
    }
    let body = body.to_ascii_lowercase();
    body.contains("batch")
        || body.contains("too many input")
        || body.contains("too many text")
        || body.contains("maximum number of")
}

/// Embed every text with a fresh client, chunked to respect provider limits.
pub async fn embed_texts(
    config: &EmbeddingConfig,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, AppError> {
    let candidates = embedding_endpoint_candidates(&config.base_url);
    if candidates.is_empty() {
        return Err(AppError::message("embeddings: empty base URL"));
    }
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let client = crate::http::client_builder()
        .timeout(DEFAULT_TIMEOUT)
        .build()
        .map_err(|e| AppError::message(format!("embeddings http client: {e}")))?;
    let mut out = Vec::with_capacity(texts.len());
    let mut resolved: Option<String> = None;
    for chunk in texts.chunks(EMBED_BATCH) {
        let vectors = match resolved.as_deref() {
            Some(endpoint) => {
                embed_batch(
                    &client,
                    endpoint,
                    config.api_key.as_deref(),
                    &config.model,
                    chunk,
                )
                .await?
            }
            None => {
                let (endpoint, vectors) = embed_batch_with_fallback(
                    &client,
                    &candidates,
                    config.api_key.as_deref(),
                    &config.model,
                    chunk,
                )
                .await?;
                resolved = Some(endpoint);
                vectors
            }
        };
        out.extend(vectors);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_endpoint_handles_v1_versions_and_full_urls() {
        assert_eq!(
            resolve_endpoint("https://api.openai.com/v1"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            resolve_endpoint("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            resolve_endpoint("https://api.openai.com/v1/embeddings"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            resolve_endpoint("https://api.openai.com/v1/embeddings/"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            resolve_endpoint("  https://api.openai.com/v1/  "),
            "https://api.openai.com/v1/embeddings"
        );
        // Bare host and unversioned prefix auto-add `/v1` with a non-`/v1` fallback.
        assert_eq!(
            embedding_endpoint_candidates("https://api.openai.com"),
            vec![
                "https://api.openai.com/v1/embeddings",
                "https://api.openai.com/embeddings"
            ]
        );
        assert_eq!(
            embedding_endpoint_candidates("http://localhost:11434/"),
            vec![
                "http://localhost:11434/v1/embeddings",
                "http://localhost:11434/embeddings"
            ]
        );
        assert_eq!(
            embedding_endpoint_candidates("https://dashscope.aliyuncs.com/compatible-mode"),
            vec![
                "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings",
                "https://dashscope.aliyuncs.com/compatible-mode/embeddings"
            ]
        );
        // Existing version segments are preserved without appending `/v1`.
        assert_eq!(
            embedding_endpoint_candidates("https://open.bigmodel.cn/api/paas/v4"),
            vec!["https://open.bigmodel.cn/api/paas/v4/embeddings"]
        );
        assert_eq!(
            embedding_endpoint_candidates("https://ark.cn-beijing.volces.com/api/v3"),
            vec!["https://ark.cn-beijing.volces.com/api/v3/embeddings"]
        );
        assert_eq!(
            embedding_endpoint_candidates(
                "https://generativelanguage.googleapis.com/v1beta/openai"
            ),
            vec![
                "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
                "https://generativelanguage.googleapis.com/v1beta/openai/v1/embeddings"
            ]
        );
        // Already ending in `/embeddings` stays exact (including query string).
        assert_eq!(
            embedding_endpoint_candidates(
                "https://example.openai.azure.com/openai/deployments/emb/embeddings?api-version=2024-02-01"
            ),
            vec![
                "https://example.openai.azure.com/openai/deployments/emb/embeddings?api-version=2024-02-01"
            ]
        );
        assert_eq!(
            embedding_endpoint_candidates("https://my-proxy.example.com/embeddings"),
            vec!["https://my-proxy.example.com/embeddings"]
        );
        assert_eq!(resolve_endpoint(""), "");
        assert!(embedding_endpoint_candidates("   ").is_empty());
    }

    #[test]
    fn models_endpoint_candidates_strip_embeddings_and_handle_v1() {
        assert_eq!(
            models_endpoint_candidates("https://api.openai.com/v1"),
            vec!["https://api.openai.com/v1/models"]
        );
        assert_eq!(
            models_endpoint_candidates("https://api.openai.com/v1/embeddings"),
            vec!["https://api.openai.com/v1/models"]
        );
        assert_eq!(
            models_endpoint_candidates("https://api.openai.com"),
            vec![
                "https://api.openai.com/v1/models",
                "https://api.openai.com/models"
            ]
        );
        assert_eq!(
            models_endpoint_candidates("https://my-proxy.example.com/embeddings"),
            vec![
                "https://my-proxy.example.com/models",
                "https://my-proxy.example.com/v1/models"
            ]
        );
        assert_eq!(
            models_endpoint_candidates("https://open.bigmodel.cn/api/paas/v4"),
            vec!["https://open.bigmodel.cn/api/paas/v4/models"]
        );
        assert_eq!(
            models_endpoint_candidates("https://api.openai.com/v1/models/"),
            vec!["https://api.openai.com/v1/models"]
        );
    }

    #[test]
    fn version_segment_matching_avoids_false_positives() {
        for ok in [
            "v1", "v2", "v3", "v4", "v1.0", "v1beta", "v1beta1", "v2alpha", "V1",
        ] {
            assert!(is_api_version_segment(ok), "expected version: {ok}");
        }
        for bad in ["v2ray", "videos", "vault", "api", "compatible-mode", "v1."] {
            assert!(!is_api_version_segment(bad), "unexpected version: {bad}");
        }
    }

    #[test]
    fn route_not_found_distinguishes_missing_route_from_missing_model() {
        assert!(is_route_not_found(
            reqwest::StatusCode::METHOD_NOT_ALLOWED,
            ""
        ));
        assert!(is_route_not_found(
            reqwest::StatusCode::NOT_FOUND,
            "<html><title>404 Not Found</title></html>"
        ));
        assert!(is_route_not_found(
            reqwest::StatusCode::NOT_FOUND,
            r#"{"detail":"Not Found"}"#
        ));
        assert!(!is_route_not_found(
            reqwest::StatusCode::NOT_FOUND,
            r#"{"error":{"message":"The model `bad` does not exist","code":"model_not_found"}}"#
        ));
        assert!(!is_route_not_found(
            reqwest::StatusCode::NOT_FOUND,
            r#"{"error":"model \"nomic-embed\" not found, try pulling it first"}"#
        ));
        assert!(!is_route_not_found(reqwest::StatusCode::UNAUTHORIZED, ""));
    }

    #[test]
    fn extract_error_message_reads_json_and_html_titles() {
        assert_eq!(
            extract_error_message(
                r#"{"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}"#
            ),
            "Incorrect API key provided [invalid_api_key]"
        );
        assert_eq!(
            extract_error_message(r#"{"error":"model not found"}"#),
            "model not found"
        );
        assert_eq!(
            extract_error_message(r#"{"detail":"Not Found"}"#),
            "Not Found"
        );
        assert_eq!(
            extract_error_message(
                "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>"
            ),
            "502 Bad Gateway"
        );
        assert_eq!(extract_error_message("   "), "");
    }

    #[test]
    fn parse_models_response_prioritizes_embeddings_and_skips_rerankers() {
        let body = r#"{"data":[
            {"id":"gpt-4o-mini"},
            {"id":"BAAI/bge-reranker-v2-m3"},
            {"id":"text-embedding-3-small"},
            {"id":" BAAI/bge-m3 "},
            {"id":"text-embedding-3-small"},
            {"id":" "}
        ]}"#;
        assert_eq!(
            parse_models_response("https://api.test/v1/models", body).unwrap(),
            vec![
                "BAAI/bge-m3",
                "text-embedding-3-small",
                "BAAI/bge-reranker-v2-m3",
                "gpt-4o-mini",
            ]
        );
        assert!(parse_models_response(
            "https://api.test/v1/models",
            r#"{"error":{"message":"bad"}}"#
        )
        .is_err());
        assert!(
            parse_models_response("https://api.test/v1/models", r#"{"object":"list"}"#).is_err()
        );
    }

    #[test]
    fn sanitize_secret_redacts_key_and_bearer_tokens() {
        assert_eq!(
            sanitize_secret("bad key sk-123 and Bearer abc.def", Some("sk-123")),
            "bad key *** and Bearer ***"
        );
        assert_eq!(
            sanitize_secret("header Authorization: bearer token-99}", None),
            "header Authorization: Bearer ***}"
        );
    }

    #[test]
    fn normalize_makes_unit_length() {
        let mut v = vec![3.0_f32, 4.0];
        normalize(&mut v);
        assert!((dot(&v, &v) - 1.0).abs() < 1e-5);
    }

    #[test]
    fn detects_batch_rejections() {
        assert!(is_batch_rejection(
            reqwest::StatusCode::BAD_REQUEST,
            r#"{"error":{"message":"batch size is invalid, it should not be larger than 20."}}"#
        ));
        assert!(is_batch_rejection(
            reqwest::StatusCode::PAYLOAD_TOO_LARGE,
            "too many inputs"
        ));
        assert!(is_batch_rejection(
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            "maximum number of texts exceeded"
        ));
        // Unrelated failures must not trigger the halving path.
        assert!(!is_batch_rejection(
            reqwest::StatusCode::UNAUTHORIZED,
            "invalid api key"
        ));
        assert!(!is_batch_rejection(
            reqwest::StatusCode::BAD_REQUEST,
            "model not found"
        ));
    }
}
