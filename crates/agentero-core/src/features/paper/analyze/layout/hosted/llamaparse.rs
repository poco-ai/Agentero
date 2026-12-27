//! LlamaParse (LlamaCloud v2) remote layout & body-parse engine.
//!
//! Asynchronous flow against `{base}` (default `https://api.cloud.llamaindex.ai`,
//! also supporting EU `https://api.cloud.eu.llamaindex.ai` or custom relays):
//! 1. `POST {base}/api/v1/beta/files` (`multipart/form-data`, `purpose=parse`) → `file_id`
//! 2. `POST {base}/api/v2/parse` (JSON with `file_id`, `tier`, `version`, `output_options`) → `job_id`
//! 3. Poll `GET {base}/api/v2/parse/{job_id}` until terminal status
//! 4. Fetch expanded result:
//!    `GET {base}/api/v2/parse/{job_id}?expand=markdown&expand=items&expand=images_content_metadata`
//!
//! Layout analysis and `PAPER.md` body parsing share one in-flight extraction
//! via [`extract::run`], so concurrent consumers for the same PDF/tier only
//! submit and bill one LlamaCloud parse job.

use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::engine::{
    HostedLayoutAnalyzer, HostedProviderCredentials, LayoutAnalyzeContext,
};
use crate::features::paper::analyze::layout::hosted::{
    emit_cloud_progress, LayoutRemoteAnalyzePdfResult, LayoutRemoteBox, LayoutRemotePageResult,
    LayoutRemoteProbeArgs, LayoutRemoteProbeResult,
};
use crate::features::paper::import::CANCELLED_MESSAGE;
use crate::features::pdf::layout_images::{
    body_image_subdir_for_label, body_image_subdir_for_name, REGION_IMAGE_SUBDIRS,
};
use crate::http;
use async_trait::async_trait;
use regex::Regex;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

static BACKOFF: super::queue::Backoff = super::queue::Backoff::new();

mod extract;

pub const LLAMAPARSE_BASE_URL: &str = "https://api.cloud.llamaindex.ai";
pub const LLAMAPARSE_DEFAULT_TIER: &str = "cost_effective";

const LLAMAPARSE_POLL_INTERVAL: Duration = Duration::from_secs(3);
const LLAMAPARSE_JOB_DEADLINE: Duration = Duration::from_secs(600);
const LLAMAPARSE_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Cap the expanded JSON payload so an untrusted relay cannot OOM the Host.
const MAX_RESULT_JSON_BYTES: usize = 256 * 1024 * 1024;
/// Per-image and aggregate download caps for presigned figure assets.
pub(crate) const MAX_BODY_IMAGE_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_BODY_IMAGE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_NESTED_ITEM_DEPTH: usize = 16;

/// Markdown and figure assets produced by a LlamaParse v2 body parse.
/// Asset paths are safe relative paths under `images/{subdir}/<safe_name>`
/// (or `images/<safe_name>` when unclassified).
pub struct LlamaParseMarkdownBundle {
    pub markdown: String,
    pub assets: Vec<LlamaParseMarkdownAsset>,
}

/// One figure image downloaded from a LlamaParse presigned URL.
pub struct LlamaParseMarkdownAsset {
    pub relative_path: String,
    pub bytes: Vec<u8>,
}

pub struct LlamaParseEngine;

#[async_trait]
impl HostedLayoutAnalyzer for LlamaParseEngine {
    fn id(&self) -> &'static str {
        "llamaparse"
    }

    async fn analyze_pdf(
        &self,
        ctx: LayoutAnalyzeContext,
    ) -> Result<LayoutRemoteAnalyzePdfResult, AppError> {
        analyze_pdf(ctx).await
    }

    async fn probe(
        &self,
        credentials: &HostedProviderCredentials,
        args: LayoutRemoteProbeArgs,
    ) -> Result<LayoutRemoteProbeResult, AppError> {
        probe(credentials, args).await
    }
}

fn ensure_base_url_scheme(base: &str) -> Result<(), AppError> {
    if base.starts_with("https://") || base.starts_with("http://") {
        return Ok(());
    }
    Err(AppError::message(
        "LlamaParse baseUrl must start with http:// or https://",
    ))
}

fn resolve_target(credentials: &HostedProviderCredentials) -> Result<(String, String), AppError> {
    let base = match credentials
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(base) => {
            ensure_base_url_scheme(base)?;
            base.trim_end_matches('/').to_string()
        }
        None => LLAMAPARSE_BASE_URL.to_string(),
    };
    let api_key = credentials
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .ok_or_else(|| AppError::message("LlamaParse API requires apiKey (Settings → Layout)"))?;
    Ok((base, format!("Bearer {api_key}")))
}

fn resolve_tier(credentials: &HostedProviderCredentials) -> String {
    credentials
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(LLAMAPARSE_DEFAULT_TIER)
        .to_string()
}

/// Extract a concise error message from a LlamaCloud error body (JSON or text).
fn extract_error_detail(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        for ptr in [
            "/detail",
            "/message",
            "/error_message",
            "/error/message",
            "/error",
            "/job/error_message",
            "/job/error",
        ] {
            if let Some(msg) = value.pointer(ptr).and_then(Value::as_str) {
                let msg = msg.trim();
                if !msg.is_empty() {
                    return http::http_err_snippet(msg);
                }
            }
        }
        if let Some(detail) = value.get("detail") {
            let rendered = detail.to_string();
            if !rendered.is_empty() && rendered != "null" {
                return http::http_err_snippet(&rendered);
            }
        }
    }
    http::http_err_snippet(body.trim())
}

fn http_api_error(context: &str, status: StatusCode, body: &str) -> AppError {
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return AppError::message(format!(
            "LlamaParse {context} failed: invalid API key (HTTP {status})"
        ));
    }
    let detail = extract_error_detail(body);
    let msg = if detail.is_empty() {
        format!("LlamaParse {context} failed (HTTP {status})")
    } else {
        format!("LlamaParse {context} failed (HTTP {status}): {detail}")
    };
    if super::is_failover_http_status(status) {
        super::provider_unavailable(msg)
    } else {
        AppError::message(msg)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobStatus {
    InProgress,
    Done,
    Failed,
    Cancelled,
}

fn classify_job_status(status: &str) -> JobStatus {
    match status.trim().to_ascii_lowercase().as_str() {
        "completed" | "success" | "partial_success" => JobStatus::Done,
        "cancelled" | "canceled" => JobStatus::Cancelled,
        "failed" | "error" => JobStatus::Failed,
        // PENDING / RUNNING / PROCESSING / QUEUED (or transient empty)
        _ => JobStatus::InProgress,
    }
}

async fn read_capped_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
    what: &str,
) -> Result<Vec<u8>, AppError> {
    if let Some(len) = response.content_length() {
        if len > max_bytes as u64 {
            return Err(AppError::message(format!("LlamaParse {what} is too large")));
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| super::reqwest_error(&format!("LlamaParse {what} read failed"), e))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::message(format!("LlamaParse {what} is too large")));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

async fn upload_file(
    client: &reqwest::Client,
    base: &str,
    auth: &str,
    pdf_bytes: Vec<u8>,
    file_name: &str,
) -> Result<String, AppError> {
    let form = reqwest::multipart::Form::new()
        .text("purpose", "parse")
        .part(
            "file",
            reqwest::multipart::Part::bytes(pdf_bytes)
                .file_name(file_name.to_string())
                .mime_str("application/pdf")
                .map_err(|e| AppError::message(format!("LlamaParse multipart failed: {e}")))?,
        );
    let response = client
        .post(format!("{base}/api/v1/beta/files"))
        .header("Authorization", auth)
        .header("Accept", "application/json")
        .multipart(form)
        .send()
        .await
        .map_err(|e| super::reqwest_error("LlamaParse file upload failed", e))?;
    BACKOFF.observe(&response);
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| super::reqwest_error("LlamaParse file upload read failed", e))?;
    if !status.is_success() {
        return Err(http_api_error("file upload", status, &text));
    }
    let body: Value = serde_json::from_str(&text).map_err(|_| {
        AppError::message(format!(
            "LlamaParse file upload returned invalid JSON (HTTP {status}): {}",
            http::http_err_snippet(&text)
        ))
    })?;
    body.get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| AppError::message("Unexpected LlamaParse file upload response: missing id"))
}

