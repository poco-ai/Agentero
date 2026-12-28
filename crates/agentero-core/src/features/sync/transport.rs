//! Backend-agnostic sync HTTP transport, rate-limiting, and multipart upload
//! orchestration shared by [`super::s3::S3Client`] and
//! [`super::agentero::AgenteroClient`].
//!
//! Design invariants:
//! - Any optional single-concurrency pacing [`Semaphore`] and its
//!   [`SemaphorePermit`] remain strictly private to [`RateLimitController::execute`],
//!   so callers can never nest or leak permits across multi-step workflows.
//! - Shared `429`/`503` cooldown sleeps and transport-retry sleeps never hold
//!   the pacing semaphore.
//! - `429`/`503` state (cooldown / circuit breaker) is always recorded *before*
//!   releasing the pacing permit so queued waiters observe it immediately.
//! - Multipart upload framing (threshold check, `multipart_unsupported` cache,
//!   chunked file reads, progress accounting, per-part transport retries, and
//!   abort-on-failure cleanup) lives once here instead of being duplicated per
//!   backend.

use crate::error::AppError;
use crate::features::sync::store::{
    counted_bytes_body, error_chain, etag_of, file_body, is_retryable_transport_error,
    send_once_with_progress, stall_window, transport_retry_backoff, ByteProgress, MultipartFailure,
    PutCondition, PutOutcome, MAX_PART_TRANSPORT_RETRIES, MAX_TRANSPORT_RETRIES,
    MULTIPART_THRESHOLD, PART_SIZE,
};
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{watch, Semaphore, SemaphorePermit};

/// Maximum polite retries on HTTP `429` / `503` per request (3 attempts total).
pub(super) const MAX_RATE_LIMIT_RETRIES: usize = 2;

const DEFAULT_RATE_LIMIT_BACKOFFS: [Duration; MAX_RATE_LIMIT_RETRIES] =
    [Duration::from_secs(5), Duration::from_secs(15)];

/// Upper bound when honoring a server-supplied `Retry-After` integer-seconds header.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

/// Consecutive `429` / `503` waves across one client that trip the circuit breaker.
const CIRCUIT_BREAKER_THRESHOLD: u32 = 3;

/// Fully buffered HTTP response returned only after the pacing permit has been
/// released, making nested-permit deadlocks impossible for buffered callers.
pub(super) struct BufferedResponse {
    pub(super) status: StatusCode,
    pub(super) etag: String,
    pub(super) body: bytes::Bytes,
}

impl BufferedResponse {
    pub(super) fn check(&self, op: &str, key: &str) -> Result<(), AppError> {
        if self.status.is_success() {
            return Ok(());
        }
        let detail: String = String::from_utf8_lossy(&self.body)
            .chars()
            .take(300)
            .collect();
        Err(AppError::message(format!(
            "{op} {key}: {} {detail}",
            self.status
        )))
    }

    pub(super) fn text(&self) -> Result<&str, AppError> {
        std::str::from_utf8(&self.body).map_err(|e| AppError::message(e.to_string()))
    }

    pub(super) fn json<T: DeserializeOwned>(&self, op: &str) -> Result<T, AppError> {
        serde_json::from_slice(&self.body).map_err(|e| AppError::message(format!("{op}: {e}")))
    }
}

/// Result of one HTTP send attempt passed back to [`RateLimitController::execute`].
pub(super) enum AttemptOutcome {
    Response(reqwest::Response),
    /// Retryable transport failure: release any pacing permit, wait for the
    /// delay (aborting early if the breaker trips), and re-enter pacing.
    RetryTransport(Duration),
}

