//! Backend-agnostic storage contract (Strategy): every backend implements
//! [`RemoteStore`], the engine is generic over it, and [`SyncStore`] is the
//! single composition point that picks a concrete client from the config at
//! runtime. Adding a backend = one new client module implementing the trait
//! + one enum variant.
//!
//! The engine-facing surface is deliberately narrow: `get` (with etag) and
//! conditional `put` carry the whole CAS protocol; `ensure_root` and the
//! conditional-write probe exist for `sync_configure`'s connection test.

use crate::error::AppError;
use crate::features::sync::agentero::AgenteroClient;
use crate::features::sync::config::{SyncBackendConfig, SyncBackendKind};
use crate::features::sync::s3::S3Client;
use crate::features::sync::webdav::WebdavClient;
use futures_util::TryStreamExt;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

pub enum PutCondition {
    /// Create-only (`If-None-Match: *`).
    IfNoneMatch,
    /// Replace-only when unchanged (`If-Match: <etag>`).
    IfMatch(String),
    /// Plain PUT. The caller supplies the safety guarantee (unique key,
    /// verified identity or publication under the device lock).
    Unconditional,
}

impl PutCondition {
    pub(super) fn header(self) -> Result<Option<(&'static str, String)>, AppError> {
        match self {
            Self::Unconditional => Ok(None),
            Self::IfNoneMatch => Ok(Some(("If-None-Match", "*".into()))),
            Self::IfMatch(tag) => {
                validate_etag(&tag)?;
                Ok(Some(("If-Match", tag)))
            }
        }
    }
}

fn is_etag_opaque(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte == 0x21 || (0x23..=0x7e).contains(&byte))
}

pub(super) fn validate_etag(tag: &str) -> Result<(), AppError> {
    let strong = tag
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .is_some_and(is_etag_opaque);
    if !strong {
        return Err(AppError::message("remote did not supply a strong ETag"));
    }
    Ok(())
}

/// Outcome of a publish-lock attempt.
#[derive(Debug, PartialEq, Eq)]
pub enum LockOutcome {
    /// This device holds the lock and may publish HEAD.
    Acquired,
    /// Another device holds a live lock; back off and retry.
    Busy,
    /// The backend has no publish-lock implementation.
    Unsupported,
}

pub(super) const PUBLISH_LOCK_PREFIX: &str = "locks/";

/// Compare server timestamps from the same listing, independent of each
/// device's clock. A competitor with an unknown age must be treated as live.
pub(super) struct LockCandidate {
    pub(super) device_id: String,
    pub(super) modified_at: Option<i64>,
}