async fn create_parse_job(
    client: &reqwest::Client,
    base: &str,
    auth: &str,
    file_id: &str,
    tier: &str,
) -> Result<String, AppError> {
    let payload = json!({
        "file_id": file_id,
        "tier": tier,
        "version": "latest",
        "output_options": {
            "images_to_save": ["embedded", "layout"]
        }
    });
    let response = client
        .post(format!("{base}/api/v2/parse"))
        .header("Authorization", auth)
        .header("Accept", "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|e| super::reqwest_error("LlamaParse job submit failed", e))?;
    BACKOFF.observe(&response);
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| super::reqwest_error("LlamaParse job submit read failed", e))?;
    if !status.is_success() {
        return Err(http_api_error("job submit", status, &text));
    }
    let body: Value = serde_json::from_str(&text).map_err(|_| {
        AppError::message(format!(
            "LlamaParse job submit returned invalid JSON (HTTP {status}): {}",
            http::http_err_snippet(&text)
        ))
    })?;
    body.get("id")
        .or_else(|| body.pointer("/job/id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| AppError::message("Unexpected LlamaParse job response: missing job id"))
}

fn job_status_from_poll(body: &Value) -> &str {
    body.pointer("/job/status")
        .or_else(|| body.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn job_error_from_poll(body: &Value) -> Option<String> {
    for ptr in [
        "/job/error_message",
        "/job/error",
        "/error_message",
        "/error",
        "/detail",
    ] {
        if let Some(msg) = body.pointer(ptr).and_then(Value::as_str) {
            let msg = msg.trim();
            if !msg.is_empty() {
                return Some(msg.to_string());
            }
        }
    }
    None
}

/// Whole-document LlamaParse v2 extraction shared across concurrent layout and
/// body-parse consumers for the same `(base, auth, tier, file_name, pdf_bytes)`.
pub async fn run_llamaparse_extract(
    credentials: &HostedProviderCredentials,
    pdf_bytes: Vec<u8>,
    file_name: &str,
    progress: super::ProgressFn<'_>,
    cancel: super::CancelFn<'_>,
) -> Result<Arc<Value>, AppError> {
    extract::run(credentials, pdf_bytes, file_name, progress, cancel).await
}

async fn run_llamaparse_extract_unshared(
    credentials: &HostedProviderCredentials,
    pdf_bytes: Vec<u8>,
    file_name: &str,
    progress: super::ProgressFn<'_>,
    cancel: super::CancelFn<'_>,
) -> Result<Value, AppError> {
    let (base, auth) = resolve_target(credentials)?;
    let tier = resolve_tier(credentials);
    let client = http::client(LLAMAPARSE_REQUEST_TIMEOUT)?;

    if cancel() {
        return Err(AppError::message(CANCELLED_MESSAGE));
    }

    let (_slot, accepted) = BACKOFF.enter(cancel).await?;
    // 1) Upload the PDF file.
    progress("uploading", None, None);
    let file_id = upload_file(&client, &base, &auth, pdf_bytes, file_name).await?;
    if cancel() {
        return Err(AppError::message(CANCELLED_MESSAGE));
    }

    // 2) Create the v2 parse job.
    let job_id = create_parse_job(&client, &base, &auth, &file_id, &tier).await?;
    accepted();

    log::info!(
        target: "agentero::layout::hosted",
        "llamaparse job {job_id} created (tier={tier})"
    );
    progress("pending", None, None);

    // 3) Poll job status until terminal or deadline.
    let poll_url = format!("{base}/api/v2/parse/{job_id}");
    let started = Instant::now();
    let mut last_status = String::new();
    let mut last_log = started;
    loop {
        if cancel() {
            return Err(AppError::message(CANCELLED_MESSAGE));
        }
        if started.elapsed() > LLAMAPARSE_JOB_DEADLINE {
            log::warn!(
                target: "agentero::layout::hosted",
                "llamaparse job {job_id} timed out after {:?}",
                started.elapsed()
            );
            return Err(super::provider_unavailable(format!(
                "LlamaParse job timed out (job {job_id}, status {last_status})"
            )));
        }
        tokio::time::sleep(LLAMAPARSE_POLL_INTERVAL).await;
        if cancel() {
            return Err(AppError::message(CANCELLED_MESSAGE));
        }
        let poll = super::queue::get(
            || {
                client
                    .get(&poll_url)
                    .header("Authorization", &auth)
                    .header("Accept", "application/json")
            },
            cancel,
            "LlamaParse job poll failed",
        )
        .await?;
        let poll_status = poll.status();
        let poll_text = poll
            .text()
            .await
            .map_err(|e| super::reqwest_error("LlamaParse poll read failed", e))?;
        if !poll_status.is_success() {
            return Err(http_api_error("job poll", poll_status, &poll_text));
        }
        let poll_body: Value = serde_json::from_str(&poll_text).map_err(|_| {
            AppError::message(format!(
                "LlamaParse job poll returned invalid JSON (HTTP {poll_status}): {}",
                http::http_err_snippet(&poll_text)
            ))
        })?;
        let status = job_status_from_poll(&poll_body).to_string();
        if status != last_status || last_log.elapsed() >= Duration::from_secs(30) {
            log::info!(
                target: "agentero::layout::hosted",
                "llamaparse job {job_id} status={status} elapsed_s={}",
                started.elapsed().as_secs()
            );
            last_status.clone_from(&status);
            last_log = Instant::now();
        }
        match classify_job_status(&status) {
            JobStatus::Done => break,
            JobStatus::Cancelled => {
                return Err(AppError::message(format!(
                    "LlamaParse job cancelled: {status}"
                )));
            }
            JobStatus::Failed => {
                let reason = job_error_from_poll(&poll_body).unwrap_or_else(|| {
                    if status.trim().is_empty() {
                        "unknown error".to_string()
                    } else {
                        status
                    }
                });
                return Err(super::classify_job_failure(
                    "LlamaParse job failed",
                    &reason,
                ));
            }
            JobStatus::InProgress => {
                let phase = if status.trim().is_empty() {
                    "running".to_string()
                } else {
                    status.trim().to_ascii_lowercase()
                };
                progress(&phase, None, None);
            }
        }
    }

    if cancel() {
        return Err(AppError::message(CANCELLED_MESSAGE));
    }

    // 4) Fetch expanded markdown, layout items, and image metadata.
    progress("downloading", None, None);
    let response = super::queue::get(
        || {
            client
                .get(&poll_url)
                .header("Authorization", &auth)
                .header("Accept", "application/json")
                .query(&[
                    ("expand", "markdown"),
                    ("expand", "items"),
                    ("expand", "images_content_metadata"),
                ])
        },
        cancel,
        "LlamaParse result fetch failed",
    )
    .await?;
    let status = response.status();
    let bytes = read_capped_bytes(response, MAX_RESULT_JSON_BYTES, "result").await?;
    let text = String::from_utf8(bytes)
        .map_err(|e| AppError::message(format!("LlamaParse result was not valid UTF-8: {e}")))?;
    if !status.is_success() {
        return Err(http_api_error("result fetch", status, &text));
    }
    let result: Value = serde_json::from_str(&text).map_err(|_| {
        AppError::message(format!(
            "LlamaParse result returned invalid JSON (HTTP {status}): {}",
            http::http_err_snippet(&text)
        ))
    })?;
    progress("done", None, None);
    Ok(result)
}

async fn analyze_pdf(ctx: LayoutAnalyzeContext) -> Result<LayoutRemoteAnalyzePdfResult, AppError> {
    let mut ctx = ctx;
    let (pdf_bytes, file_name) = ctx.take_upload()?;
    let LayoutAnalyzeContext {
        app,
        credentials,
        args,
        ..
    } = ctx;
    let request_id = args.request_id.clone();
    let emit_progress = move |phase: &str, extracted: Option<u64>, total: Option<u64>| {
        emit_cloud_progress(&app, phase, extracted, total, request_id.clone());
    };
    let expanded =
        run_llamaparse_extract(&credentials, pdf_bytes, &file_name, &emit_progress, &|| {
            false
        })
        .await?;
    let result = parse_llamaparse_layout(&expanded)?;
    log::info!(
        target: "agentero::layout::hosted",
        "llamaparse result: pages={} boxes={}",
        result.pages.len(),
        result.pages.iter().map(|p| p.boxes.len()).sum::<usize>()
    );
    Ok(result)
}

/// Map a LlamaParse v2 `items[].type` into the desktop `LABEL_TO_KIND`
/// vocabulary (`src/lib/pdf/layout/labels.ts`).
///
/// Running page headers (`"header"`) deliberately map to `"discarded"`, never
/// `"header"`, because `labels.ts` treats `"header"` as bold translatable
/// section headings.
fn map_llamaparse_label(item_type: &str) -> String {
    match item_type.trim().to_ascii_lowercase().as_str() {
        "heading" => "paragraph_title".to_string(),
        "text" | "list" | "link" => "text".to_string(),
        "table" => "table".to_string(),
        "image" => "image".to_string(),
        "code" => "algorithm".to_string(),
        "header" => "discarded".to_string(),
        "footer" => "footer".to_string(),
        other => other.to_string(),
    }
}

fn json_f64(value: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_f64))
        .filter(|v| v.is_finite())
}

/// Parse one bbox object into `[x1, y1, x2, y2]` (`w > 0 && h > 0`).
fn parse_bbox_object(obj: &Value) -> Option<[f64; 4]> {
    if let (Some(x), Some(y), Some(w), Some(h)) = (
        json_f64(obj, &["x", "left"]),
        json_f64(obj, &["y", "top"]),
        json_f64(obj, &["w", "width"]),
        json_f64(obj, &["h", "height"]),
    ) {
        if w > 0.0 && h > 0.0 {
            let x2 = x + w;
            let y2 = y + h;
            if x2.is_finite() && y2.is_finite() && x2 > x && y2 > y {
                return Some([x, y, x2, y2]);
            }
        }
    }
    for (k_x1, k_y1, k_x2, k_y2) in [
        ("x0", "y0", "x1", "y1"),
        ("x1", "y1", "x2", "y2"),
        ("left", "top", "right", "bottom"),
    ] {
        if let (Some(x1), Some(y1), Some(x2), Some(y2)) = (
            json_f64(obj, &[k_x1]),
            json_f64(obj, &[k_y1]),
            json_f64(obj, &[k_x2]),
            json_f64(obj, &[k_y2]),
        ) {
            if x2 > x1 && y2 > y1 {
                return Some([x1, y1, x2, y2]);
            }
        }
    }
    None
}

fn union_boxes(boxes: impl IntoIterator<Item = [f64; 4]>) -> Option<[f64; 4]> {
    let mut acc: Option<[f64; 4]> = None;
    for [x1, y1, x2, y2] in boxes {
        acc = Some(match acc {
            None => [x1, y1, x2, y2],
            Some([ax1, ay1, ax2, ay2]) => [ax1.min(x1), ay1.min(y1), ax2.max(x2), ay2.max(y2)],
        });
    }
    acc
}

/// Parse an item's `bbox` / `bBox` (single object, array of objects, or 4-number
/// `[x1, y1, x2, y2]` array). For multiple boxes, returns their bounding union.
fn parse_bbox_value(value: &Value) -> Option<[f64; 4]> {
    match value {
        Value::Object(_) => parse_bbox_object(value),
        Value::Array(arr) if !arr.is_empty() => {
            if arr.len() == 4 && arr.iter().all(Value::is_number) {
                let nums: Vec<f64> = arr
                    .iter()
                    .filter_map(Value::as_f64)
                    .filter(|v| v.is_finite())
                    .collect();
                if nums.len() == 4 && nums[2] > nums[0] && nums[3] > nums[1] {
                    return Some([nums[0], nums[1], nums[2], nums[3]]);
                }
            }
            union_boxes(arr.iter().filter_map(parse_bbox_object))
        }
        _ => None,
    }
}

fn extract_item_bbox(item: &Value, depth: usize) -> Option<[f64; 4]> {
    if let Some(raw) = item.get("bbox").or_else(|| item.get("bBox")) {
        if let Some(coords) = parse_bbox_value(raw) {
            return Some(coords);
        }
    }
    if depth >= MAX_NESTED_ITEM_DEPTH {
        return None;
    }
    let nested = item.get("items").and_then(Value::as_array)?;
    union_boxes(
        nested
            .iter()
            .filter_map(|child| extract_item_bbox(child, depth + 1)),
    )
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Value::Array(parts) => {
            let joined = parts
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            (!joined.is_empty()).then_some(joined)
        }
        _ => None,
    }
}

fn extract_item_text(item: &Value, depth: usize) -> Option<String> {
    if let Some(text) = non_empty_string(item.get("value"))
        .or_else(|| non_empty_string(item.get("md")))
        .or_else(|| non_empty_string(item.get("text")))
        .or_else(|| non_empty_string(item.get("csv")))
    {
        return Some(text);
    }
    if depth >= MAX_NESTED_ITEM_DEPTH {
        return None;
    }
    let nested = item.get("items").and_then(Value::as_array)?;
    let parts: Vec<String> = nested
        .iter()
        .filter_map(|child| extract_item_text(child, depth + 1))
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn extract_item_caption(item: &Value) -> Option<String> {
    non_empty_string(item.get("caption"))
}

/// Convert a LlamaParse v2 expanded result (`items.pages[]`) into per-page
/// layout detection boxes in PDF point coordinates.
pub fn parse_llamaparse_layout(result: &Value) -> Result<LayoutRemoteAnalyzePdfResult, AppError> {
    let raw_pages = result
        .get("items")
        .and_then(|items| items.get("pages"))
        .and_then(Value::as_array)
        .ok_or_else(|| AppError::message("LlamaParse result missing items.pages"))?;

    let mut indexed_pages: Vec<(usize, u64, &Value)> = raw_pages
        .iter()
        .enumerate()
        .map(|(idx, page)| {
            let page_num = page
                .get("page_number")
                .or_else(|| page.get("page"))
                .and_then(Value::as_u64)
                .unwrap_or((idx + 1) as u64);
            (idx, page_num, page)
        })
        .collect();
    // Preserve input order when page numbers match or are absent; fix out-of-order responses.
    indexed_pages.sort_by_key(|&(idx, page_num, _)| (page_num, idx));

    let mut pages = Vec::with_capacity(indexed_pages.len());
    let mut rendered_pages = Vec::with_capacity(indexed_pages.len());

    for (_, _, page) in indexed_pages {
        let width_px = json_f64(page, &["page_width", "width"])
            .filter(|w| *w > 0.0)
            .map(|w| w.round() as u32);
        let height_px = json_f64(page, &["page_height", "height"])
            .filter(|h| *h > 0.0)
            .map(|h| h.round() as u32);
        rendered_pages.push((width_px.unwrap_or(0), height_px.unwrap_or(0)));

        let mut boxes = Vec::new();
        if let Some(items) = page.get("items").and_then(Value::as_array) {
            for item in items {
                let Some(item_type) = item
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let Some(coordinate) = extract_item_bbox(item, 0) else {
                    continue;
                };
                let label = map_llamaparse_label(item_type);
                let text = extract_item_text(item, 0);
                let caption = extract_item_caption(item);
                boxes.push(LayoutRemoteBox {
                    cls_id: -1,
                    label,
                    score: 1.0,
                    coordinate,
                    text,
                    caption,
                });
            }
        }

        pages.push(LayoutRemotePageResult {
            boxes,
            width_px,
            height_px,
        });
    }

    Ok(LayoutRemoteAnalyzePdfResult {
        pages,
        rendered_pages,
    })
}

/// Join non-empty `markdown.pages[]` (`markdown` or `md`) with `\n\n`.
pub fn assemble_llamaparse_markdown(result: &Value) -> String {
    if let Some(raw_pages) = result
        .get("markdown")
        .and_then(|md| md.get("pages"))
        .and_then(Value::as_array)
    {
        let mut indexed: Vec<(usize, u64, &Value)> = raw_pages
            .iter()
            .enumerate()
            .map(|(idx, page)| {
                let page_num = page
                    .get("page_number")
                    .or_else(|| page.get("page"))
                    .and_then(Value::as_u64)
                    .unwrap_or((idx + 1) as u64);
                (idx, page_num, page)
            })
            .collect();
        indexed.sort_by_key(|&(idx, page_num, _)| (page_num, idx));

        let joined = indexed
            .into_iter()
            .filter_map(|(_, _, page)| {
                page.get("markdown")
                    .or_else(|| page.get("md"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        if !joined.is_empty() {
            return joined;
        }
    }
    if let Some(full) = result
        .get("markdown_full")
        .or_else(|| result.get("markdown"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return full.to_string();
    }
    String::new()
}

/// Validate and sanitize an untrusted remote image filename into a flat, safe
/// `images/<safe_name>` or `images/<subdir>/<safe_name>` path. Rejects path
/// traversal (`..`, absolute paths, null bytes, Windows drive/stream colons).
fn safe_llamaparse_image_path_in_subdir(
    raw_name: &str,
    subdir: Option<&str>,
) -> Result<String, AppError> {
    if let Some(sub) = subdir {
        if !REGION_IMAGE_SUBDIRS.contains(&sub) {
            return Err(AppError::message(format!(
                "OCR result contains an invalid image subdirectory `{sub}`"
            )));
        }
    }
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AppError::message(
            "OCR result contains an invalid image path",
        ));
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(AppError::message(
            "OCR result contains an unsafe image path",
        ));
    }
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == ".." || part.contains(':'))
    {
        return Err(AppError::message(
            "OCR result contains an unsafe image path",
        ));
    }
    let stripped = match parts.as_slice() {
        ["images", maybe_sub, rest @ ..]
            if subdir.is_some() && !rest.is_empty() && REGION_IMAGE_SUBDIRS.contains(maybe_sub) =>
        {
            rest.join("_")
        }
        ["images", rest @ ..] if !rest.is_empty() => rest.join("_"),
        _ => parts.join("_"),
    };
    let sanitized: String = stripped
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let sanitized = sanitized.trim_start_matches('.');
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        return Err(AppError::message(
            "OCR result contains an invalid image filename",
        ));
    }
    match subdir {
        Some(sub) => Ok(format!("images/{sub}/{sanitized}")),
        None => Ok(format!("images/{sanitized}")),
    }
}

#[cfg(test)]
fn safe_llamaparse_image_path(raw_name: &str) -> Result<String, AppError> {
    safe_llamaparse_image_path_in_subdir(raw_name, None)
}

/// Allocate a unique (case-insensitive) `images/<subdir>/<safe_name>` (or
/// `images/<safe_name>` when `subdir` is `None`) path, suffixing duplicates
/// with `-2`, `-3`, … before the extension.
pub(crate) fn allocate_unique_image_path_in_subdir(
    raw_name: &str,
    subdir: Option<&str>,
    used_lower: &mut HashSet<String>,
) -> Result<String, AppError> {
    let base_path = safe_llamaparse_image_path_in_subdir(raw_name, subdir)?;
    if used_lower.insert(base_path.to_ascii_lowercase()) {
        return Ok(base_path);
    }
    let (prefix, file_part) = match base_path.rsplit_once('/') {
        Some((dir, file)) => (dir, file),
        None => ("images", base_path.as_str()),
    };
    let (stem, ext) = match file_part.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, format!(".{ext}")),
        _ => (file_part, String::new()),
    };
    let mut counter = 2u32;
    loop {
        let candidate = format!("{prefix}/{stem}-{counter}{ext}");
        if used_lower.insert(candidate.to_ascii_lowercase()) {
            return Ok(candidate);
        }
        counter += 1;
    }
}

#[cfg(test)]
fn allocate_unique_image_path(
    raw_name: &str,
    used_lower: &mut HashSet<String>,
) -> Result<String, AppError> {
    allocate_unique_image_path_in_subdir(raw_name, None, used_lower)
}

/// Intersection-over-union for `[x1, y1, x2, y2]` boxes.
pub(crate) fn bbox_iou(a: [f64; 4], b: [f64; 4]) -> f64 {
    let ix1 = a[0].max(b[0]);
    let iy1 = a[1].max(b[1]);
    let ix2 = a[2].min(b[2]);
    let iy2 = a[3].min(b[3]);
    let inter = (ix2 - ix1).max(0.0) * (iy2 - iy1).max(0.0);
    if inter <= 0.0 {
        return 0.0;
    }
    let area_a = (a[2] - a[0]).max(0.0) * (a[3] - a[1]).max(0.0);
    let area_b = (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0);
    let union = area_a + area_b - inter;
    if union <= 0.0 {
        0.0
    } else {
        inter / union
    }
}

/// Fraction of `inner` covered by `outer` for `[x1, y1, x2, y2]` boxes.
pub(crate) fn bbox_contains_ratio(outer: [f64; 4], inner: [f64; 4]) -> f64 {
    let inner_area = (inner[2] - inner[0]).max(0.0) * (inner[3] - inner[1]).max(0.0);
    if inner_area <= 0.0 {
        return 0.0;
    }
    let ix1 = outer[0].max(inner[0]);
    let iy1 = outer[1].max(inner[1]);
    let ix2 = outer[2].min(inner[2]);
    let iy2 = outer[3].min(inner[3]);
    let inter = (ix2 - ix1).max(0.0) * (iy2 - iy1).max(0.0);
    inter / inner_area
}

/// True when `target` appears inside `text` as a standalone image reference or
/// filename token (not merely a substring of a longer identifier).
pub(crate) fn text_references_image(text: &str, target: &str) -> bool {
    let needle = target.trim();
    if text.is_empty() || needle.is_empty() {
        return false;
    }
    let bytes = text.as_bytes();
    let is_boundary = |b: u8| {
        b.is_ascii_whitespace()
            || matches!(
                b,
                b'"' | b'\''
                    | b'('
                    | b')'
                    | b'<'
                    | b'>'
                    | b'['
                    | b']'
                    | b'{'
                    | b'}'
                    | b','
                    | b';'
                    | b'/'
                    | b'\\'
            )
    };
    let mut start = 0;
    while let Some(offset) = text[start..].find(needle) {
        let abs = start + offset;
        let end = abs + needle.len();
        let left_ok = abs == 0 || is_boundary(bytes[abs - 1]);
        let right_ok = end == bytes.len() || is_boundary(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + needle.chars().next().map_or(1, char::len_utf8);
    }
    false
}

fn html_table_span_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?is)<table\b[^>]*>|</table>").expect("valid table tag regex"))
}

