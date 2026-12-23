//! Remote PDF layout analysis: shared wire types, the progress event, and
//! the provider registry. Engine implementations live in per-provider files
//! (`paddle.rs`, `mineru.rs`, `llamaparse.rs`); commands dispatch through
//! [`engine::engine_for`].
//!
//! Engines return raw layout detection boxes; coordinate conversion stays in
//! the frontend.

use crate::app_handle::AppHandle;
use crate::error::AppError;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod engine;
pub mod llamaparse;
pub mod mineru;
pub mod openai_compatible;
pub mod paddle;
pub(crate) mod queue;

/// Domain error code emitted when a remote layout provider fails due to
/// availability, throttling, timeout, or a clearly transient upstream failure.
pub const LAYOUT_PROVIDER_UNAVAILABLE_CODE: &str = "layout_provider_unavailable";

pub(crate) fn provider_unavailable(message: impl Into<String>) -> AppError {
    AppError::domain(LAYOUT_PROVIDER_UNAVAILABLE_CODE, message)
}

pub(crate) fn is_failover_http_status(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}

pub(crate) fn reqwest_error(context: &str, err: reqwest::Error) -> AppError {
    let failover = !err.is_builder()
        && (err.is_timeout()
            || err.is_connect()
            || err.is_request()
            || err.is_body()
            || err.is_decode());
    let msg = format!("{context}: {}", err.without_url());
    if failover {
        provider_unavailable(msg)
    } else {
        AppError::message(msg)
    }
}

fn has_status_code(text: &str, codes: &[&str]) -> bool {
    const PREFIXES: &[&str] = &[
        "http ",
        "status ",
        "status code ",
        "code ",
        "状态码 ",
        "状态码",
    ];
    codes.iter().any(|code| {
        PREFIXES.iter().any(|prefix| {
            let needle = format!("{prefix}{code}");
            let mut rest = text;
            while let Some(idx) = rest.find(&needle) {
                let after = &rest[idx + needle.len()..];
                if !after.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                    return true;
                }
                rest = after;
            }
            false
        })
    })
}

pub(crate) fn is_transient_job_error_msg(msg: &str) -> bool {
    let trimmed = msg.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if has_status_code(&lower, &["400", "401", "403", "404", "413", "422"])
        || has_status_code(trimmed, &["400", "401", "403", "404", "413", "422"])
        || ["bad request", "invalid parameter", "invalid timeout"]
            .iter()
            .any(|m| lower.contains(m))
    {
        return false;
    }
    has_status_code(&lower, &["429", "500", "502", "503", "504"])
        || has_status_code(trimmed, &["429", "500", "502", "503", "504"])
        || [
            "too many requests",
            "rate limit",
            "service unavailable",
            "temporarily unavailable",
            "internal server error",
            "bad gateway",
            "gateway timeout",
            "request timeout",
            "read timeout",
            "connect timeout",
            "upstream timeout",
            "server busy",
            "overloaded",
            "timed out",
        ]
        .iter()
        .any(|m| lower.contains(m))
        || [
            "服务不可用",
            "服务繁忙",
            "请求过于频繁",
            "限流",
            "请求超时",
            "连接超时",
            "响应超时",
            "任务超时",
            "系统繁忙",
        ]
        .iter()
        .any(|m| trimmed.contains(m))
}

pub(crate) fn classify_job_failure(prefix: &str, msg: &str) -> AppError {
    let full = format!("{prefix}: {msg}");
    if is_transient_job_error_msg(msg) {
        provider_unavailable(full)
    } else {
        AppError::message(full)
    }
}

pub(crate) fn wrap_preserving_code(error: &AppError, message: String) -> AppError {
    if error.code() == LAYOUT_PROVIDER_UNAVAILABLE_CODE {
        AppError::domain(LAYOUT_PROVIDER_UNAVAILABLE_CODE, message)
    } else {
        AppError::message(message)
    }
}

/// Cloud-job progress callback: `(phase, extracted_pages, total_pages)`.
pub(crate) type ProgressFn<'a> = &'a (dyn Fn(&str, Option<u64>, Option<u64>) + Send + Sync);
/// Cooperative-cancel check polled between cloud-job phases.
pub(crate) type CancelFn<'a> = &'a (dyn Fn() -> bool + Send + Sync);

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemoteBox {
    pub cls_id: i64,
    pub label: String,
    pub score: f64,
    /// `[x1, y1, x2, y2]` in rendered-image pixels (top-left origin).
    pub coordinate: [f64; 4],
    /// OCR/content text for this box, when provided by the engine.
    #[specta(optional)]
    pub text: Option<String>,
    /// Caption text attached to a host without independent caption geometry.
    #[specta(optional)]
    pub caption: Option<String>,
}

/// Map raw `layout_det_res.boxes` entries into the API shape.
pub fn parse_det_boxes(boxes: &[Value]) -> Vec<LayoutRemoteBox> {
    let mut out = Vec::with_capacity(boxes.len());
    for b in boxes {
        let Some(coordinate) = b.get("coordinate").and_then(Value::as_array) else {
            continue;
        };
        if coordinate.len() != 4 {
            continue;
        }
        let nums: Vec<f64> = coordinate.iter().filter_map(Value::as_f64).collect();
        if nums.len() != 4 {
            continue;
        }
        out.push(LayoutRemoteBox {
            cls_id: b.get("cls_id").and_then(Value::as_i64).unwrap_or(-1),
            label: b
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            score: b.get("score").and_then(Value::as_f64).unwrap_or(0.0),
            coordinate: [nums[0], nums[1], nums[2], nums[3]],
            text: None,
            caption: None,
        });
    }
    out
}

