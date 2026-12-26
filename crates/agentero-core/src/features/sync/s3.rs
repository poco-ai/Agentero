//! Minimal S3-compatible client — exactly what sync needs and nothing more:
//! GET / PUT / DELETE / ListObjectsV2, signed with SigV4.
//! Implements the [`RemoteStore`] contract; retry/error plumbing is shared
//! in `store.rs`.
//!
//! Conditional writes are required by default. Only explicit degraded sync
//! uses the publish lock with an unconditional HEAD PUT.
//!
//! Rate-limited S3-compatible gateways (e.g. CSTCloud Data Capsule) get:
//! - Optional single-concurrency request pacing (`min_request_interval_ms`);
//! - Polite `429`/`503` backoff (5s, 15s + `Retry-After`) with a shared
//!   cooldown deadline so concurrent tasks pause together; and
//! - An instance-scoped circuit breaker that fast-fails sustained lockouts
//!   after 3 consecutive rate-limit waves (responses from one concurrent
//!   burst share a single cooldown epoch, so a lone initial wave cannot
//!   trip it with zero backoff retries), or exhausted retries, leaving
//!   already-pushed blobs recorded for the next sync pass to resume.

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::store::{
    bulk_client, check, counted_bytes_body, etag_of, file_body, lock_key,
    response_to_file_with_progress, send_once_with_progress, send_with_retries, stall_window,
    ByteProgress, LockInfo, LockOutcome, MultipartFailure, PutCondition, PutOutcome, RemoteStore,
    MAX_PART_TRANSPORT_RETRIES, MULTIPART_THRESHOLD, PART_SIZE, PUBLISH_LOCK_PREFIX,
    PUBLISH_LOCK_TTL_SECS,
};
use crate::http;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{watch, Semaphore, SemaphorePermit};

/// Maximum polite retries on HTTP `429` / `503` per S3 request (3 attempts total).
const MAX_RATE_LIMIT_RETRIES: usize = 2;

/// Default polite backoff delays before retry 1 and retry 2.
const DEFAULT_RATE_LIMIT_BACKOFFS: [Duration; MAX_RATE_LIMIT_RETRIES] =
    [Duration::from_secs(5), Duration::from_secs(15)];

/// Upper bound when honoring a server-supplied `Retry-After` integer-seconds header.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

/// Consecutive `429` / `503` responses across this `S3Client` that trip the circuit breaker.
const CIRCUIT_BREAKER_THRESHOLD: u32 = 3;

#[derive(Default)]
struct RateLimitState {
    /// Shared earliest instant at which the next S3 request attempt may start.
    /// Updated by `min_request_interval_ms` pacing and pushed forward whenever
    /// any request receives `429` or `503`.
    next_allowed_at: Option<Instant>,
    /// Consecutive `429` / `503` responses observed without an intervening
    /// non-rate-limited HTTP response.
    consecutive_rate_limits: u32,
    /// Set once sustained rate limiting trips the circuit breaker for this pass.
    tripped_status: Option<reqwest::StatusCode>,
    /// Monotonic counter bumped whenever a rate-limited response installs a
    /// shared cooldown. Requests dispatched before the last bump belong to an
    /// already-superseded wave: their sibling failures join the active cooldown
    /// without piling onto `consecutive_rate_limits`, so one initial burst of
    /// concurrent `429`/`503` cannot trip the breaker with zero backoff retries.
    cooldown_epoch: u64,
}

struct RateLimitController {
    min_interval: Option<Duration>,
    backoff_delays: [Duration; MAX_RATE_LIMIT_RETRIES],
    max_retry_after: Duration,
    /// Present only when `min_request_interval_ms > 0`, serializing S3 requests
    /// to single concurrency while leaving default (`None`) concurrency untouched.
    pacing_semaphore: Option<Semaphore>,
    state: Mutex<RateLimitState>,
    tripped_tx: watch::Sender<bool>,
}

impl RateLimitController {
    fn new(min_request_interval_ms: Option<u32>) -> Self {
        let min_interval = min_request_interval_ms
            .filter(|&ms| ms > 0)
            .map(|ms| Duration::from_millis(u64::from(ms)));
        let pacing_semaphore = min_interval.map(|_| Semaphore::new(1));
        let (tripped_tx, _) = watch::channel(false);
        Self {
            min_interval,
            backoff_delays: DEFAULT_RATE_LIMIT_BACKOFFS,
            max_retry_after: MAX_RETRY_AFTER,
            pacing_semaphore,
            state: Mutex::new(RateLimitState::default()),
            tripped_tx,
        }
    }

    fn tripped_status(&self) -> Option<reqwest::StatusCode> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tripped_status
    }

    /// Acquire the optional single-concurrency pacing permit for the duration
    /// of an S3 HTTP transaction. No-op (`Ok(None)`) when pacing is unset.
    async fn acquire_pacing_permit(&self) -> Result<Option<SemaphorePermit<'_>>, AppError> {
        if let Some(status) = self.tripped_status() {
            return Err(rate_limit_circuit_error(status));
        }
        let Some(sem) = &self.pacing_semaphore else {
            return Ok(None);
        };
        let mut rx = self.tripped_tx.subscribe();
        tokio::select! {
            biased;
            _ = rx.wait_for(|&tripped| tripped) => {
                let status = self
                    .tripped_status()
                    .unwrap_or(reqwest::StatusCode::TOO_MANY_REQUESTS);
                Err(rate_limit_circuit_error(status))
            }
            permit = sem.acquire() => {
                let permit = permit.map_err(|_| AppError::message("S3 pacing semaphore closed"))?;
                if let Some(status) = self.tripped_status() {
                    return Err(rate_limit_circuit_error(status));
                }
                Ok(Some(permit))
            }
        }
    }

    /// Enforce the circuit breaker, any active shared cooldown / pacing delay,
    /// and advance `next_allowed_at` when `min_interval` is configured.
    /// Returns the `cooldown_epoch` observed at dispatch time so callers can
    /// attribute a later `429`/`503` response to the wave it was sent in.
    async fn wait_before_attempt(&self) -> Result<u64, AppError> {
        loop {
            let (sleep_deadline, epoch) = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(status) = state.tripped_status {
                    return Err(rate_limit_circuit_error(status));
                }
                let now = Instant::now();
                let sleep_deadline = match state.next_allowed_at {
                    Some(deadline) if deadline > now => Some(deadline),
                    _ => {
                        if let Some(interval) = self.min_interval {
                            state.next_allowed_at = Some(now + interval);
                        }
                        None
                    }
                };
                (sleep_deadline, state.cooldown_epoch)
            };
            let Some(deadline) = sleep_deadline else {
                return Ok(epoch);
            };
            let mut rx = self.tripped_tx.subscribe();
            tokio::select! {
                biased;
                _ = rx.wait_for(|&tripped| tripped) => {
                    let status = self
                        .tripped_status()
                        .unwrap_or(reqwest::StatusCode::TOO_MANY_REQUESTS);
                    return Err(rate_limit_circuit_error(status));
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {}
            }
        }
    }

    /// Reset consecutive rate-limit count on any non-`429`/`503` HTTP response.
    fn on_non_rate_limit_response(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.consecutive_rate_limits = 0;
    }

    /// Record a `429` or `503` response: either trip the circuit breaker or
    /// push the shared `next_allowed_at` cooldown forward so all concurrent
    /// tasks pause together before the next retry attempt. `dispatched_epoch`
    /// is the epoch observed by `wait_before_attempt` when this request was
    /// sent: sibling failures from an already-superseded wave join the active
    /// cooldown without piling onto `consecutive_rate_limits` again.
    fn on_rate_limited(
        &self,
        attempt: usize,
        dispatched_epoch: u64,
        method: &str,
        key: &str,
        status: reqwest::StatusCode,
        retry_after: Option<Duration>,
    ) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = state.tripped_status {
            return Err(rate_limit_circuit_error(existing));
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
                "S3 {method} {key} got {status} (attempt {}/{}, consecutive={consecutive}); tripping circuit breaker",
                attempt + 1,
                self.backoff_delays.len() + 1
            );
            return Err(rate_limit_circuit_error(status));
        }

        let default_backoff = self.backoff_delays[attempt];
        let wait = compute_backoff_delay(default_backoff, retry_after);
        let cooldown_until = Instant::now() + wait;
        state.next_allowed_at = Some(match state.next_allowed_at {
            Some(existing) if existing > cooldown_until => existing,
            _ => cooldown_until,
        });
        if wave_is_current {
            state.cooldown_epoch += 1;
        }
        drop(state);
        log::warn!(
            target: "agentero::sync",
            "S3 {method} {key} got {status} (attempt {}/{}); cooling down for {wait:?} before retry",
            attempt + 1,
            self.backoff_delays.len() + 1
        );
        Ok(())
    }
}