/// Return `true` when any image reference in `targets` appears inside an HTML
/// `<table>...</table>` block in `markdown`.
pub(crate) fn is_referenced_inside_html_table(markdown: &str, targets: &[&str]) -> bool {
    if markdown.is_empty() || targets.is_empty() {
        return false;
    }
    let normalized_targets: Vec<String> = targets
        .iter()
        .map(|t| t.trim().replace('\\', "/"))
        .filter(|t| !t.is_empty())
        .collect();
    if normalized_targets.is_empty() {
        return false;
    }

    let mut depth = 0usize;
    let mut block_start = 0usize;
    for m in html_table_span_regex().find_iter(markdown) {
        let tag = m.as_str();
        if tag.len() >= 2 && tag.as_bytes()[1] == b'/' {
            if depth == 1 {
                let slice = &markdown[block_start..m.end()];
                if normalized_targets.iter().any(|target| {
                    let without_dot = target.trim_start_matches("./");
                    let without_images = without_dot.strip_prefix("images/").unwrap_or(without_dot);
                    let base = without_dot.rsplit('/').next().unwrap_or(without_dot);
                    text_references_image(slice, target)
                        || text_references_image(slice, without_dot)
                        || text_references_image(slice, without_images)
                        || (!base.is_empty() && text_references_image(slice, base))
                }) {
                    return true;
                }
            }
            depth = depth.saturating_sub(1);
        } else {
            if depth == 0 {
                block_start = m.start();
            }
            depth += 1;
        }
    }
    false
}