pub(super) fn lock_id(name: &str) -> Option<&str> {
    name.strip_suffix(".json").filter(|id| {
        !id.is_empty()
            && id.len() <= 64
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub(super) fn lock_key(id: &str) -> String {
    format!("{PUBLISH_LOCK_PREFIX}{id}.json")
}

// Use a fresh id for each attempt. Cloned vaults and delayed cleanup must
// never share a lock. Even a later contender with the same timestamp waits.
pub(super) async fn acquire_lock<S: RemoteStore>(
    store: &S,
    id: &str,
    list: impl Future<Output = Result<Vec<LockCandidate>, AppError>>,
) -> Result<LockOutcome, AppError> {
    let key = lock_key(id);
    let body = serde_json::to_vec(&serde_json::json!({
        "deviceId": id,
        "acquiredAt": crate::time::now_rfc3339_millis(),
    }))?;
    if store.put(&key, body, PutCondition::Unconditional).await? != PutOutcome::Ok {
        return Err(AppError::message("publish lock PUT was rejected"));
    }
    let result = list.await.and_then(|locks| {
        let ours = locks
            .iter()
            .find(|lock| lock.device_id == id)
            .ok_or_else(|| AppError::message("publish lock missing from remote listing"))?;
        let busy = locks.iter().any(|other| {
            other.device_id != id
                && ours
                    .modified_at
                    .zip(other.modified_at)
                    .is_none_or(|(a, b)| a.saturating_sub(b) <= PUBLISH_LOCK_TTL_SECS)
        });
        Ok(if busy {
            LockOutcome::Busy
        } else {
            LockOutcome::Acquired
        })
    });
    if !matches!(result, Ok(LockOutcome::Acquired)) {
        let _ = store.release_publish_lock(id).await;
    }
    result
}

pub(super) async fn probe_conditions<S: RemoteStore>(
    store: &S,
    delete: impl AsyncFnOnce(&S, &str) -> Result<(), AppError>,
) -> Result<bool, AppError> {
    let key = format!(".sync-probe-{}", uuid::Uuid::new_v4().simple());
    if store.put(&key, vec![1], PutCondition::IfNoneMatch).await? != PutOutcome::Ok {
        return Err(AppError::message(
            "unexpected conflict creating the sync probe",
        ));
    }
    let result = probe_replace(store, &key).await;
    delete(store, &key).await?;
    result
}

// A current If-Match must succeed and a stale one must fail. The first
// HEAD is serialized separately, so ignoring If-None-Match alone is safe.
async fn probe_replace(store: &impl RemoteStore, key: &str) -> Result<bool, AppError> {
    let (_, tag) = store
        .get(key)
        .await?
        .filter(|(bytes, _)| bytes == &[1])
        .ok_or_else(|| AppError::message("sync probe missing or changed after creation"))?;
    if let Some(weak) = tag.strip_prefix("W/") {
        if weak.is_empty() || !is_etag_opaque(weak) {
            validate_etag(weak)?;
        }
        return Ok(false);
    }
    if tag.is_empty() || is_etag_opaque(&tag) {
        return Ok(false);
    }
    validate_etag(&tag)?;
    if store
        .put(key, vec![2], PutCondition::IfMatch(tag.clone()))
        .await?
        != PutOutcome::Ok
    {
        return Err(AppError::message("sync probe rejected its current ETag"));
    }
    Ok(
        store.put(key, vec![3], PutCondition::IfMatch(tag)).await?
            == PutOutcome::PreconditionFailed,
    )
}

#[derive(Debug, PartialEq, Eq)]
pub enum PutOutcome {
    Ok,
    /// The conditional write lost a race (412) — caller decides how to retry.
    PreconditionFailed,
}

/// Network byte callback: `(transferred, total)`. `total` is the encoded
/// HTTP payload size when the server reports it, not the uncompressed file
/// size; callers map it back to `FileEntry::size` for the visible counters.
pub type ByteProgress<'a> = &'a (dyn Fn(u64, Option<u64>) + Send + Sync);

/// The storage operations the sync engine relies on. Futures are `Send` so
/// generic engine functions stay usable from Tauri commands.
pub trait RemoteStore: Send + Sync {
    /// Verify credentials and that the store root is usable; backends that
    /// can (WebDAV) create the configured root when missing.
    fn ensure_root(&self) -> impl Future<Output = Result<(), AppError>> + Send;
    /// GET an object. `None` on 404; otherwise `(body, etag)`.
    fn get(
        &self,
        key: &str,
    ) -> impl Future<Output = Result<Option<(Vec<u8>, String)>, AppError>> + Send;
    fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition,
    ) -> impl Future<Output = Result<PutOutcome, AppError>> + Send;
    /// GET an object straight to `dest` (a staged temp file), reporting
    /// network bytes as they arrive. `None` on 404; otherwise the ETag.
    ///
    /// The default reads through [`RemoteStore::get`] and reports one final
    /// sample, so test stores and small objects keep working unchanged.
    fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> impl Future<Output = Result<Option<String>, AppError>> + Send {
        async move {
            match self.get(key).await? {
                Some((body, etag)) => {
                    tokio::fs::write(dest, &body).await?;
                    on_bytes(body.len() as u64, Some(body.len() as u64));
                    Ok(Some(etag))
                }
                None => Ok(None),
            }
        }
    }
    /// PUT a file's contents without loading the whole object into memory,
    /// reporting network bytes as the body is consumed.
    ///
    /// `len` is the encoded (compressed) length. `sha256` is the encoded
    /// payload hash, which S3 needs before signing; other backends ignore it.
    /// The default reads the file and forwards to [`RemoteStore::put`], so
    /// isolated test stores stay simple.
    fn put_file_with_progress(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        _sha256: Option<&str>,
        condition: PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> impl Future<Output = Result<PutOutcome, AppError>> + Send {
        async move {
            let body = tokio::fs::read(file).await?;
            if body.len() as u64 != len {
                return Err(AppError::message(format!(
                    "blob {key} changed while uploading"
                )));
            }
            let outcome = self.put(key, body, condition).await?;
            on_bytes(len, Some(len));
            Ok(outcome)
        }
    }
    /// A rejected or ignored precondition, absent ETag, weak ETag, or unquoted
    /// ETag means unsupported. Transport failures and malformed responses are
    /// errors.
    fn probe_conditional_writes(&self) -> impl Future<Output = Result<bool, AppError>> + Send;
    /// Publish lock: try to become the sole HEAD publisher.
    /// S3 and WebDAV implement it; the default is unsupported.
    fn try_acquire_publish_lock(
        &self,
        _device_id: &str,
    ) -> impl Future<Output = Result<LockOutcome, AppError>> + Send {
        async { Ok(LockOutcome::Unsupported) }
    }
    /// Best-effort release of this device's publish lock. TTL covers crashes;
    /// a failed release must never fail the pass that already published.
    fn release_publish_lock(
        &self,
        _device_id: &str,
    ) -> impl Future<Output = Result<(), AppError>> + Send {
        async { Ok(()) }
    }
}

/// How long a publish lock stays valid without a release. The hold window is
/// only a few requests (re-read HEAD, publish, read back), so no refresh is
/// needed; a holder that exceeds this aborts its pass instead of publishing.
pub(crate) const PUBLISH_LOCK_TTL_SECS: i64 = 90;

/// Runtime selection between the compiled-in backends.
pub enum SyncStore {
    S3(Box<S3Client>),
    Webdav(WebdavClient),
    Agentero(Box<AgenteroClient>),
}

impl SyncStore {
    pub fn new(cfg: &SyncBackendConfig, vault: &Path) -> Result<Self, AppError> {
        match cfg.backend {
            SyncBackendKind::S3 => Ok(Self::S3(Box::new(S3Client::new(cfg)?))),
            SyncBackendKind::Webdav => Ok(Self::Webdav(WebdavClient::new(cfg)?)),
            SyncBackendKind::Agentero => {
                Ok(Self::Agentero(Box::new(AgenteroClient::new(cfg, vault)?)))
            }
            SyncBackendKind::Git => Err(AppError::message(
                "git sync does not use the blob/manifest store",
            )),
        }
    }
}

impl RemoteStore for SyncStore {
    async fn ensure_root(&self) -> Result<(), AppError> {
        match self {
            Self::S3(c) => c.ensure_root().await,
            Self::Webdav(c) => c.ensure_root().await,
            Self::Agentero(c) => c.ensure_root().await,
        }
    }

    async fn get(&self, key: &str) -> Result<Option<(Vec<u8>, String)>, AppError> {
        match self {
            Self::S3(c) => c.get(key).await,
            Self::Webdav(c) => c.get(key).await,
            Self::Agentero(c) => c.get(key).await,
        }
    }

    async fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition,
    ) -> Result<PutOutcome, AppError> {
        match self {
            Self::S3(c) => c.put(key, body, condition).await,
            Self::Webdav(c) => c.put(key, body, condition).await,
            Self::Agentero(c) => c.put(key, body, condition).await,
        }
    }

    async fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> Result<Option<String>, AppError> {
        match self {
            Self::S3(c) => c.get_to_file_with_progress(key, dest, on_bytes).await,
            Self::Webdav(c) => c.get_to_file_with_progress(key, dest, on_bytes).await,
            Self::Agentero(c) => c.get_to_file_with_progress(key, dest, on_bytes).await,
        }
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
        match self {
            Self::S3(c) => {
                c.put_file_with_progress(key, file, len, sha256, condition, on_bytes)
                    .await
            }
            Self::Webdav(c) => {
                c.put_file_with_progress(key, file, len, sha256, condition, on_bytes)
                    .await
            }
            Self::Agentero(c) => {
                c.put_file_with_progress(key, file, len, sha256, condition, on_bytes)
                    .await
            }
        }
    }

    async fn probe_conditional_writes(&self) -> Result<bool, AppError> {
        match self {
            Self::S3(c) => c.probe_conditional_writes().await,
            Self::Webdav(c) => c.probe_conditional_writes().await,
            Self::Agentero(c) => c.probe_conditional_writes().await,
        }
    }

    async fn try_acquire_publish_lock(&self, device_id: &str) -> Result<LockOutcome, AppError> {
        match self {
            Self::S3(c) => c.try_acquire_publish_lock(device_id).await,
            Self::Webdav(c) => c.try_acquire_publish_lock(device_id).await,
            _ => Ok(LockOutcome::Unsupported),
        }
    }

    async fn release_publish_lock(&self, device_id: &str) -> Result<(), AppError> {
        match self {
            Self::S3(c) => c.release_publish_lock(device_id).await,
            Self::Webdav(c) => c.release_publish_lock(device_id).await,
            _ => Ok(()),
        }
    }
}

// ---- HTTP plumbing shared by the backend clients -------------------------
//
// One retry loop and one error formatter, so a backend client only decides
// how to build its authenticated request.

/// Client-level read-timeout backstop for bulk blob transfers. The precise
/// limit is the byte-progress watchdog in [`send_once_with_progress`] /
/// [`response_to_file_with_progress`]: a large PUT can legitimately spend
/// minutes without a single response byte while a buffering proxy forwards
/// the body over a slow uplink, and a fixed 60s read window misreads that as
/// a dead connection (issue #1433).
pub(crate) const BULK_READ_TIMEOUT: Duration = Duration::from_secs(660);

/// Build the control-plane HTTP client used for metadata, listings, and locks.
/// Fails fast on a dead endpoint; `read_timeout` only trips on a byte-free
/// window, so slow-but-alive transfers are unaffected.
pub(crate) fn control_client(builder: reqwest::ClientBuilder) -> Result<reqwest::Client, AppError> {
    builder
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| AppError::message(e.to_string()))
}

/// Build the HTTP client used for streamed blob transfers. Control-plane
/// requests (listings, HEAD/manifest/lock metadata) keep their tight
/// client-level timeouts instead.
pub(crate) fn bulk_client(builder: reqwest::ClientBuilder) -> Result<reqwest::Client, AppError> {
    builder
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(BULK_READ_TIMEOUT)
        .build()
        .map_err(|e| AppError::message(e.to_string()))
}

/// RFC 3986 unreserved percent-encoding (`A-Z a-z 0-9 - _ . ~` pass through;
/// everything else is `%XX` uppercase hex). Shared by SigV4 canonical queries,
/// cloud query parameters, and WebDAV path segments.
pub(crate) fn percent_encode(s: &str) -> String {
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

/// How long a bulk transfer may show no byte progress at all before it is
/// declared stalled. Scales with the payload size at a pessimistic 32 KiB/s
/// sustained rate: "no response bytes" during a PUT can simply mean the
/// server (or a buffering proxy) is still receiving the body on a slow link.
/// Capped so a truly dead connection cannot hang a sync pass forever.
pub(crate) fn stall_window(len: u64) -> Duration {
    Duration::from_secs(60 + len / (32 * 1024)).min(Duration::from_secs(600))
}

/// Encoded blobs larger than this upload via multipart upload instead of
/// one PUT (issue #1433): a single giant request over a slow or
/// proxy-buffered uplink cannot resume and used to trip the 60s read window.
/// Shared by the S3 and Agentero cloud clients.
pub(crate) const MULTIPART_THRESHOLD: u64 = 16 * 1024 * 1024;

/// Uniform part size. At least 5 MiB (the R2 / B2 minimum), and every part
/// except the last has exactly this size — R2 and B2 reject multipart
/// uploads whose non-final parts differ in size.
pub(crate) const PART_SIZE: u64 = 8 * 1024 * 1024;

/// Transport-level retries for one part upload. Re-sending a part is
/// idempotent (same uploadId + partNumber overwrites), so unlike a whole
/// conditional PUT, timeouts and disconnects can be retried in place — a
/// failure costs at most one part, not the whole object.
pub(crate) const MAX_PART_TRANSPORT_RETRIES: usize = 2;

/// Why a multipart attempt ended before producing a [`PutOutcome`].
pub(crate) enum MultipartFailure {
    /// The store refused to initiate multipart (unimplemented API, an old
    /// server, or credentials scoped to plain PUT); fall back to one PUT.
    Unsupported,
    Failed(AppError),
}

impl From<AppError> for MultipartFailure {
    fn from(error: AppError) -> Self {
        Self::Failed(error)
    }
}

/// Maximum transport-level retries for buffered requests after the initial
/// attempt (3 attempts total).
pub(crate) const MAX_TRANSPORT_RETRIES: usize = 2;

/// True when a transport error happened before the server could have observed
/// a conditional PUT, or on a safe/idempotent non-PUT request.
pub(crate) fn is_retryable_transport_error(method: &reqwest::Method, err: &reqwest::Error) -> bool {
    err.is_connect() || (*method != reqwest::Method::PUT && err.is_request())
}

/// Linear backoff delay before the `retry_index`-th (1-based) transport retry.
pub(crate) fn transport_retry_backoff(retry_index: usize) -> Duration {
    Duration::from_millis(200 * retry_index as u64)
}

/// Never replay a conditional PUT after a mid-request transport error: a lost
/// success response followed by a 412 is not evidence that another writer won.
/// Connection-establishment failures are the exception — no request bytes ever
/// reached the server, so replaying any method (PUT included) is safe.
pub(crate) async fn send_with_retries(
    method: &reqwest::Method,
    url: &str,
    build: impl Fn() -> reqwest::RequestBuilder,
) -> Result<reqwest::Response, AppError> {
    let mut last_err = None;
    for attempt in 0..=MAX_TRANSPORT_RETRIES {
        if attempt > 0 {
            tokio::time::sleep(transport_retry_backoff(attempt)).await;
        }
        match build().send().await {
            Ok(resp) => return Ok(resp),
            Err(e) if is_retryable_transport_error(method, &e) => {
                log::warn!(
                    target: "agentero::sync",
                    "{method} {url} attempt {}: {e}",
                    attempt + 1
                );
                last_err = Some(e);
            }
            Err(e) => {
                return Err(AppError::message(format!(
                    "{method} {url}: {}",
                    error_chain(&e)
                )))
            }
        }
    }
    let e = last_err.expect("loop sets last_err before exiting");
    Err(AppError::message(format!(
        "{method} {url}: {}",
        error_chain(&e)
    )))
}

/// Build a request body backed by an in-memory buffer, delivered in 64 KiB
/// chunks and counting bytes as hyper pulls them. Multipart parts must be
/// hashed before signing, so they are buffered; `Bytes` slicing keeps the
/// chunked delivery zero-copy.
pub(crate) fn counted_bytes_body(bytes: bytes::Bytes, counter: Arc<AtomicU64>) -> reqwest::Body {
    let mut chunks = Vec::new();
    let mut rest = bytes;
    while !rest.is_empty() {
        let take = rest.len().min(64 * 1024);
        chunks.push(Ok::<_, std::io::Error>(rest.split_to(take)));
    }
    let stream = futures_util::stream::iter(chunks).inspect_ok(move |chunk| {
        counter.fetch_add(chunk.len() as u64, Ordering::Relaxed);
    });
    reqwest::Body::wrap_stream(stream)
}

/// Build a request body backed by a file. The returned stream counts bytes
/// as hyper pulls them, which tracks network progress closely enough for the
/// UI without buffering the object in memory.
pub(crate) async fn file_body(
    path: &Path,
    counter: Arc<AtomicU64>,
) -> Result<reqwest::Body, AppError> {
    let file = tokio::fs::File::open(path).await?;
    let stream = ReaderStream::with_capacity(file, 64 * 1024).map_ok(move |chunk| {
        counter.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        chunk
    });
    Ok(reqwest::Body::wrap_stream(stream))
}

/// Send a one-shot request (a streamed PUT body cannot be replayed) while
/// sampling the byte counter on a timer. PUT is deliberately not retried: a
/// lost success response followed by a retry is not evidence that another
/// writer won. A byte-progress watchdog aborts a transfer that has stalled
/// for longer than `stall` (callers pick [`stall_window`] for the payload).
pub(crate) async fn send_once_with_progress(
    method: reqwest::Method,
    url: &str,
    request: reqwest::RequestBuilder,
    counter: Arc<AtomicU64>,
    total: u64,
    stall: Duration,
    on_bytes: ByteProgress<'_>,
) -> Result<reqwest::Response, AppError> {
    let send = request.send();
    tokio::pin!(send);
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_progress = tokio::time::Instant::now();
    let mut last_counter = 0_u64;
    loop {
        tokio::select! {
            result = &mut send => {
                let resp = result.map_err(|e| {
                    AppError::message(format!("{method} {url}: {}", error_chain(&e)))
                })?;
                on_bytes(counter.load(Ordering::Relaxed).min(total), Some(total));
                return Ok(resp);
            }
            _ = tick.tick() => {
                let done = counter.load(Ordering::Relaxed);
                if done > last_counter {
                    last_counter = done;
                    last_progress = tokio::time::Instant::now();
                } else if last_progress.elapsed() > stall {
                    return Err(AppError::message(format!(
                        "{method} {url}: transfer stalled ({} of {total} bytes, no progress for {}s)",
                        done.min(total),
                        last_progress.elapsed().as_secs()
                    )));
                }
                on_bytes(done.min(total), Some(total));
            }
        }
    }
}

/// Stream a response body to `dest`, reporting network bytes as chunks land.
/// The final sample always carries a concrete total so a missing
/// `Content-Length` cannot leave the bar short of 100%. A byte-progress
/// watchdog aborts a download that has stalled beyond [`stall_window`].
pub(crate) async fn response_to_file_with_progress(
    mut resp: reqwest::Response,
    op: &str,
    dest: &Path,
    on_bytes: ByteProgress<'_>,
) -> Result<(), AppError> {
    let total = resp.content_length();
    let window = stall_window(total.unwrap_or(u64::MAX));
    let mut last_progress = tokio::time::Instant::now();
    let mut file = tokio::fs::File::create(dest).await?;
    let mut done = 0_u64;
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            chunk = resp.chunk() => match chunk {
                Ok(Some(chunk)) => {
                    done = done.saturating_add(chunk.len() as u64);
                    last_progress = tokio::time::Instant::now();
                    file.write_all(&chunk).await?;
                    on_bytes(done, total);
                }
                Ok(None) => break,
                Err(e) => {
                    return Err(AppError::message(format!("{op}: {e}")));
                }
            },
            // A byte-free read window is exactly when the UI needs to see
            // the rate fall instead of a frozen last value.
            _ = tick.tick() => {
                if last_progress.elapsed() > window {
                    return Err(AppError::message(format!(
                        "{op}: transfer stalled ({done} bytes, no progress for {}s)",
                        last_progress.elapsed().as_secs()
                    )));
                }
                on_bytes(done, total)
            },
        }
    }
    file.flush().await?;
    on_bytes(done, total.or(Some(done)));
    Ok(())
}