#[derive(Default)]
struct RateLimitState {
    /// Shared earliest instant any task may send after a `429` or `503` backoff.
    cooldown_until: Option<Instant>,
    /// Earliest instant the next paced request may start (`min_interval`).
    /// Only read and advanced by the holder of `pacing_semaphore`.
    next_pacing_at: Option<Instant>,
    consecutive_rate_limits: u32,
    tripped_status: Option<StatusCode>,
    /// Monotonic wave counter so sibling failures from one concurrent burst
    /// share a single cooldown and count once toward the breaker.
    cooldown_epoch: u64,
}

pub(super) struct RateLimitController {
    label: &'static str,
    min_interval: Option<Duration>,
    backoff_delays: [Duration; MAX_RATE_LIMIT_RETRIES],
    max_retry_after: Duration,
    pacing_semaphore: Option<Semaphore>,
    state: Mutex<RateLimitState>,
    tripped_tx: watch::Sender<bool>,
}

impl RateLimitController {
    pub(super) fn new(label: &'static str, min_request_interval_ms: Option<u32>) -> Self {
        let min_interval = min_request_interval_ms
            .filter(|&ms| ms > 0)
            .map(|ms| Duration::from_millis(u64::from(ms)));
        let pacing_semaphore = min_interval.map(|_| Semaphore::new(1));
        let (tripped_tx, _) = watch::channel(false);
        Self {
            label,
            min_interval,
            backoff_delays: DEFAULT_RATE_LIMIT_BACKOFFS,
            max_retry_after: MAX_RETRY_AFTER,
            pacing_semaphore,
            state: Mutex::new(RateLimitState::default()),
            tripped_tx,
        }
    }

    #[cfg(test)]
    pub(super) fn set_backoff_delays(&mut self, delays: [Duration; MAX_RATE_LIMIT_RETRIES]) {
        self.backoff_delays = delays;
    }