fn is_rate_limited_status(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE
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

fn rate_limit_circuit_error(status: reqwest::StatusCode) -> AppError {
    AppError::message(format!(
        "S3 gateway rate-limited requests ({status}); sync aborted early to avoid extending the server lockout. Already-uploaded files are preserved and will resume on the next sync pass."
    ))
}

#[cfg(test)]
type TestClock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

pub struct S3Client {
    http: reqwest::Client,
    /// Streamed blob transfers run on this client: its generous read timeout
    /// is only a backstop for the byte-progress watchdog in `store.rs`, so a
    /// large PUT waiting on a slow (possibly proxy-buffered) uplink is not
    /// killed by the control plane's 60s byte-free window.
    bulk: reqwest::Client,
    /// `scheme://host[:port]` after bucket placement (virtual-host or path style).
    base_url: String,
    host: String,
    /// `/bucket` for path style, `` for virtual-host style.
    base_path: String,
    /// Normalized `prefix/` (or empty) prepended to every object key.
    key_prefix: String,
    region: String,
    access_key: String,
    secret_key: String,
    session_token: Option<String>,
    rate_limit: RateLimitController,
    /// Set when the store rejects CreateMultipartUpload; later large blobs
    /// then skip straight to the single-PUT fallback.
    multipart_unsupported: AtomicBool,
    #[cfg(test)]
    test_clock: Option<TestClock>,
}

struct S3LockCandidate {
    device_id: String,
    modified_at: Option<i64>,
}

impl S3Client {
    pub fn new(cfg: &SyncBackendConfig) -> Result<Self, AppError> {
        let url = url::Url::parse(&cfg.endpoint)
            .map_err(|e| AppError::message(format!("invalid endpoint: {e}")))?;
        let scheme = url.scheme().to_string();
        let mut host = url
            .host_str()
            .ok_or_else(|| AppError::message("endpoint has no host"))?
            .to_string();
        if let Some(port) = url.port() {
            host = format!("{host}:{port}");
        }
        let base_path = if cfg.force_path_style {
            format!("/{}", cfg.bucket)
        } else {
            host = format!("{}.{host}", cfg.bucket);
            String::new()
        };
        let key_prefix = if cfg.prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", cfg.prefix)
        };
        let user_agent = super::config::validate_s3_user_agent(cfg.user_agent.as_deref())?;
        let mut builder = http::client_builder()
            // Fail fast on a dead endpoint instead of hanging a sync
            // pass; read-timeout only trips on a byte-free window, so
            // slow-but-alive metadata requests are unaffected.
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(60));
        let mut bulk_builder = http::client_builder();
        if let Some(ua) = user_agent {
            builder = builder.user_agent(ua.clone());
            bulk_builder = bulk_builder.user_agent(ua);
        }
        Ok(Self {
            http: builder
                .build()
                .map_err(|e| AppError::message(e.to_string()))?,
            bulk: bulk_client(bulk_builder)?,
            base_url: format!("{scheme}://{host}"),
            host,
            base_path,
            key_prefix,
            region: cfg.region.clone(),
            access_key: cfg.access_key.clone(),
            secret_key: cfg.secret_key.clone(),
            session_token: cfg.session_token.clone(),
            rate_limit: RateLimitController::new(cfg.min_request_interval_ms),
            multipart_unsupported: AtomicBool::new(false),
            #[cfg(test)]
            test_clock: None,
        })
    }

    #[cfg(test)]
    pub(crate) fn with_backoff_delays(
        mut self,
        backoff_delays: [Duration; MAX_RATE_LIMIT_RETRIES],
    ) -> Self {
        self.rate_limit.backoff_delays = backoff_delays;
        self
    }

    #[cfg(test)]
    fn with_test_clock(mut self, clock: TestClock) -> Self {
        self.test_clock = Some(clock);
        self
    }

    fn now_utc(&self) -> DateTime<Utc> {
        #[cfg(test)]
        if let Some(clock) = &self.test_clock {
            return clock();
        }
        Utc::now()
    }

    /// DELETE an object. 404 counts as success (idempotent cleanup).
    async fn delete(&self, key: &str) -> Result<(), AppError> {
        let (resp, _permit) = self.send("DELETE", key, &[], None, Vec::new()).await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        check(resp, "DELETE", key).await.map(|_| ())
    }

    /// List up to `max` keys under `prefix` (relative to the configured
    /// prefix). Used by the connection test (`ensure_root`) and by GC.
    async fn list(&self, prefix: &str, max: u32) -> Result<Vec<String>, AppError> {
        let full_prefix = format!("{}{prefix}", self.key_prefix);
        let query = [
            ("list-type".to_string(), "2".to_string()),
            ("max-keys".to_string(), max.to_string()),
            ("prefix".to_string(), full_prefix.clone()),
        ];
        let (resp, _permit) = self.send("GET", "", &query, None, Vec::new()).await?;
        let resp = check(resp, "LIST", &full_prefix).await?;
        let body = resp
            .text()
            .await
            .map_err(|e| AppError::message(e.to_string()))?;
        // Keys are our own ASCII-safe layout; a full XML parser is overkill.
        let mut keys = Vec::new();
        let mut rest = body.as_str();
        while let Some(start) = rest.find("<Key>") {
            let tail = &rest[start + 5..];
            let Some(end) = tail.find("</Key>") else {
                break;
            };
            keys.push(tail[..end].to_string());
            rest = &tail[end..];
        }
        Ok(keys)
    }

    async fn list_locks(&self) -> Result<Vec<S3LockCandidate>, AppError> {
        let prefix = format!("{}{PUBLISH_LOCK_PREFIX}", self.key_prefix);
        let query = [
            ("list-type".to_owned(), "2".to_owned()),
            ("prefix".to_owned(), prefix.clone()),
        ];
        let (resp, _permit) = self.send("GET", "", &query, None, Vec::new()).await?;
        let xml = check(resp, "LIST", &prefix)
            .await?
            .text()
            .await
            .map_err(|e| AppError::message(format!("LIST {prefix}: {e}")))?;
        let doc = roxmltree::Document::parse(&xml)
            .map_err(|e| AppError::message(format!("LIST {prefix}: invalid XML: {e}")))?;
        let root = doc.root_element();
        let truncated = root
            .children()
            .find(|n| n.has_tag_name("IsTruncated"))
            .and_then(|n| n.text());
        // An incomplete listing might hide the active publisher.
        if !root.has_tag_name("ListBucketResult") || truncated.map(str::trim) != Some("false") {
            return Err(AppError::message(format!(
                "LIST {prefix}: incomplete or invalid publish lock listing"
            )));
        }

        let mut candidates = Vec::new();
        for entry in root.children().filter(|n| n.has_tag_name("Contents")) {
            let field = |name| {
                entry
                    .children()
                    .find(|n| n.has_tag_name(name))
                    .and_then(|n| n.text())
            };
            let full_key = field("Key").ok_or_else(|| {
                AppError::message(format!("LIST {prefix}: object is missing its key"))
            })?;
            let Some(device_id) = full_key
                .strip_prefix(&prefix)
                .and_then(|key| key.strip_suffix(".json"))
            else {
                continue;
            };
            if lock_key(device_id).is_err() {
                continue;
            }
            let modified_at = field("LastModified")
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value.trim()).ok())
                .map(|dt| dt.timestamp());
            candidates.push(S3LockCandidate {
                device_id: device_id.to_owned(),
                modified_at,
            });
        }
        Ok(candidates)
    }

    /// Sign one request. The caller decides whether the body is buffered
    /// (small metadata) or streamed (blob uploads).
    fn sign(
        &self,
        method: &str,
        key: &str,
        query: &[(String, String)],
        payload_hash: &str,
    ) -> Result<SignedRequest, AppError> {
        let uri = if key.is_empty() {
            format!("{}/", self.base_path)
        } else {
            format!("{}/{}{key}", self.base_path, self.key_prefix)
        };
        let now = self.now_utc();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date = now.format("%Y%m%d").to_string();

        let mut sorted_query: Vec<(String, String)> = query.to_vec();
        sorted_query.sort();
        let canonical_query = sorted_query
            .iter()
            .map(|(k, v)| format!("{}={}", uri_encode(k), uri_encode(v)))
            .collect::<Vec<_>>()
            .join("&");

        let mut headers = format!(
            "host:{}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n",
            self.host
        );
        let mut signed_headers = String::from("host;x-amz-content-sha256;x-amz-date");
        if let Some(token) = &self.session_token {
            headers.push_str(&format!("x-amz-security-token:{token}\n"));
            signed_headers.push_str(";x-amz-security-token");
        }
        let canonical_request = format!(
            "{method}\n{uri}\n{canonical_query}\n{headers}\n{signed_headers}\n{payload_hash}"
        );
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            hex::encode(Sha256::digest(canonical_request.as_bytes()))
        );
        let k_date = hmac_sha256(
            format!("AWS4{}", self.secret_key).as_bytes(),
            date.as_bytes(),
        );
        let k_region = hmac_sha256(&k_date, self.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key
        );

        let url = if canonical_query.is_empty() {
            format!("{}{uri}", self.base_url)
        } else {
            format!("{}{uri}?{canonical_query}", self.base_url)
        };
        let method = method
            .parse::<reqwest::Method>()
            .map_err(|e| AppError::message(e.to_string()))?;
        let mut signed = vec![
            ("x-amz-date", amz_date),
            ("x-amz-content-sha256", payload_hash.to_string()),
            ("authorization", authorization),
        ];
        if let Some(token) = &self.session_token {
            signed.push(("x-amz-security-token", token.clone()));
        }
        Ok(SignedRequest {
            method,
            url,
            headers: signed,
        })
    }

    /// Sign and send one buffered request on the control-plane client.
    async fn send(
        &self,
        method: &str,
        key: &str,
        query: &[(String, String)],
        extra_header: Option<(&str, String)>,
        body: Vec<u8>,
    ) -> Result<(reqwest::Response, Option<SemaphorePermit<'_>>), AppError> {
        self.send_via(&self.http, method, key, query, extra_header, body)
            .await
    }

    /// Sign and send one buffered request, applying optional pacing, polite
    /// `429`/`503` backoff with fresh SigV4 signatures, and the circuit breaker.
    /// Returns the response alongside the optional pacing permit so callers hold
    /// single-concurrency serialization until response body reads finish.
    async fn send_via(
        &self,
        http: &reqwest::Client,
        method: &str,
        key: &str,
        query: &[(String, String)],
        extra_header: Option<(&str, String)>,
        body: Vec<u8>,
    ) -> Result<(reqwest::Response, Option<SemaphorePermit<'_>>), AppError> {
        let payload_hash = hex::encode(Sha256::digest(&body));
        let extra = extra_header.map(|(name, value)| (name, value.clone()));
        let permit = self.rate_limit.acquire_pacing_permit().await?;
        let display_key = if key.is_empty() { "/" } else { key };

        for attempt in 0..=MAX_RATE_LIMIT_RETRIES {
            let dispatched_epoch = self.rate_limit.wait_before_attempt().await?;
            let signed = self.sign(method, key, query, &payload_hash)?;
            // Transport-level retries live in `send_with_retries`; every sync
            // operation is idempotent (see its doc comment).
            let resp = send_with_retries(&signed.method, &signed.url, || {
                let mut req = http.request(signed.method.clone(), signed.url.clone());
                for (name, value) in &signed.headers {
                    req = req.header(*name, value.clone());
                }
                if let Some((name, value)) = &extra {
                    req = req.header(*name, value.clone());
                }
                if !body.is_empty() || signed.method == reqwest::Method::PUT {
                    req = req.body(body.clone());
                }
                req
            })
            .await?;

            if is_rate_limited_status(resp.status()) {
                let status = resp.status();
                let retry_after =
                    parse_retry_after(resp.headers(), self.rate_limit.max_retry_after);
                drop(resp);
                self.rate_limit.on_rate_limited(
                    attempt,
                    dispatched_epoch,
                    method,
                    display_key,
                    status,
                    retry_after,
                )?;
                continue;
            }

            self.rate_limit.on_non_rate_limit_response();
            return Ok((resp, permit));
        }

        unreachable!("rate-limit loop either returns or trips circuit breaker on final attempt")
    }

    /// Multipart upload for a large blob. Only create-only / unconditional
    /// puts reach here (see `put_file_with_progress`), so the create-only
    /// condition on Complete is best-effort: content-addressed keys make an
    /// ignored `If-None-Match` an idempotent rewrite — the same rule the
    /// degraded single-PUT path already relies on.
    async fn put_file_multipart(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        condition: &PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> Result<PutOutcome, MultipartFailure> {
        let upload_id = {
            let (resp, _permit) = self
                .send(
                    "POST",
                    key,
                    &[("uploads".to_string(), String::new())],
                    None,
                    Vec::new(),
                )
                .await?;
            let status = resp.status();
            if matches!(
                status,
                reqwest::StatusCode::BAD_REQUEST
                    | reqwest::StatusCode::FORBIDDEN
                    | reqwest::StatusCode::METHOD_NOT_ALLOWED
                    | reqwest::StatusCode::NOT_IMPLEMENTED
            ) {
                // Some gateways do not implement multipart at all; 403 can also
                // mean credentials scoped to plain PutObject. Either way the
                // single PUT is the compatibility path.
                return Err(MultipartFailure::Unsupported);
            }
            let xml = check(resp, "CreateMultipartUpload", key)
                .await?
                .text()
                .await
                .map_err(|e| AppError::message(format!("CreateMultipartUpload {key}: {e}")))?;
            parse_upload_id(&xml).ok_or_else(|| {
                AppError::message(format!("CreateMultipartUpload {key}: missing UploadId"))
            })?
        };

        let result = self
            .upload_parts(key, file, len, &upload_id, condition, on_bytes)
            .await;
        if !matches!(result, Ok(PutOutcome::Ok)) {
            // Best effort: orphaned parts otherwise accrue storage charges
            // until the bucket's lifecycle rules clean them up.
            let _ = self
                .send(
                    "DELETE",
                    key,
                    &[("uploadId".to_string(), upload_id.clone())],
                    None,
                    Vec::new(),
                )
                .await;
        }
        result
    }

    /// Upload every part in order (blob lanes already run concurrently),
    /// then complete the upload.
    async fn upload_parts(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        upload_id: &str,
        condition: &PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> Result<PutOutcome, MultipartFailure> {
        let mut reader = tokio::fs::File::open(file).await.map_err(AppError::from)?;
        let part_count = len.div_ceil(PART_SIZE);
        let mut parts = Vec::new();
        let mut base = 0_u64;
        for number in 1..=part_count {
            let part_len = PART_SIZE.min(len - base);
            let mut buf = vec![0u8; part_len as usize];
            reader.read_exact(&mut buf).await.map_err(AppError::from)?;
            let etag = self
                .upload_part(
                    key,
                    upload_id,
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

        // CompleteMultipartUpload XML; quoted part ETags need `"` escaped.
        let mut xml = String::from("<CompleteMultipartUpload>");
        for (number, etag) in &parts {
            let escaped = etag
                .replace('&', "&amp;")
                .replace('"', "&quot;")
                .replace('<', "&lt;");
            xml.push_str(&format!(
                "<Part><PartNumber>{number}</PartNumber><ETag>{escaped}</ETag></Part>"
            ));
        }
        xml.push_str("</CompleteMultipartUpload>");

        let query = [("uploadId".to_string(), upload_id.to_string())];
        let condition_header = match condition {
            PutCondition::IfNoneMatch => Some(("If-None-Match", "*".to_string())),
            _ => None,
        };
        // The server assembles the parts before answering; give Complete the
        // bulk client's timeout headroom, not the control plane's 60s.
        let retry_without_condition = {
            let (resp, _permit) = self
                .send_via(
                    &self.bulk,
                    "POST",
                    key,
                    &query,
                    condition_header.clone(),
                    xml.clone().into_bytes(),
                )
                .await?;
            let status = resp.status();
            if status == reqwest::StatusCode::PRECONDITION_FAILED {
                return Ok(PutOutcome::PreconditionFailed);
            }
            // AWS honors If-None-Match on Complete; R2 and some gateways reject
            // the header itself. Retrying without it is safe for the
            // content-addressed blobs that reach this path.
            if condition_header.is_some()
                && matches!(
                    status,
                    reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::NOT_IMPLEMENTED
                )
            {
                true
            } else {
                check_complete(resp, key).await?;
                false
            }
        };
        if retry_without_condition {
            let (resp, _permit) = self
                .send_via(&self.bulk, "POST", key, &query, None, xml.into_bytes())
                .await?;
            if resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
                return Ok(PutOutcome::PreconditionFailed);
            }
            check_complete(resp, key).await?;
        }
        Ok(PutOutcome::Ok)
    }

    /// PUT one part, retrying transport failures in place (idempotent) and
    /// riding the shared `429`/`503` backoff / circuit-breaker machinery.
    #[allow(clippy::too_many_arguments)]
    async fn upload_part(
        &self,
        key: &str,
        upload_id: &str,
        number: u64,
        bytes: bytes::Bytes,
        base: u64,
        total: u64,
        on_bytes: ByteProgress<'_>,
    ) -> Result<String, AppError> {
        let payload_hash = hex::encode(Sha256::digest(&bytes));
        let query = [
            ("partNumber".to_string(), number.to_string()),
            ("uploadId".to_string(), upload_id.to_string()),
        ];
        let part_len = bytes.len() as u64;
        let mut transport_retries = 0_usize;
        let mut rate_attempt = 0_usize;
        loop {
            let permit = self.rate_limit.acquire_pacing_permit().await?;
            let dispatched_epoch = self.rate_limit.wait_before_attempt().await?;
            // A retry rewinds to this part's start; the engine refunds the
            // file-level progress between `base` and the previous sample.
            on_bytes(base, Some(total));
            let signed = self.sign("PUT", key, &query, &payload_hash)?;
            let counter = Arc::new(AtomicU64::new(0));
            let body = counted_bytes_body(bytes.clone(), counter.clone());
            let mut request = self
                .bulk
                .request(signed.method.clone(), signed.url.clone())
                .header(reqwest::header::CONTENT_LENGTH, part_len)
                .body(body);
            for (name, value) in &signed.headers {
                request = request.header(*name, value.clone());
            }
            let part_progress =
                |done: u64, _total: Option<u64>| on_bytes((base + done).min(total), Some(total));
            let resp = match send_once_with_progress(
                signed.method,
                &signed.url,
                request,
                counter,
                part_len,
                stall_window(part_len),
                &part_progress,
            )
            .await
            {
                Ok(resp) => resp,
                Err(e) => {
                    drop(permit);
                    if transport_retries >= MAX_PART_TRANSPORT_RETRIES {
                        return Err(e);
                    }
                    transport_retries += 1;
                    log::warn!(
                        target: "agentero::sync",
                        "S3 UploadPart {key} #{number} attempt {transport_retries}: {e}; retrying part"
                    );
                    tokio::time::sleep(Duration::from_millis(500 * transport_retries as u64)).await;
                    continue;
                }
            };

            if is_rate_limited_status(resp.status()) {
                let status = resp.status();
                let retry_after =
                    parse_retry_after(resp.headers(), self.rate_limit.max_retry_after);
                drop(resp);
                drop(permit);
                self.rate_limit.on_rate_limited(
                    rate_attempt,
                    dispatched_epoch,
                    "PUT",
                    key,
                    status,
                    retry_after,
                )?;
                rate_attempt += 1;
                continue;
            }

            self.rate_limit.on_non_rate_limit_response();
            let resp = check(resp, "UploadPart", key).await?;
            let etag = etag_of(&resp);
            if etag.is_empty() {
                return Err(AppError::message(format!(
                    "UploadPart {key} #{number}: missing ETag"
                )));
            }
            return Ok(etag);
        }
    }
}

struct SignedRequest {
    method: reqwest::Method,
    url: String,
    headers: Vec<(&'static str, String)>,
}

/// Extract `UploadId` from an InitiateMultipartUploadResult document.
fn parse_upload_id(xml: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(xml).ok()?;
    doc.descendants()
        .find(|n| n.has_tag_name("UploadId"))
        .and_then(|n| n.text())
        .map(str::to_owned)
}

/// Complete can fail inside a `200 OK` body (S3 defers the error into the
/// payload to keep the connection alive); treat that as a failure too.
async fn check_complete(resp: reqwest::Response, key: &str) -> Result<(), AppError> {
    let resp = check(resp, "CompleteMultipartUpload", key).await?;
    let body = resp
        .text()
        .await
        .map_err(|e| AppError::message(format!("CompleteMultipartUpload {key}: {e}")))?;
    if let Ok(doc) = roxmltree::Document::parse(&body) {
        if doc.root_element().has_tag_name("Error") {
            let detail: String = body.chars().take(300).collect();
            return Err(AppError::message(format!(
                "CompleteMultipartUpload {key}: {detail}"
            )));
        }
    }
    Ok(())
}

/// Hash an upload file on the blocking pool when a caller did not already
/// have the encoded payload digest (S3 signs it).
async fn sha256_file(path: &Path) -> Result<String, AppError> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut file = std::fs::File::open(path)?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 65536];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok::<_, AppError>(hex::encode(hasher.finalize()))
    })
    .await
    .map_err(|e| AppError::message(format!("hash upload: {e}")))?
}