/// Progress event consumed by the layout runner for the progress bar.
pub const CLOUD_PROGRESS_EVENT: &str = "layout-remote:progress";

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemoteAnalyzePdfArgs {
    /// Base64-encoded PDF bytes.
    pub pdf_base64: String,
    /// Upload file name (default `paper.pdf`).
    #[serde(default)]
    pub file_name: Option<String>,
    /// Access-token override (probe flow); normally resolved from settings.
    #[serde(default)]
    pub api_key: Option<String>,
    /// Correlates `layout-remote:progress` when several API jobs run at once.
    #[serde(default)]
    pub request_id: Option<String>,
    /// Remote provider id (defaults to `paddle`).
    #[serde(default)]
    pub provider: Option<String>,
    /// Source PDF page count when the caller knows it. MinerU cloud analyses
    /// a PDF in 200-page jobs above this limit; other engines ignore it.
    #[serde(default)]
    pub page_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemotePageResult {
    pub boxes: Vec<LayoutRemoteBox>,
    /// Page size in the same units as box coordinates (paddle: rendered px,
    /// mineru: PDF points); null makes the frontend assume a 144 DPI render.
    pub width_px: Option<u32>,
    pub height_px: Option<u32>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemoteAnalyzePdfResult {
    pub pages: Vec<LayoutRemotePageResult>,
    /// Per-page rendered pixel sizes reported by the service
    /// (`dataInfo.pages[].width/height`); empty when absent.
    pub rendered_pages: Vec<(u32, u32)>,
}

/// Payload actually emitted on [`CLOUD_PROGRESS_EVENT`]. Public so the desktop
/// event-contract test can bind the `events_contract` mirror to this shape.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProgressPayload {
    pub phase: String,
    pub extracted_pages: Option<u64>,
    pub total_pages: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// 1-based chunk index when a provider splits one PDF into several jobs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_total: Option<u32>,
}

/// Emit one `layout-remote:progress` event (payload shared by all engines).
pub(crate) fn emit_cloud_progress(
    app: &AppHandle,
    phase: &str,
    extracted_pages: Option<u64>,
    total_pages: Option<u64>,
    request_id: Option<String>,
) {
    emit_cloud_progress_segment(app, phase, extracted_pages, total_pages, request_id, None);
}

/// Emit progress for a segmented run so the UI can say "segment 2/3" instead
/// of showing a provider-side page limit.
pub(crate) fn emit_cloud_progress_segment(
    app: &AppHandle,
    phase: &str,
    extracted_pages: Option<u64>,
    total_pages: Option<u64>,
    request_id: Option<String>,
    segment: Option<(u32, u32)>,
) {
    app.emit(crate::app_handle::HostEvent::LayoutProgress(
        CloudProgressPayload {
            phase: phase.to_string(),
            extracted_pages,
            total_pages,
            request_id,
            segment_index: segment.map(|(index, _)| index),
            segment_total: segment.map(|(_, total)| total),
        },
    ));
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemoteProbeArgs {
    /// Base64-encoded tiny probe image (JPEG).
    pub image_base64: String,
    #[serde(default)]
    pub api_key: Option<String>,
    /// Remote provider id (defaults to `paddle`).
    #[serde(default)]
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRemoteProbeResult {
    pub job_id: String,
    /// Available model ids from `GET {base}/models` (OpenAI-compatible only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub models: Option<Vec<String>>,
}

/// Per-request payload cap for whole-PDF uploads, measured in base64 chars.
pub const MAX_PDF_BYTES: usize = 72 * 1024 * 1024;
const MAX_PDF_BASE64_CHARS: usize = MAX_PDF_BYTES / 3 * 4;

fn prepare_pdf_upload(
    pdf_base64: &str,
    file_name: Option<&str>,
) -> Result<(Vec<u8>, String), AppError> {
    if pdf_base64.trim().is_empty() {
        return Err(AppError::message("layout_remote: PDF is empty"));
    }
    if pdf_base64.len() > MAX_PDF_BASE64_CHARS {
        return Err(AppError::message("layout_remote: PDF too large"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pdf_base64.trim())
        .map_err(|e| AppError::message(format!("layout_remote: invalid PDF base64: {e}")))?;
    let file_name = file_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("paper.pdf")
        .to_string();
    Ok((bytes, file_name))
}

#[cfg(test)]
mod tests {
    use super::{is_transient_job_error_msg, prepare_pdf_upload};

    #[test]
    fn transient_job_error_classification_is_positive_only() {
        for msg in [
            "OCR服务请求失败，状态码 500",
            "HTTP 503 Service Unavailable",
            "status 429 too many requests",
            "gateway timeout",
        ] {
            assert!(is_transient_job_error_msg(msg), "expected transient: {msg}");
        }
        for msg in [
            "",
            "unknown error",
            "code 50001",
            "HTTP 401: token timeout",
            "status code 403: rate limit",
            "quota exceeded",
            "cancelled",
        ] {
            assert!(
                !is_transient_job_error_msg(msg),
                "expected non-failover: {msg}"
            );
        }
    }

    #[test]
    fn pdf_upload_preserves_validation_and_filename_defaults() {
        assert_eq!(
            prepare_pdf_upload("  ", None).unwrap_err().to_string(),
            "layout_remote: PDF is empty"
        );
        assert!(prepare_pdf_upload("%not-base64%", None)
            .unwrap_err()
            .to_string()
            .starts_with("layout_remote: invalid PDF base64:"));
        assert_eq!(
            prepare_pdf_upload(" YWJj ", Some(" ")).unwrap(),
            (b"abc".to_vec(), "paper.pdf".into())
        );
        assert_eq!(
            prepare_pdf_upload("YWJj", Some(" draft.pdf ")).unwrap().1,
            "draft.pdf"
        );
    }
}