// A 412 only proves the condition failed when we actually sent one.
// On a plain PUT it must never count as an already-present blob.
pub(super) async fn check_put(
    resp: reqwest::Response,
    key: &str,
    conditional: bool,
) -> Result<PutOutcome, AppError> {
    if conditional && resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
        return Ok(PutOutcome::PreconditionFailed);
    }
    check(resp, "PUT", key).await?;
    Ok(PutOutcome::Ok)
}

/// Turn a non-success response into an error with a short body excerpt.
pub(crate) async fn check(
    resp: reqwest::Response,
    op: &str,
    key: &str,
) -> Result<reqwest::Response, AppError> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let detail: String = body.chars().take(300).collect();
    Err(AppError::message(format!("{op} {key}: {status} {detail}")))
}

/// The entity tag (quoted or bare) as the server spelled it, or "".
pub(crate) fn etag_of(resp: &reqwest::Response) -> String {
    resp.headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

/// reqwest's `Display` stops at the first source; walk the chain so transport
/// failures surface their real cause (connection reset, timeout, …).
pub(crate) fn error_chain(err: &reqwest::Error) -> String {
    let mut out = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(s) = source {
        out.push_str(&format!(": {s}"));
        source = s.source();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// Serve one HTTP/1.1 request from a loopback socket and return the raw
    /// request bytes (headers + body) so the test can assert what was sent.
    fn serve_once(response: Vec<u8>) -> (String, std::thread::JoinHandle<Vec<u8>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 64 * 1024];
            let header_end = loop {
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0, "client closed before request headers");
                request.extend_from_slice(&buf[..n]);
                if let Some(position) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
            let content_length = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok());
            if let Some(length) = content_length {
                while request.len() < header_end + length {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0, "client closed before the declared body");
                    request.extend_from_slice(&buf[..n]);
                }
            }
            stream.write_all(&response).unwrap();
            stream.flush().unwrap();
            request
        });
        (format!("http://{addr}/"), handle)
    }

    fn temp_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("agentero-http-{tag}-{}.bin", uuid::Uuid::new_v4()))
    }

    #[tokio::test]
    async fn streamed_upload_sends_content_length_and_reports_progress() {
        let response =
            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (url, server) = serve_once(response);
        let path = temp_path("upload");
        let data = vec![0xAB_u8; 256 * 1024];
        std::fs::write(&path, &data).unwrap();

        let counter = Arc::new(AtomicU64::new(0));
        let body = file_body(&path, counter.clone()).await.unwrap();
        let request = reqwest::Client::new()
            .put(&url)
            .header(reqwest::header::CONTENT_LENGTH, data.len() as u64)
            .body(body);
        let samples = std::sync::Mutex::new(Vec::<(u64, Option<u64>)>::new());
        let resp = send_once_with_progress(
            reqwest::Method::PUT,
            &url,
            request,
            counter.clone(),
            data.len() as u64,
            stall_window(data.len() as u64),
            &|done, total| samples.lock().unwrap().push((done, total)),
        )
        .await
        .unwrap();
        assert!(resp.status().is_success());

        let request = server.join().unwrap();
        let headers = String::from_utf8_lossy(&request).to_ascii_lowercase();
        assert!(
            headers.contains(&format!("content-length: {}", data.len())),
            "streamed PUT must declare its length: {headers}"
        );
        assert_eq!(counter.load(Ordering::Relaxed), data.len() as u64);
        let samples = samples.lock().unwrap();
        assert_eq!(
            samples.last().copied(),
            Some((data.len() as u64, Some(data.len() as u64)))
        );
        drop(samples);
        let _ = std::fs::remove_file(&path);
    }

    #[tokio::test]
    async fn streamed_download_writes_file_and_reports_progress() {
        let data = vec![0xCD_u8; 300 * 1024];
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            data.len()
        )
        .into_bytes();
        response.extend_from_slice(&data);
        let (url, server) = serve_once(response);
        let resp = reqwest::Client::new().get(&url).send().await.unwrap();
        let dest = temp_path("download");
        let samples = std::sync::Mutex::new(Vec::<(u64, Option<u64>)>::new());
        response_to_file_with_progress(resp, "GET test", &dest, &|done, total| {
            samples.lock().unwrap().push((done, total))
        })
        .await
        .unwrap();
        server.join().unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), data);
        let samples = samples.lock().unwrap();
        assert_eq!(
            samples.last().copied(),
            Some((data.len() as u64, Some(data.len() as u64)))
        );
        drop(samples);
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn stall_window_scales_with_size_and_caps() {
        // Small requests keep the historical 60s byte-free window.
        assert_eq!(stall_window(0), Duration::from_secs(60));
        assert_eq!(stall_window(1024), Duration::from_secs(60));
        // An 8 MiB multipart part tolerates ~4.5 min of proxy-buffered uplink.
        assert_eq!(stall_window(8 * 1024 * 1024), Duration::from_secs(60 + 256));
        // Huge single-PUT fallbacks are capped so a dead connection cannot
        // hang a pass forever.
        assert_eq!(stall_window(u64::MAX), Duration::from_secs(600));
    }

    #[tokio::test]
    async fn upload_watchdog_aborts_a_stalled_transfer() {
        // Server reads the request but never answers — the classic
        // proxy-buffered large-PUT stall from issue #1433.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            std::thread::sleep(Duration::from_secs(2));
        });
        let url = format!("http://{addr}/blob");
        let data = b"stalled-payload".to_vec();
        let counter = Arc::new(AtomicU64::new(0));
        let request = reqwest::Client::new()
            .put(&url)
            .header(reqwest::header::CONTENT_LENGTH, data.len() as u64)
            .body(data.clone());
        let started = std::time::Instant::now();
        let err = send_once_with_progress(
            reqwest::Method::PUT,
            &url,
            request,
            counter,
            data.len() as u64,
            Duration::from_millis(100),
            &|_, _| {},
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("stalled"), "expected stall error, got {err}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "watchdog must fire before the server would answer"
        );
        server.join().unwrap();
    }

    #[tokio::test]
    async fn put_is_retried_when_the_connection_never_established() {
        // Grab a port, then drop the listener: connects are refused, which
        // means no request bytes ever reached a server — safe even for PUT.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let url = format!("http://{addr}/blob");
        let started = std::time::Instant::now();
        let err = send_with_retries(&reqwest::Method::PUT, &url, || {
            reqwest::Client::new().put(&url).body(b"data".to_vec())
        })
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("PUT"));
        // Three attempts sleep 200ms + 400ms between them; a no-retry path
        // would fail instantly.
        assert!(
            started.elapsed() >= Duration::from_millis(550),
            "expected connect-failure retries for PUT, elapsed {:?}",
            started.elapsed()
        );
    }
}