impl RemoteStore for S3Client {
    /// Bucket access check via a one-key listing.
    async fn ensure_root(&self) -> Result<(), AppError> {
        self.list("", 1).await.map(|_| ())
    }

    /// GET an object. `None` on 404; otherwise `(body, etag)`.
    async fn get(&self, key: &str) -> Result<Option<(Vec<u8>, String)>, AppError> {
        let (resp, _permit) = self.send("GET", key, &[], None, Vec::new()).await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let resp = check(resp, "GET", key).await?;
        let etag = etag_of(&resp);
        let body = resp
            .bytes()
            .await
            .map_err(|e| AppError::message(format!("GET {key}: {e}")))?;
        Ok(Some((body.to_vec(), etag)))
    }

    async fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> Result<Option<String>, AppError> {
        let (resp, _permit) = self
            .send_via(&self.bulk, "GET", key, &[], None, Vec::new())
            .await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let resp = check(resp, "GET", key).await?;
        let etag = etag_of(&resp);
        response_to_file_with_progress(resp, &format!("GET {key}"), dest, on_bytes).await?;
        Ok(Some(etag))
    }

    async fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition,
    ) -> Result<PutOutcome, AppError> {
        let (resp, _permit) = self
            .send("PUT", key, &[], condition.header()?, body)
            .await?;
        if resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
            return Ok(PutOutcome::PreconditionFailed);
        }
        check(resp, "PUT", key).await?;
        Ok(PutOutcome::Ok)
    }

    async fn put_file_with_progress(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        sha256: Option<&str>,
        condition: PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> Result<PutOutcome, AppError> {
        // Large content-addressed blobs go multipart. `If-Match` replaces
        // (HEAD / manifests) are small and stay on the single-PUT CAS path —
        // CompleteMultipartUpload cannot express If-Match.
        if len > MULTIPART_THRESHOLD
            && !matches!(condition, PutCondition::IfMatch(_))
            && !self.multipart_unsupported.load(Ordering::Relaxed)
        {
            match self
                .put_file_multipart(key, file, len, &condition, on_bytes)
                .await
            {
                Ok(outcome) => return Ok(outcome),
                Err(MultipartFailure::Unsupported) => {
                    self.multipart_unsupported.store(true, Ordering::Relaxed);
                    log::warn!(
                        target: "agentero::sync",
                        "S3 store rejected multipart upload; falling back to single PUT for {key}"
                    );
                }
                Err(MultipartFailure::Failed(e)) => return Err(e),
            }
        }
        // S3 signs the encoded payload, so it must be known before the body
        // is streamed. Callers that compressed the blob already have it.
        let payload_hash = match sha256 {
            Some(hash) => hash.to_string(),
            None => sha256_file(file).await?,
        };
        let extra_header = condition.header()?;

        for attempt in 0..=MAX_RATE_LIMIT_RETRIES {
            let _permit = self.rate_limit.acquire_pacing_permit().await?;
            let dispatched_epoch = self.rate_limit.wait_before_attempt().await?;
            if attempt > 0 {
                on_bytes(0, Some(len));
            }
            let signed = self.sign("PUT", key, &[], &payload_hash)?;
            let counter = Arc::new(AtomicU64::new(0));
            let body = file_body(file, counter.clone()).await?;
            let mut request = self
                .bulk
                .request(signed.method.clone(), signed.url.clone())
                .header(reqwest::header::CONTENT_LENGTH, len)
                .body(body);
            for (name, value) in &signed.headers {
                request = request.header(*name, value.clone());
            }
            if let Some((name, value)) = &extra_header {
                request = request.header(*name, value.clone());
            }
            let resp = send_once_with_progress(
                signed.method,
                &signed.url,
                request,
                counter,
                len,
                stall_window(len),
                on_bytes,
            )
            .await?;

            if is_rate_limited_status(resp.status()) {
                let status = resp.status();
                let retry_after =
                    parse_retry_after(resp.headers(), self.rate_limit.max_retry_after);
                drop(resp);
                self.rate_limit.on_rate_limited(
                    attempt,
                    dispatched_epoch,
                    "PUT",
                    key,
                    status,
                    retry_after,
                )?;
                continue;
            }

            self.rate_limit.on_non_rate_limit_response();
            if resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
                return Ok(PutOutcome::PreconditionFailed);
            }
            check(resp, "PUT", key).await?;
            return Ok(PutOutcome::Ok);
        }

        unreachable!("rate-limit loop either returns or trips circuit breaker on final attempt")
    }

    async fn probe_conditional_writes(&self) -> Result<bool, AppError> {
        let key = format!(".sync-probe-{}", uuid::Uuid::new_v4().simple());
        let result = super::store::probe_conditions(self, &key).await;
        let cleanup = self.delete(&key).await;
        result.and_then(|supported| cleanup.map(|_| supported))
    }

    async fn try_acquire_publish_lock(&self, device_id: &str) -> Result<LockOutcome, AppError> {
        let key = lock_key(device_id)?;
        let body = serde_json::to_vec(&LockInfo {
            device_id: device_id.to_string(),
            acquired_at: crate::time::now_rfc3339_millis(),
        })?;
        let started = std::time::Instant::now();
        let result = async {
            if self.put(&key, body, PutCondition::Unconditional).await? != PutOutcome::Ok {
                return Err(AppError::message("S3 publish lock PUT was rejected"));
            }
            let candidates = self.list_locks().await?;
            // PUT and LIST must be strongly consistent. A later contender must
            // back off even when its timestamp ties with the current holder's.
            let Some(ours) = candidates.iter().find(|lock| lock.device_id == device_id) else {
                return Ok(LockOutcome::Busy);
            };
            let has_competitor = candidates.iter().any(|lock| {
                lock.device_id != device_id
                    && match (ours.modified_at, lock.modified_at) {
                        // Compare times from the same store. Keep the TTL boundary
                        // live because LastModified may have only second precision.
                        (Some(ours), Some(other)) => {
                            ours.saturating_sub(other) <= PUBLISH_LOCK_TTL_SECS
                        }
                        // A device clock cannot tell us when a competing lock expires.
                        _ => true,
                    }
            });
            // Leave half the TTL for the engine's HEAD re-check and publish.
            if has_competitor || started.elapsed().as_secs() >= (PUBLISH_LOCK_TTL_SECS as u64) / 2 {
                return Ok(LockOutcome::Busy);
            }
            Ok(LockOutcome::Acquired)
        }
        .await;
        if !matches!(result, Ok(LockOutcome::Acquired)) {
            let _ = self.delete(&key).await;
        }
        result
    }

    async fn release_publish_lock(&self, device_id: &str) -> Result<(), AppError> {
        self.delete(&lock_key(device_id)?).await
    }
}