#[derive(Debug, Clone)]
struct ImageDescriptor {
    raw_name: String,
    presigned_url: String,
    declared_size: Option<u64>,
    subdir_hint: Option<&'static str>,
    page_number: Option<u64>,
    bbox: Option<[f64; 4]>,
}

fn infer_extension_from_url(url: &str) -> &'static str {
    let path = url::Url::parse(url)
        .ok()
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    if path.ends_with(".jpg") || path.ends_with(".jpeg") {
        ".jpg"
    } else if path.ends_with(".webp") {
        ".webp"
    } else if path.ends_with(".gif") {
        ".gif"
    } else {
        ".png"
    }
}

fn extract_descriptor_subdir_hint(img: &Value) -> Option<&'static str> {
    for key in [
        "label",
        "element_type",
        "block_type",
        "kind",
        "type",
        "image_type",
    ] {
        if let Some(val) = img.get(key).and_then(Value::as_str) {
            if let Some(sub) = body_image_subdir_for_label(val) {
                return Some(sub);
            }
        }
    }
    None
}

fn extract_image_descriptors(result: &Value) -> Vec<ImageDescriptor> {
    let Some(images) = result
        .get("images_content_metadata")
        .and_then(|meta| meta.get("images"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (index, img) in images.iter().enumerate() {
        let Some(url) = img
            .get("presigned_url")
            .or_else(|| img.get("url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        else {
            continue;
        };
        let raw_name = img
            .get("filename")
            .or_else(|| img.get("name"))
            .or_else(|| img.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("image-{}{}", index + 1, infer_extension_from_url(url)));
        let declared_size = img.get("size_bytes").and_then(Value::as_u64);
        let subdir_hint = extract_descriptor_subdir_hint(img);
        let page_number = img
            .get("page_number")
            .or_else(|| img.get("page"))
            .and_then(Value::as_u64);
        let bbox = img
            .get("bbox")
            .or_else(|| img.get("bBox"))
            .and_then(parse_bbox_value);
        out.push(ImageDescriptor {
            raw_name,
            presigned_url: url.to_string(),
            declared_size,
            subdir_hint,
            page_number,
            bbox,
        });
    }
    out
}

#[derive(Default)]
struct LlamaParseItemImageIndex {
    /// Exact ref key (filename / normalized path / URL) -> subdir.
    by_ref: HashMap<String, &'static str>,
    /// Basename -> subdir (only unambiguous basenames).
    by_basename: HashMap<String, Option<&'static str>>,
    /// Per-page semantic items with bboxes for geometric fallback.
    by_page_bbox: HashMap<u64, Vec<([f64; 4], &'static str)>>,
    /// Page item text snippets paired with their enclosing semantic subdir.
    text_spans: Vec<(String, &'static str)>,
}

impl LlamaParseItemImageIndex {
    fn record_ref(&mut self, raw: &str, subdir: &'static str) {
        let normalized = raw.trim().replace('\\', "/");
        if normalized.is_empty() {
            return;
        }
        let without_dot = normalized.trim_start_matches("./");
        let without_images = without_dot.strip_prefix("images/").unwrap_or(without_dot);
        for key in [normalized.as_str(), without_dot, without_images] {
            if !key.is_empty() {
                self.by_ref.entry(key.to_string()).or_insert(subdir);
            }
        }
        if let Some(base) = without_dot.rsplit('/').next().filter(|s| !s.is_empty()) {
            self.by_basename
                .entry(base.to_string())
                .and_modify(|slot| {
                    if *slot != Some(subdir) {
                        *slot = None;
                    }
                })
                .or_insert(Some(subdir));
        }
    }

    fn from_result(result: &Value) -> Self {
        let mut index = Self::default();
        let Some(raw_pages) = result
            .get("items")
            .and_then(|items| items.get("pages"))
            .and_then(Value::as_array)
        else {
            return index;
        };
        for (idx, page) in raw_pages.iter().enumerate() {
            let page_num = page
                .get("page_number")
                .or_else(|| page.get("page"))
                .and_then(Value::as_u64)
                .unwrap_or((idx + 1) as u64);
            if let Some(items) = page.get("items").and_then(Value::as_array) {
                for item in items {
                    index.visit_item(item, page_num, None, 0);
                }
            }
        }
        index
    }

    fn visit_item(
        &mut self,
        item: &Value,
        page_num: u64,
        parent_subdir: Option<&'static str>,
        depth: usize,
    ) {
        let own_subdir = item
            .get("type")
            .and_then(Value::as_str)
            .and_then(body_image_subdir_for_label);
        let subdir = match (parent_subdir, own_subdir) {
            (Some(parent), Some("figures")) if parent != "figures" => Some(parent),
            (_, Some(own)) => Some(own),
            (Some(parent), None) => Some(parent),
            (None, None) => None,
        };
        if let Some(sub) = subdir {
            if own_subdir.is_some() {
                if let Some(bbox) = item
                    .get("bbox")
                    .or_else(|| item.get("bBox"))
                    .and_then(parse_bbox_value)
                {
                    self.by_page_bbox
                        .entry(page_num)
                        .or_default()
                        .push((bbox, sub));
                }
            }
            for key in [
                "filename",
                "name",
                "image",
                "image_name",
                "img_path",
                "image_url",
                "url",
                "presigned_url",
            ] {
                if let Some(value) = item.get(key).and_then(Value::as_str) {
                    self.record_ref(value, sub);
                }
            }
            for key in ["md", "value", "text"] {
                if let Some(text) = item.get(key).and_then(Value::as_str) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        self.text_spans.push((trimmed.to_string(), sub));
                    }
                }
            }
        }
        if depth >= MAX_NESTED_ITEM_DEPTH {
            return;
        }
        if let Some(children) = item.get("items").and_then(Value::as_array) {
            for child in children {
                self.visit_item(child, page_num, subdir, depth + 1);
            }
        }
    }

    fn classify(&self, descriptor: &ImageDescriptor) -> Option<&'static str> {
        let normalized = descriptor.raw_name.trim().replace('\\', "/");
        let without_dot = normalized.trim_start_matches("./");
        let without_images = without_dot.strip_prefix("images/").unwrap_or(without_dot);
        for key in [
            descriptor.presigned_url.as_str(),
            normalized.as_str(),
            without_dot,
            without_images,
        ] {
            if let Some(&sub) = self.by_ref.get(key) {
                return Some(sub);
            }
        }
        if let Some(base) = without_dot.rsplit('/').next().filter(|s| !s.is_empty()) {
            if let Some(Some(sub)) = self.by_basename.get(base) {
                return Some(*sub);
            }
        }
        let base = without_dot.rsplit('/').next().unwrap_or(without_dot);
        for (text, sub) in &self.text_spans {
            if (!descriptor.presigned_url.is_empty() && text.contains(&descriptor.presigned_url))
                || text_references_image(text, without_dot)
                || text_references_image(text, without_images)
                || (!base.is_empty() && text_references_image(text, base))
            {
                return Some(*sub);
            }
        }
        if let (Some(page_num), Some(bbox)) = (descriptor.page_number, descriptor.bbox) {
            if let Some(candidates) = self.by_page_bbox.get(&page_num) {
                let best = candidates
                    .iter()
                    .filter_map(|&(cand_bbox, sub)| {
                        let iou = bbox_iou(cand_bbox, bbox);
                        (iou >= 0.7).then_some((iou, sub))
                    })
                    .max_by(|a, b| a.0.total_cmp(&b.0));
                if let Some((_, sub)) = best {
                    return Some(sub);
                }
            }
        }
        None
    }
}

fn classify_llamaparse_image_subdir(
    item_index: &LlamaParseItemImageIndex,
    raw_markdown: &str,
    descriptor: &ImageDescriptor,
) -> Option<&'static str> {
    if let Some(sub) = descriptor.subdir_hint {
        return Some(sub);
    }
    if let Some(sub) = item_index.classify(descriptor) {
        return Some(sub);
    }
    if is_referenced_inside_html_table(
        raw_markdown,
        &[
            descriptor.raw_name.as_str(),
            descriptor.presigned_url.as_str(),
        ],
    ) {
        return Some("tables");
    }
    body_image_subdir_for_name(&descriptor.raw_name)
}

#[derive(Debug, Clone)]
pub(crate) struct ImageRewrite {
    pub(crate) raw_name: String,
    pub(crate) presigned_url: String,
    pub(crate) relative_path: String,
}

fn build_rewrite_lookup(rewrites: &[ImageRewrite]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut basename_counts: HashMap<String, usize> = HashMap::new();
    for rw in rewrites {
        let normalized = rw.raw_name.trim().replace('\\', "/");
        if let Some(base) = normalized.rsplit('/').next().filter(|s| !s.is_empty()) {
            *basename_counts.entry(base.to_string()).or_insert(0) += 1;
        }
    }

    for rw in rewrites {
        let target = &rw.relative_path;
        if !rw.presigned_url.is_empty() {
            map.insert(rw.presigned_url.clone(), target.clone());
        }
        let raw = rw.raw_name.trim();
        if raw.is_empty() {
            continue;
        }
        let normalized = raw.replace('\\', "/");
        let without_dot = normalized.trim_start_matches("./");
        let without_images = without_dot.strip_prefix("images/").unwrap_or(without_dot);

        for candidate in [
            raw.to_string(),
            normalized.clone(),
            without_dot.to_string(),
            format!("./{without_dot}"),
            without_images.to_string(),
            format!("images/{without_images}"),
            without_dot.replace(' ', "%20"),
            without_images.replace(' ', "%20"),
        ] {
            if !candidate.is_empty() {
                map.entry(candidate).or_insert_with(|| target.clone());
            }
        }
        if without_dot.starts_with("imgs/") {
            map.entry(format!("/{without_dot}"))
                .or_insert_with(|| target.clone());
        }

        if let Some(base) = normalized.rsplit('/').next().filter(|s| !s.is_empty()) {
            if basename_counts.get(base) == Some(&1) {
                map.entry(base.to_string())
                    .or_insert_with(|| target.clone());
                map.entry(format!("./{base}"))
                    .or_insert_with(|| target.clone());
                map.entry(format!("images/{base}"))
                    .or_insert_with(|| target.clone());
            }
        }
    }
    map
}

fn resolve_rewrite<'a>(dest: &str, lookup: &'a HashMap<String, String>) -> Option<&'a str> {
    let trimmed = dest.trim();
    if let Some(mapped) = lookup.get(trimmed) {
        return Some(mapped.as_str());
    }
    let normalized = trimmed.replace('\\', "/");
    if let Some(mapped) = lookup.get(&normalized) {
        return Some(mapped.as_str());
    }
    if let Some(stripped) = normalized.strip_prefix("./") {
        if let Some(mapped) = lookup.get(stripped) {
            return Some(mapped.as_str());
        }
    }
    let decoded = urlencoding::decode(trimmed).ok()?;
    if decoded != trimmed {
        if let Some(mapped) = lookup.get(decoded.as_ref()) {
            return Some(mapped.as_str());
        }
    }
    None
}