    #[cfg(test)]
    pub(super) fn cooldown_until(&self) -> Option<Instant> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cooldown_until
    }

    /// Execute one logical HTTP transaction under pacing, `429`/`503` retry
    /// backoff, and circuit-breaker control. The pacing permit stays held while
    /// `handle_response` consumes the body and is always dropped before return.
    pub(super) async fn execute<T, SendFut, HandleFut>(
        &self,
        method: &str,
        display_key: &str,
        mut send_attempt: impl FnMut(usize, usize) -> SendFut,
        handle_response: impl FnOnce(reqwest::Response) -> HandleFut,
    ) -> Result<T, AppError>
    where
        SendFut: Future<Output = Result<AttemptOutcome, AppError>>,
        HandleFut: Future<Output = Result<T, AppError>>,
    {
        let mut rate_attempt = 0_usize;
        let mut transport_attempt = 0_usize;
        loop {
            let (permit, dispatched_epoch) = self.acquire_dispatch_slot().await?;

            let resp = match send_attempt(rate_attempt, transport_attempt).await? {
                AttemptOutcome::Response(resp) => resp,
                AttemptOutcome::RetryTransport(delay) => {
                    transport_attempt += 1;
                    drop(permit);
                    self.sleep_until_or_tripped(Instant::now() + delay).await?;
                    continue;
                }
            };

            if is_rate_limited_status(resp.status()) {
                let status = resp.status();
                let retry_after = parse_retry_after(resp.headers(), self.max_retry_after);
                drop(resp);
                // Record cooldown / breaker state BEFORE releasing the permit so
                // any task queued on the semaphore immediately observes it.
                let rate_result = self.on_rate_limited(
                    rate_attempt,
                    dispatched_epoch,
                    method,
                    display_key,
                    status,
                    retry_after,
                );
                drop(permit);
                rate_result?;
                rate_attempt += 1;
                continue;
            }

            self.on_non_rate_limit_response();
            let result = handle_response(resp).await;
            drop(permit);
            return result;
        }
    }

    /// Send a buffered-body request with unified transport retries (rebuilding
    /// fresh auth/signatures on every attempt) and `429`/`503` handling,
    /// passing the response to `handle_response` while holding any permit.
    pub(super) async fn send_with_handler<T, Fut>(
        &self,
        method: &str,
        display_key: &str,
        build_request: impl Fn() -> Result<(reqwest::Method, String, reqwest::RequestBuilder), AppError>,
        handle_response: impl FnOnce(reqwest::Response) -> Fut,
    ) -> Result<T, AppError>
    where
        Fut: Future<Output = Result<T, AppError>>,
    {
        let build_ref = &build_request;
        self.execute(
            method,
            display_key,
            |_rate_attempt, transport_attempt| async move {
                let (req_method, url, req) = build_ref()?;
                match req.send().await {
                    Ok(resp) => Ok(AttemptOutcome::Response(resp)),
                    Err(e)
                        if transport_attempt < MAX_TRANSPORT_RETRIES
                            && is_retryable_transport_error(&req_method, &e) =>
                    {
                        let retry = transport_attempt + 1;
                        log::warn!(
                            target: "agentero::sync",
                            "{req_method} {url} attempt {retry}: {e}"
                        );
                        Ok(AttemptOutcome::RetryTransport(transport_retry_backoff(
                            retry,
                        )))
                    }
                    Err(e) => Err(AppError::message(format!(
                        "{req_method} {url}: {}",
                        error_chain(&e)
                    ))),
                }
            },
            handle_response,
        )
        .await
    }

    /// Send a buffered-body request and fully read its response body before
    /// releasing the pacing permit.
    pub(super) async fn send_buffered(
        &self,
        method: &str,
        display_key: &str,
        build_request: impl Fn() -> Result<(reqwest::Method, String, reqwest::RequestBuilder), AppError>,
    ) -> Result<BufferedResponse, AppError> {
        self.send_with_handler(method, display_key, build_request, |resp| async move {
            let status = resp.status();
            let etag = etag_of(&resp);
            let body = resp
                .bytes()
                .await
                .map_err(|e| AppError::message(format!("{method} {display_key}: {e}")))?;
            Ok(BufferedResponse { status, etag, body })
        })
        .await
    }

    /// Stream a single file PUT with progress watchdog and `429`/`503` retries
    /// (re-opening the file and re-running `build_request` on each retry).
    pub(super) async fn send_streamed_file_put<T, Fut>(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        on_bytes: ByteProgress<'_>,
        build_request: impl Fn(reqwest::Body) -> Result<(String, reqwest::RequestBuilder), AppError>,
        handle_response: impl FnOnce(reqwest::Response) -> Fut,
    ) -> Result<T, AppError>
    where
        Fut: Future<Output = Result<T, AppError>>,
    {
        let build_ref = &build_request;
        self.execute(
            "PUT",
            key,
            |rate_attempt, _transport_attempt| async move {
                if rate_attempt > 0 {
                    on_bytes(0, Some(len));
                }
                let counter = Arc::new(AtomicU64::new(0));
                let body = file_body(file, counter.clone()).await?;
                let (url, req) = build_ref(body)?;
                let resp = send_once_with_progress(
                    reqwest::Method::PUT,
                    &url,
                    req.header(reqwest::header::CONTENT_LENGTH, len),
                    counter,
                    len,
                    stall_window(len),
                    on_bytes,
                )
                .await?;
                Ok(AttemptOutcome::Response(resp))
            },
            handle_response,
        )
        .await
    }

    /// Upload one multipart part with progress tracking, in-place transport
    /// retries (releasing any pacing permit during backoff), and `429`/`503`
    /// rate-limit handling.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn send_part<Fut>(
        &self,
        key: &str,
        number: u64,
        bytes: bytes::Bytes,
        base: u64,
        total: u64,
        on_bytes: ByteProgress<'_>,
        build_request: impl Fn(reqwest::Body) -> Result<(String, reqwest::RequestBuilder), AppError>,
        parse_etag: impl FnOnce(reqwest::Response) -> Fut,
    ) -> Result<String, AppError>
    where
        Fut: Future<Output = Result<String, AppError>>,
    {
        let part_len = bytes.len() as u64;
        let (bytes_ref, build_ref) = (&bytes, &build_request);
        let label = self.label;
        self.execute(
            "PUT",
            key,
            |_rate_attempt, transport_attempt| async move {
                // Rewind file progress to this part's start before every attempt.
                on_bytes(base, Some(total));
                let counter = Arc::new(AtomicU64::new(0));
                let body = counted_bytes_body(bytes_ref.clone(), counter.clone());
                let (url, req) = build_ref(body)?;
                let part_progress = |done: u64, _total: Option<u64>| {
                    on_bytes((base + done).min(total), Some(total))
                };
                match send_once_with_progress(
                    reqwest::Method::PUT,
                    &url,
                    req.header(reqwest::header::CONTENT_LENGTH, part_len),
                    counter,
                    part_len,
                    stall_window(part_len),
                    &part_progress,
                )
                .await
                {
                    Ok(resp) => Ok(AttemptOutcome::Response(resp)),
                    Err(e) if transport_attempt < MAX_PART_TRANSPORT_RETRIES => {
                        let retry = transport_attempt + 1;
                        log::warn!(
                            target: "agentero::sync",
                            "{label} UploadPart {key} #{number} attempt {retry}: {e}; retrying part"
                        );
                        Ok(AttemptOutcome::RetryTransport(Duration::from_millis(
                            500 * retry as u64,
                        )))
                    }
                    Err(e) => Err(e),
                }
            },
            parse_etag,
        )
        .await
    }

    async fn acquire_dispatch_slot(&self) -> Result<(Option<SemaphorePermit<'_>>, u64), AppError> {
        loop {
            // Phase 1: sleep any active shared cooldown outside the semaphore.
            let cooldown = {
                let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(status) = state.tripped_status {
                    return Err(self.circuit_error(status));
                }
                state.cooldown_until.filter(|&d| d > Instant::now())
            };
            if let Some(deadline) = cooldown {
                self.sleep_until_or_tripped(deadline).await?;
                continue;
            }

            // Phase 2: acquire optional single-concurrency pacing permit.
            let permit = self.acquire_pacing_permit().await?;

            // Phase 3: under the permit, re-check cooldown and enforce `min_interval`.
            loop {
                let decision = {
                    let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(status) = state.tripped_status {
                        return Err(self.circuit_error(status));
                    }
                    let now = Instant::now();
                    if state.cooldown_until.is_some_and(|d| d > now) {
                        Err(None)
                    } else if let Some(deadline) = state.next_pacing_at.filter(|&d| d > now) {
                        Err(Some(deadline))
                    } else {
                        if let Some(interval) = self.min_interval {
                            state.next_pacing_at = Some(now + interval);
                        }
                        Ok(state.cooldown_epoch)
                    }
                };
                match decision {
                    Ok(epoch) => return Ok((permit, epoch)),
                    Err(Some(deadline)) => self.sleep_until_or_tripped(deadline).await?,
                    Err(None) => {
                        drop(permit);
                        break;
                    }
                }
            }
        }
    }

    fn tripped_status(&self) -> Option<StatusCode> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tripped_status
    }

    fn circuit_error(&self, status: StatusCode) -> AppError {
        AppError::message(format!(
            "{} gateway rate-limited requests ({status}); sync aborted early to avoid extending the server lockout. Already-uploaded files are preserved and will resume on the next sync pass.",
            self.label
        ))
    }

    async fn wait_tripped(&self) -> AppError {
        let mut rx = self.tripped_tx.subscribe();
        let _ = rx.wait_for(|&tripped| tripped).await;
        self.circuit_error(
            self.tripped_status()
                .unwrap_or(StatusCode::TOO_MANY_REQUESTS),
        )
    }

    async fn sleep_until_or_tripped(&self, deadline: Instant) -> Result<(), AppError> {
        tokio::select! {
            biased;
            err = self.wait_tripped() => Err(err),
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => Ok(()),
        }
    }

    async fn acquire_pacing_permit(&self) -> Result<Option<SemaphorePermit<'_>>, AppError> {
        let Some(sem) = &self.pacing_semaphore else {
            return Ok(None);
        };
        tokio::select! {
            biased;
            err = self.wait_tripped() => Err(err),
            permit = sem.acquire() => {
                let permit = permit.map_err(|_| AppError::message("sync pacing semaphore closed"))?;
                if let Some(status) = self.tripped_status() {
                    return Err(self.circuit_error(status));
                }
                Ok(Some(permit))
            }
        }
    }

    fn on_non_rate_limit_response(&self) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .consecutive_rate_limits = 0;
    }

    fn on_rate_limited(
        &self,
        attempt: usize,
        dispatched_epoch: u64,
        method: &str,
        key: &str,
        status: StatusCode,
        retry_after: Option<Duration>,
    ) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = state.tripped_status {
            return Err(self.circuit_error(existing));
        }
        let wave_is_current = dispatched_epoch == state.cooldown_epoch;
        if wave_is_current {
            state.consecutive_rate_limits = state.consecutive_rate_limits.saturating_add(1);
        }
        let consecutive = state.consecutive_rate_limits;
        if attempt >= self.backoff_delays.len() || consecutive >= CIRCUIT_BREAKER_THRESHOLD {
            state.tripped_status = Some(status);
            drop(state);
            let _ = self.tripped_tx.send_replace(true);
            log::warn!(
                target: "agentero::sync",
                "{} {method} {key} got {status} (attempt {}/{}, consecutive={consecutive}); tripping circuit breaker",
                self.label,
                attempt + 1,
                self.backoff_delays.len() + 1
            );
            return Err(self.circuit_error(status));
        }

        let wait = compute_backoff_delay(self.backoff_delays[attempt], retry_after);
        let cooldown_until = Instant::now() + wait;
        state.cooldown_until = Some(match state.cooldown_until {
            Some(existing) if existing > cooldown_until => existing,
            _ => cooldown_until,
        });
        if wave_is_current {
            state.cooldown_epoch += 1;
        }
        drop(state);
        log::warn!(
            target: "agentero::sync",
            "{} {method} {key} got {status} (attempt {}/{}); cooling down for {wait:?} before retry",
            self.label,
            attempt + 1,
            self.backoff_delays.len() + 1
        );
        Ok(())
    }
}