/// AWS canonical URI encoding (unreserved chars pass through).
fn uri_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// HMAC-SHA256 (RFC 2104). Hand-rolled to reuse the crate's sha2 without
/// pulling a digest-version-matched `hmac` dependency.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner);
    outer.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::sync::store::SyncStore;
    use chrono::TimeZone;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

    /// RFC 4231 test case 2 (short key, "what do ya want for nothing?").
    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        let out = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex::encode(out),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    /// RFC 4231 test case 3 (key/data of 0xaa/0xdd bytes).
    #[test]
    fn hmac_sha256_matches_rfc_4231_binary() {
        let out = hmac_sha256(&[0xaa; 20], &[0xdd; 50]);
        assert_eq!(
            hex::encode(out),
            "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
        );
    }

    #[test]
    fn uri_encode_escapes_reserved() {
        assert_eq!(uri_encode("a-b_c.d~e"), "a-b_c.d~e");
        assert_eq!(uri_encode("a b/c"), "a%20b%2Fc");
    }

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

    #[derive(Debug)]
    struct CapturedRequest {
        method: String,
        /// Raw request target (`/bucket/key?query`) as sent on the wire.
        target: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
        started_at: Instant,
    }

    fn test_s3_config(
        endpoint: &str,
        user_agent: Option<&str>,
        min_request_interval_ms: Option<u32>,
    ) -> SyncBackendConfig {
        SyncBackendConfig {
            endpoint: endpoint.to_string(),
            region: "us-east-1".into(),
            bucket: "vault".into(),
            prefix: "p".into(),
            access_key: "test-ak".into(),
            secret_key: "test-sk".into(),
            force_path_style: true,
            user_agent: user_agent.map(str::to_owned),
            min_request_interval_ms,
            ..SyncBackendConfig::default()
        }
    }

    /// Serve one HTTP/1.1 request on loopback and return the raw request header block.
    fn serve_s3_once(response: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 8192];
            let header_end = loop {
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0, "client closed before request headers");
                request.extend_from_slice(&buf[..n]);
                if let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            stream.write_all(response).unwrap();
            stream.flush().unwrap();
            String::from_utf8_lossy(&request[..header_end]).into_owned()
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn s3_client_new_rejects_invalid_user_agent() {
        for bad in [
            "rclone/v1.70.0\r\nX-Injected: 1",
            "rclone/v1.70.0\n",
            "\r\n",
            "bad\0ua",
            "bad\x7fua",
        ] {
            let cfg = test_s3_config("http://127.0.0.1:9000", Some(bad), None);
            let err = S3Client::new(&cfg)
                .err()
                .expect("invalid UA must be rejected")
                .to_string();
            assert!(
                err.contains("User-Agent"),
                "expected User-Agent error for {bad:?}, got {err}"
            );
        }
        assert!(S3Client::new(&test_s3_config("http://127.0.0.1:9000", Some("   "), None)).is_ok());
    }

    #[tokio::test]
    async fn s3_client_sends_custom_user_agent_and_keeps_sigv4_unsigned_headers_clean() {
        let body = "<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
        let ok_resp: &'static [u8] = Box::leak(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
            .into_boxed_slice(),
        );

        // 1. Configured User-Agent (with surrounding whitespace) is trimmed and sent,
        //    and is NOT added to SigV4 SignedHeaders.
        let (endpoint, server) = serve_s3_once(ok_resp);
        let cfg = test_s3_config(&endpoint, Some("  rclone/v1.70.0  "), None);
        let client = S3Client::new(&cfg).unwrap();
        client.ensure_root().await.unwrap();
        let raw_headers = server.join().unwrap();
        let lower = raw_headers.to_ascii_lowercase();
        assert!(
            lower
                .lines()
                .any(|line| line == "user-agent: rclone/v1.70.0"),
            "expected exact User-Agent header, got:\n{raw_headers}"
        );
        let auth_line = lower
            .lines()
            .find(|line| line.starts_with("authorization:"))
            .expect("missing SigV4 authorization header");
        assert!(
            !auth_line.contains("user-agent"),
            "User-Agent must not appear in SigV4 SignedHeaders: {auth_line}"
        );

        // 2. Mirror store path (`SyncStore::new` used by `publish_mirror` / `test_mirror_connection`)
        //    also honors `user_agent`.
        let (mirror_endpoint, mirror_server) = serve_s3_once(ok_resp);
        let mirror_cfg =
            test_s3_config(&mirror_endpoint, Some("rclone/v1.70.0"), None).normalized();
        let mirror_store =
            crate::features::sync::store::SyncStore::new(&mirror_cfg, Path::new(".")).unwrap();
        mirror_store.ensure_root().await.unwrap();
        let mirror_headers = mirror_server.join().unwrap().to_ascii_lowercase();
        assert!(
            mirror_headers
                .lines()
                .any(|line| line == "user-agent: rclone/v1.70.0"),
            "mirror S3 SyncStore must send custom User-Agent:\n{mirror_headers}"
        );

        // 3. Omitted or whitespace-only User-Agent preserves default behavior (no forced UA header).
        for unset in [None, Some("   \t ")] {
            let (endpoint, server) = serve_s3_once(ok_resp);
            let client = S3Client::new(&test_s3_config(&endpoint, unset, None)).unwrap();
            client.ensure_root().await.unwrap();
            let raw_headers = server.join().unwrap();
            let lower = raw_headers.to_ascii_lowercase();
            assert!(
                !lower.lines().any(|line| line.starts_with("user-agent:")),
                "expected no User-Agent header when unset ({unset:?}), got:\n{raw_headers}"
            );
        }
    }

    fn stepping_clock() -> TestClock {
        let step = AtomicI64::new(0);
        Arc::new(move || {
            let offset = step.fetch_add(10, Ordering::SeqCst);
            Utc.timestamp_opt(1_760_000_000 + offset, 0).unwrap()
        })
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> CapturedRequest {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut raw = Vec::new();
        let mut buf = [0u8; 16 * 1024];
        let mut started_at = None;
        let header_end = loop {
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "unexpected EOF before request headers");
            if started_at.is_none() {
                started_at = Some(Instant::now());
            }
            raw.extend_from_slice(&buf[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
        let mut lines = head.lines();
        let first = lines.next().unwrap_or("");
        let mut parts = first.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let target = parts.next().unwrap_or("").to_string();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        while raw.len() < header_end + content_len {
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "unexpected EOF before request body");
            raw.extend_from_slice(&buf[..n]);
        }
        CapturedRequest {
            method,
            target,
            headers,
            body: raw[header_end..header_end + content_len].to_vec(),
            started_at: started_at.unwrap_or_else(Instant::now),
        }
    }

    fn spawn_scripted_server(
        responses: Vec<Vec<u8>>,
    ) -> (
        String,
        Arc<AtomicUsize>,
        std::thread::JoinHandle<Vec<CapturedRequest>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_clone = accepted.clone();
        let handle = std::thread::spawn(move || {
            let mut captured = Vec::with_capacity(responses.len());
            for resp in responses {
                let (mut stream, _) = listener.accept().unwrap();
                accepted_clone.fetch_add(1, Ordering::SeqCst);
                let req = read_http_request(&mut stream);
                captured.push(req);
                stream.write_all(&resp).unwrap();
                stream.flush().unwrap();
            }
            captured
        });
        (format!("http://{addr}"), accepted, handle)
    }

    #[tokio::test]
    async fn send_retries_429_and_503_with_fresh_sigv4_and_never_retries_other_4xx() {
        let responses = vec![
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                .to_vec(),
            // Non-rate-limit 4xx responses must NEVER be retried:
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
            b"HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 12\r\nConnection: close\r\n\r\nAccessDenied"
                .to_vec(),
        ];
        let (endpoint, accepted, server) = spawn_scripted_server(responses);
        let cfg = test_s3_config(&endpoint, None, None);
        let client = S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)])
            .with_test_clock(stepping_clock());

        let got = client.get("HEAD").await.unwrap();
        assert_eq!(got, Some((b"ok".to_vec(), "\"v1\"".to_string())));
        assert_eq!(accepted.load(Ordering::SeqCst), 3);

        // 404 -> None in 1 request (no retry).
        assert_eq!(client.get("missing").await.unwrap(), None);
        assert_eq!(accepted.load(Ordering::SeqCst), 4);

        // 412 -> PreconditionFailed in 1 request (no retry).
        assert_eq!(
            client
                .put("HEAD", b"{}".to_vec(), PutCondition::IfNoneMatch)
                .await
                .unwrap(),
            PutOutcome::PreconditionFailed
        );
        assert_eq!(accepted.load(Ordering::SeqCst), 5);

        // 403 -> immediate error in 1 request (no retry).
        let err = client.get("forbidden").await.unwrap_err().to_string();
        assert!(err.contains("403"), "expected 403 error, got {err}");
        assert_eq!(accepted.load(Ordering::SeqCst), 6);

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        // Every retry attempt must re-sign with a fresh x-amz-date and signature.
        let d0 = &captured[0].headers["x-amz-date"];
        let d1 = &captured[1].headers["x-amz-date"];
        let d2 = &captured[2].headers["x-amz-date"];
        assert_ne!(d0, d1);
        assert_ne!(d1, d2);
        assert_ne!(
            captured[0].headers["authorization"],
            captured[1].headers["authorization"]
        );
        assert_ne!(
            captured[1].headers["authorization"],
            captured[2].headers["authorization"]
        );
    }

    #[tokio::test]
    async fn send_honors_retry_after_header_when_larger_than_default_backoff() {
        let responses = vec![
            b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let cfg = test_s3_config(&endpoint, None, None);
        let client = S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)]);

        let started = Instant::now();
        let outcome = client
            .put("vault.json", b"{}".to_vec(), PutCondition::IfNoneMatch)
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(outcome, PutOutcome::Ok);
        assert!(
            elapsed >= Duration::from_millis(900),
            "expected Retry-After: 1s to override 10ms test backoff, got {elapsed:?}"
        );
        server.join().unwrap();
    }

    #[tokio::test]
    async fn put_file_with_progress_retries_429_and_503_restreaming_body_and_resigning() {
        let responses = vec![
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"blob1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let cfg = test_s3_config(&endpoint, None, None);
        let client = S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)])
            .with_test_clock(stepping_clock());

        let tmp = tempfile::NamedTempFile::new().unwrap();
        let payload: Vec<u8> = (0..180_000).map(|i| (i % 251) as u8).collect();
        std::fs::write(tmp.path(), &payload).unwrap();
        let digest = hex::encode(Sha256::digest(&payload));

        let samples = Mutex::new(Vec::<(u64, Option<u64>)>::new());
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/test",
                tmp.path(),
                payload.len() as u64,
                Some(&digest),
                PutCondition::IfNoneMatch,
                &|done, total| samples.lock().unwrap().push((done, total)),
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 3);
        for (idx, req) in captured.iter().enumerate() {
            assert_eq!(req.method, "PUT");
            assert_eq!(
                req.body, payload,
                "attempt {idx} must stream full file body"
            );
            assert_eq!(req.headers["x-amz-content-sha256"], digest);
            assert_eq!(req.headers["if-none-match"], "*");
        }
        assert_ne!(
            captured[0].headers["x-amz-date"],
            captured[1].headers["x-amz-date"]
        );
        assert_ne!(
            captured[1].headers["x-amz-date"],
            captured[2].headers["x-amz-date"]
        );
        assert_ne!(
            captured[0].headers["authorization"],
            captured[1].headers["authorization"]
        );

        let samples = samples.lock().unwrap();
        let resets = samples
            .iter()
            .filter(|&&(done, total)| done == 0 && total == Some(payload.len() as u64))
            .count();
        assert!(
            resets >= 2,
            "expected progress reset to 0 before each of the 2 retries, got {samples:?}"
        );
        assert_eq!(
            samples.last().copied(),
            Some((payload.len() as u64, Some(payload.len() as u64)))
        );
    }

    #[tokio::test]
    async fn circuit_breaker_trips_on_sustained_429_and_short_circuits_subsequent_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_server = hits.clone();
        let server = std::thread::spawn(move || {
            // Expect exactly 3 attempts; keep listener alive briefly during assertions
            // so any unintended 4th connection would be counted.
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = read_http_request(&mut stream);
                hits_server.fetch_add(1, Ordering::SeqCst);
                stream
                    .write_all(
                        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap();
                stream.flush().unwrap();
            }
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(Duration::from_millis(40));
            if listener.accept().is_ok() {
                hits_server.fetch_add(1, Ordering::SeqCst);
            }
        });

        let cfg = test_s3_config(&format!("http://{addr}"), None, None);
        let client = S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(15)]);

        let err = client
            .put(
                "blobs/01/first",
                b"data".to_vec(),
                PutCondition::IfNoneMatch,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("429"), "expected 429 in message, got {err}");
        assert!(
            err.contains("preserved") && err.contains("resume"),
            "expected resume guidance in message, got {err}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 3);

        // Subsequent buffered and streamed requests abort immediately without hitting the server.
        let err2 = client.get("HEAD").await.unwrap_err().to_string();
        assert!(err2.contains("429"));

        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), b"hello").unwrap();
        let err3 = client
            .put_file_with_progress(
                "blobs/02/second",
                tmp.path(),
                5,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(err3.contains("429"));

        server.join().unwrap();
        assert_eq!(
            hits.load(Ordering::SeqCst),
            3,
            "circuit breaker must prevent any network request after tripping"
        );
    }

    #[tokio::test]
    async fn shared_cooldown_pauses_concurrent_callers_when_any_request_gets_429() {
        let responses = vec![
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"2\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let cfg = test_s3_config(&endpoint, None, None);
        let client = Arc::new(
            S3Client::new(&cfg)
                .unwrap()
                .with_backoff_delays([Duration::from_millis(120), Duration::from_millis(240)]),
        );

        let c1 = client.clone();
        let t1 = tokio::spawn(async move {
            c1.put("blobs/aa/1", b"one".to_vec(), PutCondition::IfNoneMatch)
                .await
                .unwrap()
        });
        // Let t1 hit the 429 and install the shared 120ms cooldown.
        tokio::time::sleep(Duration::from_millis(25)).await;
        let t2_queued_at = Instant::now();
        let c2 = client.clone();
        let t2 = tokio::spawn(async move {
            c2.put("blobs/bb/2", b"two".to_vec(), PutCondition::IfNoneMatch)
                .await
                .unwrap()
        });

        let (o1, o2) = tokio::join!(t1, t2);
        assert_eq!(o1.unwrap(), PutOutcome::Ok);
        assert_eq!(o2.unwrap(), PutOutcome::Ok);
        let t2_elapsed = t2_queued_at.elapsed();
        assert!(
            t2_elapsed >= Duration::from_millis(75),
            "second caller should pause for the shared cooldown instead of hammering immediately, got {t2_elapsed:?}"
        );

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 3);
        let gap = captured[1]
            .started_at
            .duration_since(captured[0].started_at);
        assert!(
            gap >= Duration::from_millis(100),
            "expected >=100ms shared cooldown gap after 429, got {gap:?}"
        );
    }

    #[tokio::test]
    async fn concurrent_unpaced_429_wave_shares_one_cooldown_without_tripping_breaker() {
        // 4 concurrent unpaced PUTs (no `min_request_interval_ms`) all rejected
        // with 429 on attempt 0: only the first failure counts toward the
        // breaker, sibling failures from the same wave join the shared cooldown,
        // everyone waits one cooldown together, and attempt 1 succeeds — the
        // breaker must not trip on a single initial burst.
        let responses = vec![
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ];
        let (endpoint, accepted, server) = spawn_scripted_server(responses);
        let cfg = test_s3_config(&endpoint, None, None);
        let client = Arc::new(
            S3Client::new(&cfg)
                .unwrap()
                .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)]),
        );

        let mut tasks = Vec::new();
        for i in 0..4 {
            let client = client.clone();
            tasks.push(tokio::spawn(async move {
                client
                    .put(
                        &format!("blobs/0{i}/wave"),
                        format!("payload-{i}").into_bytes(),
                        PutCondition::IfNoneMatch,
                    )
                    .await
            }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap(), PutOutcome::Ok);
        }
        assert_eq!(accepted.load(Ordering::SeqCst), 8);

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 8);
        // Attempt 0 wave and attempt 1 wave are separated by the shared cooldown.
        let wave_gap = captured[4]
            .started_at
            .duration_since(captured[3].started_at);
        assert!(
            wave_gap >= Duration::from_millis(5),
            "expected the second wave to wait for the shared cooldown, got {wave_gap:?}"
        );
    }

    #[tokio::test]
    async fn min_request_interval_ms_enforces_spacing_and_single_concurrency_via_sync_store() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let active_srv = active.clone();
        let max_active_srv = max_active.clone();

        let server = std::thread::spawn(move || {
            let mut starts = Vec::new();
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_http_request(&mut stream);
                let cur = active_srv.fetch_add(1, Ordering::SeqCst) + 1;
                max_active_srv.fetch_max(cur, Ordering::SeqCst);
                starts.push(req.started_at);
                // Hold the request open briefly so unserialized callers would overlap.
                std::thread::sleep(Duration::from_millis(25));
                active_srv.fetch_sub(1, Ordering::SeqCst);
                stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap();
                stream.flush().unwrap();
            }
            starts
        });

        let cfg = test_s3_config(&format!("http://{addr}"), None, Some(65));
        let tmp_dir = tempfile::tempdir().unwrap();
        // Exercise SyncStore::new (used by both primary sync and S3 mirror backups).
        let store = Arc::new(SyncStore::new(&cfg, tmp_dir.path()).unwrap());

        let file_path = tmp_dir.path().join("blob.bin");
        std::fs::write(&file_path, b"paced-payload").unwrap();

        let mut tasks = Vec::new();
        for i in 0..4 {
            let store = store.clone();
            let path = file_path.clone();
            tasks.push(tokio::spawn(async move {
                store
                    .put_file_with_progress(
                        &format!("blobs/0{i}/blob"),
                        &path,
                        13,
                        None,
                        PutCondition::IfNoneMatch,
                        &|_, _| {},
                    )
                    .await
                    .unwrap()
            }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap(), PutOutcome::Ok);
        }

        let starts = server.join().unwrap();
        assert_eq!(starts.len(), 4);
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            1,
            "paced S3 store must serialize requests to single concurrency"
        );
        for pair in starts.windows(2) {
            let delta = pair[1].duration_since(pair[0]);
            assert!(
                delta >= Duration::from_millis(55),
                "expected consecutive request starts spaced by ~65ms, got {delta:?}"
            );
        }
    }

    fn http_response(status: &str, headers: &[(&str, &str)], body: &str) -> Vec<u8> {
        let mut head = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (name, value) in headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        head.push_str("\r\n");
        let mut out = head.into_bytes();
        out.extend_from_slice(body.as_bytes());
        out
    }

    fn initiate_ok() -> Vec<u8> {
        http_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            "<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>",
        )
    }

    fn part_ok(etag: &str) -> Vec<u8> {
        http_response("200 OK", &[("ETag", etag)], "")
    }

    fn complete_ok() -> Vec<u8> {
        http_response(
            "200 OK",
            &[],
            "<CompleteMultipartUploadResult><ETag>\"final-3\"</ETag></CompleteMultipartUploadResult>",
        )
    }

    /// 18 MiB payload → parts of 8 + 8 + 2 MiB under `PART_SIZE`.
    fn large_tmp_file() -> (tempfile::NamedTempFile, Vec<u8>) {
        let payload: Vec<u8> = (0..18 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), &payload).unwrap();
        (tmp, payload)
    }

    const PART_SIZES: [usize; 3] = [8 * 1024 * 1024, 8 * 1024 * 1024, 2 * 1024 * 1024];

    #[tokio::test]
    async fn large_blob_uploads_via_multipart_with_uniform_parts_and_signed_queries() {
        let (tmp, payload) = large_tmp_file();
        let len = payload.len() as u64;
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            complete_ok(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
        let samples = Mutex::new(Vec::<(u64, Option<u64>)>::new());
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                len,
                None,
                PutCondition::IfNoneMatch,
                &|done, total| samples.lock().unwrap().push((done, total)),
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 5);
        assert_eq!(captured[0].method, "POST");
        assert!(
            captured[0].target.ends_with("?uploads="),
            "initiate must sign the uploads subresource: {}",
            captured[0].target
        );
        let mut off = 0;
        for (i, size) in PART_SIZES.iter().enumerate() {
            let req = &captured[i + 1];
            assert_eq!(req.method, "PUT");
            assert!(req.target.contains(&format!("partNumber={}", i + 1)));
            assert!(req.target.contains("uploadId=up-1"));
            assert_eq!(req.body, payload[off..off + size], "part {} bytes", i + 1);
            assert_eq!(
                req.headers["x-amz-content-sha256"],
                hex::encode(Sha256::digest(&payload[off..off + size])),
                "each part signs its own payload hash"
            );
            off += size;
        }
        let complete = &captured[4];
        assert_eq!(complete.method, "POST");
        assert!(complete.target.contains("uploadId=up-1"));
        assert_eq!(complete.headers["if-none-match"], "*");
        let xml = String::from_utf8(complete.body.clone()).unwrap();
        assert!(xml.contains("<ETag>&quot;p1&quot;</ETag>"), "got {xml}");
        assert!(xml.contains("<PartNumber>3</PartNumber>"));

        let samples = samples.lock().unwrap();
        assert_eq!(samples.last().copied(), Some((len, Some(len))));
        assert!(
            samples.windows(2).all(|w| w[1].0 >= w[0].0),
            "happy-path progress must be monotonic: {samples:?}"
        );
    }

    #[tokio::test]
    async fn failed_part_retries_in_place_without_resending_other_parts() {
        let (tmp, payload) = large_tmp_file();
        let len = payload.len() as u64;
        let responses = vec![
            initiate_ok(),
            // Part 1: connection dropped before any response byte.
            Vec::new(),
            part_ok("\"p1\""),
            // Part 2: rate limited once, then accepted.
            http_response("429 Too Many Requests", &[], ""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            complete_ok(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None))
            .unwrap()
            .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)]);
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                len,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);

        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 7);
        let p1 = &payload[..PART_SIZES[0]];
        assert_eq!(captured[1].body, p1, "part 1 first attempt");
        assert_eq!(captured[2].body, p1, "part 1 must be re-sent in place");
        let p2 = &payload[PART_SIZES[0]..PART_SIZES[0] + PART_SIZES[1]];
        assert_eq!(captured[3].body, p2);
        assert_eq!(captured[4].body, p2);
        assert_eq!(
            captured[5].body,
            payload[PART_SIZES[0] + PART_SIZES[1]..],
            "part 3 sent exactly once"
        );
        assert_eq!(captured[6].method, "POST");
    }

    #[tokio::test]
    async fn multipart_rejection_falls_back_to_single_put_and_caches_the_verdict() {
        let (tmp, payload) = large_tmp_file();
        let len = payload.len() as u64;
        let digest = hex::encode(Sha256::digest(&payload));
        let responses = vec![
            http_response(
                "501 Not Implemented",
                &[],
                "<Error><Code>NotImplemented</Code></Error>",
            ),
            part_ok("\"blob\""),
            part_ok("\"blob\""),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
        for _ in 0..2 {
            let outcome = client
                .put_file_with_progress(
                    "blobs/aa/big",
                    tmp.path(),
                    len,
                    Some(&digest),
                    PutCondition::IfNoneMatch,
                    &|_, _| {},
                )
                .await
                .unwrap();
            assert_eq!(outcome, PutOutcome::Ok);
        }
        let captured = server.join().unwrap();
        assert_eq!(
            captured.len(),
            3,
            "second upload must skip the multipart probe entirely"
        );
        for req in &captured[1..] {
            assert_eq!(req.method, "PUT");
            assert!(!req.target.contains('?'), "single PUT has no subresource");
            assert_eq!(req.body, payload);
            assert_eq!(req.headers["x-amz-content-sha256"], digest);
            assert_eq!(req.headers["if-none-match"], "*");
        }
    }

    #[tokio::test]
    async fn complete_retries_without_if_none_match_when_the_store_rejects_the_header() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            http_response(
                "400 Bad Request",
                &[],
                "<Error><Code>NotImplemented</Code></Error>",
            ),
            complete_ok(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                payload.len() as u64,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);
        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[4].headers["if-none-match"], "*");
        assert!(
            !captured[5].headers.contains_key("if-none-match"),
            "retry must drop the rejected conditional header"
        );
        assert_eq!(captured[5].body, captured[4].body, "same Complete payload");
    }

    #[tokio::test]
    async fn complete_precondition_failure_aborts_the_upload() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            http_response("412 Precondition Failed", &[], ""),
            http_response("204 No Content", &[], ""),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                payload.len() as u64,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::PreconditionFailed);
        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[5].method, "DELETE");
        assert!(captured[5].target.contains("uploadId=up-1"));
    }

    #[tokio::test]
    async fn complete_error_inside_200_body_fails_and_aborts() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            http_response("200 OK", &[], "<Error><Code>InternalError</Code></Error>"),
            http_response("204 No Content", &[], ""),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
        let err = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                payload.len() as u64,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("CompleteMultipartUpload"), "got {err}");
        assert!(err.contains("InternalError"), "got {err}");
        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[5].method, "DELETE");
    }

    #[tokio::test]
    async fn multipart_upload_with_request_pacing_does_not_deadlock() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            // Also exercise the CompleteMultipartUpload retry without
            // If-None-Match while single-concurrency request pacing is active.
            http_response(
                "400 Bad Request",
                &[],
                "<Error><Code>NotImplemented</Code></Error>",
            ),
            complete_ok(),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, Some(10))).unwrap();
        let outcome = tokio::time::timeout(
            Duration::from_secs(15),
            client.put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                payload.len() as u64,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            ),
        )
        .await
        .expect("multipart upload with request pacing must not deadlock")
        .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);
        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[0].method, "POST");
        assert!(captured[0].target.ends_with("?uploads="));
        assert_eq!(captured[4].headers["if-none-match"], "*");
        assert!(!captured[5].headers.contains_key("if-none-match"));
    }

    #[tokio::test]
    async fn multipart_abort_with_request_pacing_does_not_deadlock() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            initiate_ok(),
            part_ok("\"p1\""),
            part_ok("\"p2\""),
            part_ok("\"p3\""),
            http_response("412 Precondition Failed", &[], ""),
            http_response("204 No Content", &[], ""),
        ];
        let (endpoint, _, server) = spawn_scripted_server(responses);
        let client = S3Client::new(&test_s3_config(&endpoint, None, Some(10))).unwrap();
        let outcome = tokio::time::timeout(
            Duration::from_secs(15),
            client.put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                payload.len() as u64,
                None,
                PutCondition::IfNoneMatch,
                &|_, _| {},
            ),
        )
        .await
        .expect("multipart abort with request pacing must not deadlock")
        .unwrap();
        assert_eq!(outcome, PutOutcome::PreconditionFailed);
        let captured = server.join().unwrap();
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[5].method, "DELETE");
        assert!(captured[5].target.contains("uploadId=up-1"));
    }
}