/// Rewrite Markdown `![alt](target)` and HTML `<img ... src="target">` image
/// references whose targets match a downloaded OCR asset (by presigned
/// URL or filename) to its portable `images/<safe_name>` path.
pub(crate) fn rewrite_markdown_image_refs(markdown: &str, rewrites: &[ImageRewrite]) -> String {
    if rewrites.is_empty() || markdown.is_empty() {
        return markdown.to_string();
    }
    let lookup = build_rewrite_lookup(rewrites);
    let md_rewritten = rewrite_markdown_images(markdown, &lookup);
    rewrite_html_img_srcs(&md_rewritten, &lookup)
}

fn rewrite_markdown_images(input: &str, lookup: &HashMap<String, String>) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            // Find matching `]` for alt text, respecting escapes and nested brackets.
            let mut j = i + 2;
            let mut bracket_depth = 1usize;
            while j < bytes.len() && bracket_depth > 0 {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 2;
                    continue;
                }
                match bytes[j] {
                    b'[' => bracket_depth += 1,
                    b']' => bracket_depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            // `j` is now just past `]` if `bracket_depth == 0`.
            if bracket_depth == 0 && j < bytes.len() && bytes[j] == b'(' {
                let open_paren = j;
                let mut k = open_paren + 1;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                let parsed = if k < bytes.len() && bytes[k] == b'<' {
                    // Angle-bracket destination: `![alt](<dest> "title")`
                    let dest_start = k + 1;
                    let mut m = dest_start;
                    while m < bytes.len() && bytes[m] != b'>' && bytes[m] != b'\n' {
                        if bytes[m] == b'\\' && m + 1 < bytes.len() {
                            m += 2;
                            continue;
                        }
                        m += 1;
                    }
                    if m < bytes.len() && bytes[m] == b'>' {
                        let dest_end = m;
                        let mut end_paren = m + 1;
                        while end_paren < bytes.len()
                            && bytes[end_paren] != b')'
                            && bytes[end_paren] != b'\n'
                        {
                            end_paren += 1;
                        }
                        if end_paren < bytes.len() && bytes[end_paren] == b')' {
                            Some((
                                &input[dest_start..dest_end],
                                &input[m + 1..end_paren],
                                end_paren,
                            ))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    // Bare destination: `![alt](dest "title")`, allowing balanced parens in URLs.
                    let dest_start = k;
                    let mut m = dest_start;
                    let mut paren_depth = 0usize;
                    while m < bytes.len() {
                        let b = bytes[m];
                        if b == b'\\' && m + 1 < bytes.len() {
                            m += 2;
                            continue;
                        }
                        if b.is_ascii_whitespace() {
                            break;
                        }
                        if b == b'(' {
                            paren_depth += 1;
                        } else if b == b')' {
                            if paren_depth == 0 {
                                break;
                            }
                            paren_depth -= 1;
                        }
                        m += 1;
                    }
                    let dest_end = m;
                    let mut end_paren = dest_end;
                    let mut title_depth = 0usize;
                    while end_paren < bytes.len() {
                        let b = bytes[end_paren];
                        if b == b'\\' && end_paren + 1 < bytes.len() {
                            end_paren += 2;
                            continue;
                        }
                        if b == b'\n' {
                            break;
                        }
                        if b == b'(' {
                            title_depth += 1;
                        } else if b == b')' {
                            if title_depth == 0 {
                                break;
                            }
                            title_depth -= 1;
                        }
                        end_paren += 1;
                    }
                    if end_paren < bytes.len() && bytes[end_paren] == b')' && dest_end > dest_start
                    {
                        Some((
                            &input[dest_start..dest_end],
                            &input[dest_end..end_paren],
                            end_paren,
                        ))
                    } else {
                        None
                    }
                };

                if let Some((dest, trailing, end_paren)) = parsed {
                    if let Some(replacement) = resolve_rewrite(dest, lookup) {
                        out.push_str(&input[i..=open_paren]);
                        out.push_str(replacement);
                        out.push_str(trailing);
                        out.push(')');
                        i = end_paren + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn html_img_src_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)')"#)
            .expect("valid img src regex")
    })
}

fn rewrite_html_img_srcs(input: &str, lookup: &HashMap<String, String>) -> String {
    html_img_src_regex()
        .replace_all(input, |caps: &regex::Captures<'_>| {
            let prefix = caps.get(1).map_or("", |m| m.as_str());
            let (quote, raw_src) = if let Some(m) = caps.get(2) {
                ('"', m.as_str())
            } else if let Some(m) = caps.get(3) {
                ('\'', m.as_str())
            } else {
                return caps[0].to_string();
            };
            let unescaped = raw_src.replace("&amp;", "&");
            if let Some(replacement) =
                resolve_rewrite(raw_src, lookup).or_else(|| resolve_rewrite(&unescaped, lookup))
            {
                format!("{prefix}{quote}{replacement}{quote}")
            } else {
                caps[0].to_string()
            }
        })
        .into_owned()
}

pub(crate) async fn download_capped_image(
    client: &reqwest::Client,
    url: &str,
    relative_path: &str,
    declared_size: Option<u64>,
    total_bytes: &mut u64,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<Option<Vec<u8>>, AppError> {
    if let Some(size) = declared_size {
        if size > max_entry_bytes {
            return Err(AppError::message(format!(
                "OCR result image `{relative_path}` is too large"
            )));
        }
        if total_bytes.saturating_add(size) > max_total_bytes {
            return Err(AppError::message("OCR result images are too large"));
        }
    }
    // Presigned URLs carry their own credentials; never attach the provider token.
    let response = match client.get(url).send().await {
        Ok(resp) => resp,
        Err(error) => {
            log::warn!(
                target: "agentero::layout::hosted",
                "OCR image download failed for `{relative_path}`: {error}"
            );
            return Ok(None);
        }
    };
    let status = response.status();
    if !status.is_success() {
        log::warn!(
            target: "agentero::layout::hosted",
            "OCR image download failed for `{relative_path}` (HTTP {status})"
        );
        return Ok(None);
    }
    if let Some(content_len) = response.content_length() {
        if content_len > max_entry_bytes {
            return Err(AppError::message(format!(
                "OCR result image `{relative_path}` is too large"
            )));
        }
        if total_bytes.saturating_add(content_len) > max_total_bytes {
            return Err(AppError::message("OCR result images are too large"));
        }
    }
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| {
        AppError::message(format!(
            "OCR result image `{relative_path}` read failed: {e}"
        ))
    })? {
        if (bytes.len() as u64).saturating_add(chunk.len() as u64) > max_entry_bytes {
            return Err(AppError::message(format!(
                "OCR result image `{relative_path}` is too large"
            )));
        }
        if total_bytes
            .saturating_add(bytes.len() as u64)
            .saturating_add(chunk.len() as u64)
            > max_total_bytes
        {
            return Err(AppError::message("OCR result images are too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    *total_bytes = total_bytes
        .checked_add(bytes.len() as u64)
        .ok_or_else(|| AppError::message("OCR result images are too large"))?;
    if *total_bytes > max_total_bytes {
        return Err(AppError::message("OCR result images are too large"));
    }
    Ok(Some(bytes))
}

/// Build a portable Markdown + `images/` bundle from an expanded LlamaParse v2
/// result: joins `markdown.pages[]`, downloads presigned images under strict
/// size caps, places categorized assets under `images/{figures,tables,algorithms,formulas}/`
/// (falling back to `images/<safe_name>` when unclassified), and rewrites
/// markdown image references so `PAPER.md` works offline after presigned URLs expire.
pub async fn read_llamaparse_markdown_bundle(
    result: &Value,
    cancel: super::CancelFn<'_>,
) -> Result<LlamaParseMarkdownBundle, AppError> {
    read_llamaparse_markdown_bundle_with_limits(
        result,
        cancel,
        MAX_BODY_IMAGE_ENTRY_BYTES,
        MAX_BODY_IMAGE_BYTES,
    )
    .await
}

async fn read_llamaparse_markdown_bundle_with_limits(
    result: &Value,
    cancel: super::CancelFn<'_>,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<LlamaParseMarkdownBundle, AppError> {
    let raw_markdown = assemble_llamaparse_markdown(result);
    let descriptors = extract_image_descriptors(result);
    if descriptors.is_empty() {
        return Ok(LlamaParseMarkdownBundle {
            markdown: raw_markdown,
            assets: Vec::new(),
        });
    }

    let item_index = LlamaParseItemImageIndex::from_result(result);
    let client = http::client(LLAMAPARSE_REQUEST_TIMEOUT)?;
    let mut assets = Vec::new();
    let mut rewrites = Vec::new();
    let mut used_lower = HashSet::new();
    let mut total_bytes = 0u64;

    for descriptor in descriptors {
        if cancel() {
            return Err(AppError::message(CANCELLED_MESSAGE));
        }
        let subdir = classify_llamaparse_image_subdir(&item_index, &raw_markdown, &descriptor);
        let relative_path =
            allocate_unique_image_path_in_subdir(&descriptor.raw_name, subdir, &mut used_lower)?;
        let Some(bytes) = download_capped_image(
            &client,
            &descriptor.presigned_url,
            &relative_path,
            descriptor.declared_size,
            &mut total_bytes,
            max_entry_bytes,
            max_total_bytes,
        )
        .await?
        else {
            continue;
        };
        rewrites.push(ImageRewrite {
            raw_name: descriptor.raw_name,
            presigned_url: descriptor.presigned_url,
            relative_path: relative_path.clone(),
        });
        assets.push(LlamaParseMarkdownAsset {
            relative_path,
            bytes,
        });
    }

    let markdown = rewrite_markdown_image_refs(&raw_markdown, &rewrites);
    Ok(LlamaParseMarkdownBundle { markdown, assets })
}

fn classify_probe_response(
    status: StatusCode,
    body: &str,
) -> Result<LayoutRemoteProbeResult, AppError> {
    if status.is_success() {
        let parsed: Value = serde_json::from_str(body).map_err(|_| {
            AppError::message(format!(
                "LlamaParse probe failed (HTTP {status}): unexpected non-JSON response: {}",
                http::http_err_snippet(body.trim())
            ))
        })?;
        if !parsed.is_object() {
            return Err(AppError::message(format!(
                "LlamaParse probe failed (HTTP {status}): unexpected JSON response"
            )));
        }
        return Ok(LayoutRemoteProbeResult {
            job_id: "llamaparse-probe-ok".to_string(),
            models: None,
        });
    }
    Err(http_api_error("probe", status, body))
}

/// Zero-credit connectivity probe: `GET {base}/api/v2/parse?page_size=1`
/// verifies the endpoint and Bearer API key without creating a parse job.
async fn probe(
    credentials: &HostedProviderCredentials,
    _args: LayoutRemoteProbeArgs,
) -> Result<LayoutRemoteProbeResult, AppError> {
    let (base, auth) = resolve_target(credentials)?;
    let client = http::client(Duration::from_secs(30))?;
    let response = client
        .get(format!("{base}/api/v2/parse"))
        .query(&[("page_size", "1")])
        .header("Authorization", &auth)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| AppError::message(format!("LlamaParse probe failed: {e}")))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| AppError::message(format!("LlamaParse probe read failed: {e}")))?;
    classify_probe_response(status, &text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn resolves_default_and_custom_base_urls_and_tier() {
        assert!(resolve_target(&HostedProviderCredentials::default()).is_err());

        let (base, auth) = resolve_target(&HostedProviderCredentials {
            api_key: Some("  llx-secret  ".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(base, LLAMAPARSE_BASE_URL);
        assert_eq!(auth, "Bearer llx-secret");

        let (eu_base, _) = resolve_target(&HostedProviderCredentials {
            api_key: Some("llx-eu".into()),
            base_url: Some(" https://api.cloud.eu.llamaindex.ai/ ".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(eu_base, "https://api.cloud.eu.llamaindex.ai");

        assert!(resolve_target(&HostedProviderCredentials {
            api_key: Some("llx-bad".into()),
            base_url: Some("ftp://invalid.example".into()),
            ..Default::default()
        })
        .is_err());

        assert_eq!(
            resolve_tier(&HostedProviderCredentials::default()),
            LLAMAPARSE_DEFAULT_TIER
        );
        assert_eq!(
            resolve_tier(&HostedProviderCredentials {
                model: Some("  agentic_plus  ".into()),
                ..Default::default()
            }),
            "agentic_plus"
        );
    }

    #[test]
    fn maps_llamaparse_types_to_desktop_label_vocabulary() {
        assert_eq!(map_llamaparse_label("heading"), "paragraph_title");
        assert_eq!(map_llamaparse_label("HEADING"), "paragraph_title");
        assert_eq!(map_llamaparse_label("text"), "text");
        assert_eq!(map_llamaparse_label("list"), "text");
        assert_eq!(map_llamaparse_label("link"), "text");
        assert_eq!(map_llamaparse_label("table"), "table");
        assert_eq!(map_llamaparse_label("image"), "image");
        assert_eq!(map_llamaparse_label("code"), "algorithm");
        // Running page headers MUST NOT map to `"header"` (section heading).
        assert_eq!(map_llamaparse_label("header"), "discarded");
        assert_eq!(map_llamaparse_label("footer"), "footer");
        assert_eq!(map_llamaparse_label("CustomBlock"), "customblock");
    }

    #[test]
    fn parses_items_single_and_multi_bbox_page_sizes_labels_and_captions() {
        let payload = json!({
            "items": {
                "pages": [
                    {
                        "page_number": 2,
                        "width": 595.28,
                        "height": 841.89,
                        "items": [
                            {
                                "type": "code",
                                "bBox": { "x": 50.0, "y": 100.0, "width": 400.0, "height": 120.0 },
                                "md": "```python\nprint(1)\n```"
                            }
                        ]
                    },
                    {
                        "page_number": 1,
                        "page_width": 612.0,
                        "page_height": 792.0,
                        "items": [
                            {
                                "type": "header",
                                "bbox": [{ "x": 40.0, "y": 10.0, "w": 500.0, "h": 15.0 }],
                                "value": "Proceedings of ICML 2026",
                                "items": [
                                    { "type": "text", "value": "Running header" }
                                ]
                            },
                            {
                                "type": "heading",
                                "level": 1,
                                "bbox": { "x": 72.0, "y": 80.0, "w": 300.0, "h": 24.0 },
                                "value": "1 Introduction",
                                "md": "# 1 Introduction"
                            },
                            {
                                "type": "text",
                                "bbox": [
                                    { "x": 72.0, "y": 120.0, "w": 200.0, "h": 14.0 },
                                    { "x": 72.0, "y": 138.0, "w": 450.0, "h": 14.0 }
                                ],
                                "value": "First line and second line."
                            },
                            {
                                "type": "list",
                                "items": [
                                    { "type": "text", "value": "Item A", "bbox": { "x": 80.0, "y": 180.0, "w": 120.0, "h": 12.0 } },
                                    { "type": "text", "value": "Item B", "bbox": { "x": 80.0, "y": 200.0, "w": 150.0, "h": 12.0 } }
                                ]
                            },
                            {
                                "type": "image",
                                "bbox": [{ "x": 100.0, "y": 250.0, "w": 400.0, "h": 200.0 }],
                                "caption": "Figure 1: System overview."
                            },
                            {
                                "type": "footer",
                                "bbox": { "x": 280.0, "y": 760.0, "w": 50.0, "h": 12.0 },
                                "value": "1"
                            },
                            {
                                "type": "text",
                                "bbox": { "x": 10.0, "y": 10.0, "w": 0.0, "h": 20.0 },
                                "value": "Zero-width ignored"
                            }
                        ]
                    }
                ]
            }
        });

        let layout = parse_llamaparse_layout(&payload).unwrap();
        assert_eq!(layout.pages.len(), 2);
        assert_eq!(layout.rendered_pages, vec![(612, 792), (595, 842)]);

        // Page 1 sorted before page 2 by page_number.
        let p1 = &layout.pages[0];
        assert_eq!(p1.width_px, Some(612));
        assert_eq!(p1.height_px, Some(792));
        assert_eq!(p1.boxes.len(), 6);

        assert_eq!(p1.boxes[0].label, "discarded");
        assert_eq!(p1.boxes[0].coordinate, [40.0, 10.0, 540.0, 25.0]);

        assert_eq!(p1.boxes[1].label, "paragraph_title");
        assert_eq!(p1.boxes[1].coordinate, [72.0, 80.0, 372.0, 104.0]);
        assert_eq!(p1.boxes[1].text.as_deref(), Some("1 Introduction"));

        // Multi-bbox union: [72, 120] .. [72+450, 138+14] = [72, 120, 522, 152].
        assert_eq!(p1.boxes[2].label, "text");
        assert_eq!(p1.boxes[2].coordinate, [72.0, 120.0, 522.0, 152.0]);

        // List with nested items: union bbox & joined text.
        assert_eq!(p1.boxes[3].label, "text");
        assert_eq!(p1.boxes[3].coordinate, [80.0, 180.0, 230.0, 212.0]);
        assert_eq!(p1.boxes[3].text.as_deref(), Some("Item A\nItem B"));

        // Image caption populated.
        assert_eq!(p1.boxes[4].label, "image");
        assert_eq!(p1.boxes[4].coordinate, [100.0, 250.0, 500.0, 450.0]);
        assert_eq!(
            p1.boxes[4].caption.as_deref(),
            Some("Figure 1: System overview.")
        );

        assert_eq!(p1.boxes[5].label, "footer");

        // Page 2 with `bBox` + `width`/`height` fields.
        let p2 = &layout.pages[1];
        assert_eq!(p2.width_px, Some(595));
        assert_eq!(p2.height_px, Some(842));
        assert_eq!(p2.boxes.len(), 1);
        assert_eq!(p2.boxes[0].label, "algorithm");
        assert_eq!(p2.boxes[0].coordinate, [50.0, 100.0, 450.0, 220.0]);
        assert_eq!(
            p2.boxes[0].text.as_deref(),
            Some("```python\nprint(1)\n```")
        );
    }

    #[test]
    fn assembles_markdown_pages_skipping_empty_and_respecting_page_number() {
        let payload = json!({
            "markdown": {
                "pages": [
                    { "page_number": 3, "md": "Page three." },
                    { "page_number": 2, "markdown": "   " },
                    { "page_number": 1, "markdown": "# Title\n\nIntro" }
                ]
            }
        });
        assert_eq!(
            assemble_llamaparse_markdown(&payload),
            "# Title\n\nIntro\n\nPage three."
        );
    }

    #[test]
    fn sanitizes_image_paths_rejects_traversal_and_dedupes_duplicates() {
        assert_eq!(
            safe_llamaparse_image_path("page_1_img_0.png").unwrap(),
            "images/page_1_img_0.png"
        );
        assert_eq!(
            safe_llamaparse_image_path("images/fig 1 (a).jpg").unwrap(),
            "images/fig_1__a_.jpg"
        );
        assert_eq!(
            safe_llamaparse_image_path("nested/sub/fig.png").unwrap(),
            "images/nested_sub_fig.png"
        );
        for unsafe_path in [
            "",
            "../secret.png",
            "images/../../etc/passwd",
            "/etc/passwd",
            "C:\\Windows\\win.ini",
            "foo\0bar.png",
            "a//b.png",
            "...",
        ] {
            assert!(
                safe_llamaparse_image_path(unsafe_path).is_err(),
                "expected `{unsafe_path}` to be rejected"
            );
        }

        let mut used = HashSet::new();
        assert_eq!(
            allocate_unique_image_path("fig.png", &mut used).unwrap(),
            "images/fig.png"
        );
        assert_eq!(
            allocate_unique_image_path("fig.png", &mut used).unwrap(),
            "images/fig-2.png"
        );
        // Case-insensitive collision on macOS/Windows filesystems.
        assert_eq!(
            allocate_unique_image_path("FIG.PNG", &mut used).unwrap(),
            "images/FIG-3.PNG"
        );
    }

    #[test]
    fn rewrites_markdown_and_html_image_references_without_touching_prose() {
        let rewrites = vec![
            ImageRewrite {
                raw_name: "page_1_img_0.png".into(),
                presigned_url: "https://storage.example/bucket/page_1_img_0.png?sig=abc&exp=1"
                    .into(),
                relative_path: "images/page_1_img_0.png".into(),
            },
            ImageRewrite {
                raw_name: "fig 2.jpg".into(),
                presigned_url: "https://storage.example/bucket/fig2.jpg?sig=xyz".into(),
                relative_path: "images/fig_2.jpg".into(),
            },
        ];
        let md = concat!(
            "Mention page_1_img_0.png in prose.\n\n",
            "![Fig 1](page_1_img_0.png \"Overview\")\n",
            "![Fig 1 url](https://storage.example/bucket/page_1_img_0.png?sig=abc&exp=1)\n",
            "![Fig 2](<./fig 2.jpg>)\n",
            "<img src=\"https://storage.example/bucket/page_1_img_0.png?sig=abc&amp;exp=1\" alt=\"H\" />\n",
            "![External](https://other.example/keep.png)"
        );
        let rewritten = rewrite_markdown_image_refs(md, &rewrites);
        assert!(rewritten.contains("Mention page_1_img_0.png in prose."));
        assert!(rewritten.contains("![Fig 1](images/page_1_img_0.png \"Overview\")"));
        assert!(rewritten.contains("![Fig 1 url](images/page_1_img_0.png)"));
        assert!(rewritten.contains("![Fig 2](images/fig_2.jpg)"));
        assert!(rewritten.contains("<img src=\"images/page_1_img_0.png\" alt=\"H\" />"));
        assert!(rewritten.contains("![External](https://other.example/keep.png)"));
    }

    #[test]
    fn classifies_job_statuses_case_insensitively() {
        for done in ["COMPLETED", "completed", "Success", "PARTIAL_SUCCESS"] {
            assert_eq!(classify_job_status(done), JobStatus::Done, "{done}");
        }
        for failed in ["FAILED", "error"] {
            assert_eq!(classify_job_status(failed), JobStatus::Failed, "{failed}");
        }
        for cancelled in ["CANCELLED", "canceled"] {
            assert_eq!(
                classify_job_status(cancelled),
                JobStatus::Cancelled,
                "{cancelled}"
            );
        }
        for active in ["PENDING", "running", "PROCESSING", "queued", ""] {
            assert_eq!(
                classify_job_status(active),
                JobStatus::InProgress,
                "{active}"
            );
        }
    }

    #[test]
    fn classifies_probe_responses_for_success_auth_errors_and_http_errors() {
        let ok = classify_probe_response(StatusCode::OK, r#"{"items":[],"total_size":0}"#)
            .expect("200 JSON must probe green");
        assert_eq!(ok.job_id, "llamaparse-probe-ok");

        for code in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN] {
            let err = classify_probe_response(code, r#"{"detail":"Invalid API key"}"#)
                .unwrap_err()
                .to_string();
            assert!(err.contains("invalid API key"), "{err}");
        }

        let server_err = classify_probe_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"detail":"upstream overloaded"}"#,
        )
        .unwrap_err()
        .to_string();
        assert!(
            server_err.contains("500") && server_err.contains("upstream overloaded"),
            "{server_err}"
        );

        let html_200 = classify_probe_response(StatusCode::OK, "<html>not api</html>")
            .unwrap_err()
            .to_string();
        assert!(html_200.contains("non-JSON"), "{html_200}");
    }

    fn spawn_static_image_server(responses: Vec<(&'static str, Vec<u8>)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..responses.len() {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                // Verify presigned download never receives Authorization header.
                assert!(
                    !req.to_ascii_lowercase().contains("authorization:"),
                    "presigned image request leaked auth header: {req}"
                );
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                if let Some((_, body)) = responses.iter().find(|(p, _)| *p == path) {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                } else {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn downloads_images_rewrites_markdown_and_enforces_size_caps() {
        let base = spawn_static_image_server(vec![
            ("/img1.png", vec![1u8; 10]),
            ("/img2.png", vec![2u8; 10]),
        ]);
        let result = json!({
            "markdown": {
                "pages": [
                    { "page_number": 1, "markdown": format!("![A]({base}/img1.png)\n\n![B](img2.png)") }
                ]
            },
            "images_content_metadata": {
                "images": [
                    { "filename": "img1.png", "presigned_url": format!("{base}/img1.png") },
                    { "filename": "img2.png", "presigned_url": format!("{base}/img2.png") }
                ]
            }
        });

        let bundle = read_llamaparse_markdown_bundle_with_limits(&result, &|| false, 32, 64)
            .await
            .unwrap();
        assert_eq!(bundle.assets.len(), 2);
        assert_eq!(bundle.assets[0].relative_path, "images/figures/img1.png");
        assert_eq!(bundle.assets[1].relative_path, "images/figures/img2.png");
        assert_eq!(
            bundle.markdown,
            "![A](images/figures/img1.png)\n\n![B](images/figures/img2.png)"
        );

        // Single-entry size cap exceeded (10 > 8).
        let base_entry = spawn_static_image_server(vec![("/big.png", vec![9u8; 10])]);
        let big_entry = json!({
            "markdown": { "pages": [{ "page_number": 1, "markdown": "![Big](big.png)" }] },
            "images_content_metadata": {
                "images": [{ "filename": "big.png", "presigned_url": format!("{base_entry}/big.png") }]
            }
        });
        let err = read_llamaparse_markdown_bundle_with_limits(&big_entry, &|| false, 8, 64)
            .await
            .err()
            .expect("single-entry cap must fail");
        assert!(err.to_string().contains("too large"), "{err}");

        // Aggregate size cap exceeded (10 + 10 > 15).
        let base_total =
            spawn_static_image_server(vec![("/a.png", vec![1u8; 10]), ("/b.png", vec![2u8; 10])]);
        let big_total = json!({
            "markdown": { "pages": [{ "page_number": 1, "markdown": "ok" }] },
            "images_content_metadata": {
                "images": [
                    { "filename": "a.png", "presigned_url": format!("{base_total}/a.png") },
                    { "filename": "b.png", "presigned_url": format!("{base_total}/b.png") }
                ]
            }
        });
        let err = read_llamaparse_markdown_bundle_with_limits(&big_total, &|| false, 12, 15)
            .await
            .err()
            .expect("aggregate cap must fail");
        assert!(err.to_string().contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn categorizes_llamaparse_assets_into_subfolders_and_rewrites_links() {
        let base = spawn_static_image_server(vec![
            ("/page_1_img_0.png", vec![1u8; 4]),
            ("/page_2_img_0.png", vec![2u8; 4]),
            ("/bbox_table.png", vec![3u8; 4]),
            ("/alg_1.png", vec![4u8; 4]),
            ("/eq_1.png", vec![5u8; 4]),
            ("/page_1.jpg", vec![6u8; 4]),
            ("/deadbeef.png", vec![7u8; 4]),
        ]);
        let result = json!({
            "markdown": {
                "pages": [
                    {
                        "page_number": 1,
                        "markdown": format!(
                            "![Fig]({base}/page_1_img_0.png)\n\n![Tab](page_2_img_0.png)\n\n![BBoxTab](bbox_table.png)\n\n![Alg](alg_1.png)\n\n![Eq](eq_1.png)\n\n![Shot](page_1.jpg)\n\n![Raw](deadbeef.png)"
                        )
                    }
                ]
            },
            "items": {
                "pages": [
                    {
                        "page_number": 1,
                        "items": [
                            { "type": "image", "md": "![Fig](page_1_img_0.png)" },
                            { "type": "table", "md": "![Tab](page_2_img_0.png)" },
                            { "type": "table", "bbox": { "x": 10.0, "y": 20.0, "w": 100.0, "h": 50.0 } },
                            { "type": "code", "md": "![Alg](alg_1.png)" },
                            { "type": "equation", "md": "![Eq](eq_1.png)" }
                        ]
                    }
                ]
            },
            "images_content_metadata": {
                "images": [
                    { "filename": "page_1_img_0.png", "image_type": "layout", "presigned_url": format!("{base}/page_1_img_0.png") },
                    { "filename": "page_2_img_0.png", "image_type": "layout", "presigned_url": format!("{base}/page_2_img_0.png") },
                    { "filename": "bbox_table.png", "page_number": 1, "bbox": { "x": 10.0, "y": 20.0, "w": 100.0, "h": 50.0 }, "presigned_url": format!("{base}/bbox_table.png") },
                    { "filename": "alg_1.png", "presigned_url": format!("{base}/alg_1.png") },
                    { "filename": "eq_1.png", "presigned_url": format!("{base}/eq_1.png") },
                    { "filename": "page_1.jpg", "image_type": "screenshot", "presigned_url": format!("{base}/page_1.jpg") },
                    { "filename": "deadbeef.png", "presigned_url": format!("{base}/deadbeef.png") }
                ]
            }
        });

        let bundle = read_llamaparse_markdown_bundle_with_limits(&result, &|| false, 32, 64)
            .await
            .unwrap();
        let paths: Vec<&str> = bundle
            .assets
            .iter()
            .map(|a| a.relative_path.as_str())
            .collect();
        assert_eq!(
            paths,
            vec![
                "images/figures/page_1_img_0.png",
                "images/tables/page_2_img_0.png",
                "images/tables/bbox_table.png",
                "images/algorithms/alg_1.png",
                "images/formulas/eq_1.png",
                "images/page_1.jpg",
                "images/deadbeef.png",
            ]
        );
        for path in paths {
            assert!(
                bundle.markdown.contains(&format!("({path})")),
                "missing link `{path}` in:\n{}",
                bundle.markdown
            );
        }
    }

    #[tokio::test]
    async fn probe_hits_zero_credit_list_endpoint_with_bearer_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                assert_eq!(first_line, "GET /api/v2/parse?page_size=1 HTTP/1.1");
                if req
                    .to_ascii_lowercase()
                    .contains("authorization: bearer llx-valid")
                {
                    let body = r#"{"items":[],"total_size":0}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else {
                    let body = r#"{"detail":"Invalid API key"}"#;
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let engine =
            crate::features::paper::analyze::layout::hosted::engine::engine_for("LlamaParse")
                .expect("llamaparse engine registered");
        assert_eq!(engine.id(), "llamaparse");

        let ok = engine
            .probe(
                &HostedProviderCredentials {
                    api_key: Some("llx-valid".into()),
                    base_url: Some(format!("http://{addr}")),
                    ..Default::default()
                },
                LayoutRemoteProbeArgs {
                    image_base64: String::new(),
                    api_key: None,
                    provider: Some("llamaparse".into()),
                },
            )
            .await
            .expect("valid key should probe ok");
        assert_eq!(ok.job_id, "llamaparse-probe-ok");

        let err = engine
            .probe(
                &HostedProviderCredentials {
                    api_key: Some("llx-bad".into()),
                    base_url: Some(format!("http://{addr}")),
                    ..Default::default()
                },
                LayoutRemoteProbeArgs {
                    image_base64: String::new(),
                    api_key: None,
                    provider: Some("llamaparse".into()),
                },
            )
            .await
            .expect_err("invalid key must fail probe");
        assert!(err.to_string().contains("invalid API key"), "{err}");
    }
}