// ---- Shared multipart upload orchestration -------------------------------

pub(super) enum MultipartInit {
    Started(String),
    PreconditionFailed,
}

/// Backend hooks for large-blob multipart uploads. The shared driver
/// [`try_multipart_upload`] owns threshold gating, `multipart_unsupported`
/// fallback caching, chunked file reading, progress updates, and abort cleanup.
pub(super) trait MultipartUpload: Sync {
    fn backend_label(&self) -> &'static str;
    fn multipart_unsupported(&self) -> &AtomicBool;

    fn initiate(
        &self,
        key: &str,
        len: u64,
        condition: &PutCondition,
    ) -> impl Future<Output = Result<MultipartInit, MultipartFailure>> + Send;

    #[allow(clippy::too_many_arguments)]
    fn upload_part(
        &self,
        upload_id: &str,
        key: &str,
        number: u64,
        bytes: bytes::Bytes,
        base: u64,
        total: u64,
        on_bytes: ByteProgress<'_>,
    ) -> impl Future<Output = Result<String, AppError>> + Send;

    fn complete(
        &self,
        upload_id: &str,
        key: &str,
        parts: &[(u64, String)],
        condition: &PutCondition,
    ) -> impl Future<Output = Result<PutOutcome, AppError>> + Send;

    fn abort(&self, upload_id: &str, key: &str) -> impl Future<Output = ()> + Send;
}

/// Attempt a multipart upload when eligible (`len > MULTIPART_THRESHOLD`,
/// non-`If-Match`, and backend has not rejected multipart). Returns `Ok(None)`
/// when the caller should fall through to a single PUT.
pub(super) async fn try_multipart_upload(
    backend: &impl MultipartUpload,
    key: &str,
    file: &Path,
    len: u64,
    condition: &PutCondition,
    on_bytes: ByteProgress<'_>,
) -> Result<Option<PutOutcome>, AppError> {
    if len <= MULTIPART_THRESHOLD
        || matches!(condition, PutCondition::IfMatch(_))
        || backend.multipart_unsupported().load(Ordering::Relaxed)
    {
        return Ok(None);
    }

    let upload_id = match backend.initiate(key, len, condition).await {
        Ok(MultipartInit::Started(id)) => id,
        Ok(MultipartInit::PreconditionFailed) => return Ok(Some(PutOutcome::PreconditionFailed)),
        Err(MultipartFailure::Unsupported) => {
            backend
                .multipart_unsupported()
                .store(true, Ordering::Relaxed);
            log::warn!(
                target: "agentero::sync",
                "{} rejected multipart upload; falling back to single PUT for {key}",
                backend.backend_label()
            );
            return Ok(None);
        }
        Err(MultipartFailure::Failed(e)) => return Err(e),
    };

    let result = async {
        let mut reader = tokio::fs::File::open(file).await.map_err(AppError::from)?;
        let part_count = len.div_ceil(PART_SIZE);
        let mut parts = Vec::with_capacity(part_count as usize);
        let mut base = 0_u64;
        for number in 1..=part_count {
            let part_len = PART_SIZE.min(len - base);
            let mut buf = vec![0u8; part_len as usize];
            reader.read_exact(&mut buf).await.map_err(AppError::from)?;
            let etag = backend
                .upload_part(
                    &upload_id,
                    key,
                    number,
                    bytes::Bytes::from(buf),
                    base,
                    len,
                    on_bytes,
                )
                .await?;
            parts.push((number, etag));
            base += part_len;
            on_bytes(base, Some(len));
        }
        backend.complete(&upload_id, key, &parts, condition).await
    }
    .await;

    if !matches!(result, Ok(PutOutcome::Ok)) {
        backend.abort(&upload_id, key).await;
    }
    result.map(Some)
}

fn is_rate_limited_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    )
}

fn parse_retry_after(
    headers: &reqwest::header::HeaderMap,
    max_clamp: Duration,
) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let secs = raw.trim().parse::<u64>().ok()?;
    Some(Duration::from_secs(secs).min(max_clamp))
}

fn compute_backoff_delay(default_backoff: Duration, retry_after: Option<Duration>) -> Duration {
    retry_after.map_or(default_backoff, |ra| ra.max(default_backoff))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after_header_is_clamped_and_takes_max_with_default_backoff() {
        let mut headers = reqwest::header::HeaderMap::new();
        assert_eq!(parse_retry_after(&headers, MAX_RETRY_AFTER), None);

        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("12"),
        );
        let parsed = parse_retry_after(&headers, MAX_RETRY_AFTER);
        assert_eq!(parsed, Some(Duration::from_secs(12)));
        assert_eq!(
            compute_backoff_delay(Duration::from_secs(5), parsed),
            Duration::from_secs(12)
        );
        assert_eq!(
            compute_backoff_delay(Duration::from_secs(15), parsed),
            Duration::from_secs(15)
        );

        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("300"),
        );
        assert_eq!(
            parse_retry_after(&headers, MAX_RETRY_AFTER),
            Some(Duration::from_secs(60))
        );

        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("Wed, 21 Oct 2026 07:28:00 GMT"),
        );
        assert_eq!(parse_retry_after(&headers, MAX_RETRY_AFTER), None);
    }
}
