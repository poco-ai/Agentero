//! Minimal S3-compatible client — GET / PUT / DELETE / ListObjectsV2 +
//! multipart upload, signed with SigV4, implementing [`RemoteStore`].
//!
//! Rate-limiting, pacing semaphore management, retries, and multipart upload
//! orchestration all live in [`super::transport`]; SigV4 signing lives in
//! [`sigv4`]. This module only contains S3-specific protocol mapping and XML
//! parsing.

mod sigv4;

#[cfg(test)]
mod tests;

use self::sigv4::SigV4Signer;
use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::store::{
    bulk_client, check, control_client, etag_of, lock_key, response_to_file_with_progress,
    ByteProgress, LockInfo, LockOutcome, MultipartFailure, PutCondition, PutOutcome, RemoteStore,
    PUBLISH_LOCK_PREFIX, PUBLISH_LOCK_TTL_SECS,
};
use crate::features::sync::transport::{
    try_multipart_upload, BufferedResponse, MultipartInit, MultipartUpload, RateLimitController,
};
use crate::http;
use reqwest::StatusCode;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::AtomicBool;

pub struct S3Client {
    http: reqwest::Client,
    bulk: reqwest::Client,
    signer: SigV4Signer,
    rate_limit: RateLimitController,
    multipart_unsupported: AtomicBool,
}

struct S3LockCandidate {
    device_id: String,
    modified_at: Option<i64>,
}

impl S3Client {
    pub fn new(cfg: &SyncBackendConfig) -> Result<Self, AppError> {
        let signer = SigV4Signer::from_config(cfg)?;
        let user_agent = super::config::validate_s3_user_agent(cfg.user_agent.as_deref())?;
        let mut control_builder = http::client_builder();
        let mut bulk_builder = http::client_builder();
        if let Some(ua) = user_agent {
            control_builder = control_builder.user_agent(ua.clone());
            bulk_builder = bulk_builder.user_agent(ua);
        }
        Ok(Self {
            http: control_client(control_builder)?,
            bulk: bulk_client(bulk_builder)?,
            signer,
            rate_limit: RateLimitController::new("S3", cfg.min_request_interval_ms),
            multipart_unsupported: AtomicBool::new(false),
        })
    }

    #[cfg(test)]
    pub(crate) fn with_backoff_delays(
        mut self,
        backoff_delays: [std::time::Duration;
            crate::features::sync::transport::MAX_RATE_LIMIT_RETRIES],
    ) -> Self {
        self.rate_limit.set_backoff_delays(backoff_delays);
        self
    }

    #[cfg(test)]
    fn with_test_clock(mut self, clock: sigv4::TestClock) -> Self {
        self.signer.set_test_clock(clock);
        self
    }

    async fn send(
        &self,
        method: &str,
        key: &str,
        query: &[(String, String)],
        extra_header: Option<(&str, String)>,
        body: Vec<u8>,
    ) -> Result<BufferedResponse, AppError> {
        self.send_via(&self.http, method, key, query, extra_header, body)
            .await
    }

    async fn send_via(
        &self,
        http: &reqwest::Client,
        method: &str,
        key: &str,
        query: &[(String, String)],
        extra_header: Option<(&str, String)>,
        body: Vec<u8>,
    ) -> Result<BufferedResponse, AppError> {
        let payload_hash = hex::encode(Sha256::digest(&body));
        let display_key = if key.is_empty() { "/" } else { key };
        self.rate_limit
            .send_buffered(method, display_key, || {
                let signed = self.signer.sign(method, key, query, &payload_hash)?;
                let mut req = signed.build_request(http, extra_header.as_ref());
                if !body.is_empty() || signed.method == reqwest::Method::PUT {
                    req = req.body(body.clone());
                }
                Ok((signed.method, signed.url, req))
            })
            .await
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        let resp = self.send("DELETE", key, &[], None, Vec::new()).await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Ok(());
        }
        resp.check("DELETE", key)
    }

    async fn list_locks(&self) -> Result<Vec<S3LockCandidate>, AppError> {
        let prefix = self.signer.full_prefix(PUBLISH_LOCK_PREFIX);
        let query = [
            ("list-type".to_owned(), "2".to_owned()),
            ("prefix".to_owned(), prefix.clone()),
        ];
        let resp = self.send("GET", "", &query, None, Vec::new()).await?;
        resp.check("LIST", &prefix)?;
        parse_lock_listing(resp.text()?, &prefix)
    }
}

impl MultipartUpload for S3Client {
    fn backend_label(&self) -> &'static str {
        "S3 store"
    }

    fn multipart_unsupported(&self) -> &AtomicBool {
        &self.multipart_unsupported
    }

    async fn initiate(
        &self,
        key: &str,
        _len: u64,
        _condition: &PutCondition,
    ) -> Result<MultipartInit, MultipartFailure> {
        let resp = self
            .send(
                "POST",
                key,
                &[("uploads".into(), String::new())],
                None,
                Vec::new(),
            )
            .await?;
        if matches!(
            resp.status,
            StatusCode::BAD_REQUEST
                | StatusCode::FORBIDDEN
                | StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::NOT_IMPLEMENTED
        ) {
            return Err(MultipartFailure::Unsupported);
        }
        resp.check("CreateMultipartUpload", key)?;
        let upload_id = parse_upload_id(resp.text()?).ok_or_else(|| {
            AppError::message(format!("CreateMultipartUpload {key}: missing UploadId"))
        })?;
        Ok(MultipartInit::Started(upload_id))
    }

    async fn upload_part(
        &self,
        upload_id: &str,
        key: &str,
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
        self.rate_limit
            .send_part(
                key,
                number,
                bytes,
                base,
                total,
                on_bytes,
                |body| {
                    let signed = self.signer.sign("PUT", key, &query, &payload_hash)?;
                    let req = signed.build_request(&self.bulk, None).body(body);
                    Ok((signed.url, req))
                },
                |resp| async move {
                    let resp = check(resp, "UploadPart", key).await?;
                    let etag = etag_of(&resp);
                    if etag.is_empty() {
                        return Err(AppError::message(format!(
                            "UploadPart {key} #{number}: missing ETag"
                        )));
                    }
                    Ok(etag)
                },
            )
            .await
    }

    async fn complete(
        &self,
        upload_id: &str,
        key: &str,
        parts: &[(u64, String)],
        condition: &PutCondition,
    ) -> Result<PutOutcome, AppError> {
        let xml = build_complete_multipart_xml(parts);
        let query = [("uploadId".to_string(), upload_id.to_string())];
        let cond = match condition {
            PutCondition::IfNoneMatch => Some(("If-None-Match", "*".to_string())),
            _ => None,
        };
        // Give Complete the bulk client's timeout headroom while parts assemble.
        let mut resp = self
            .send_via(
                &self.bulk,
                "POST",
                key,
                &query,
                cond.clone(),
                xml.clone().into_bytes(),
            )
            .await?;
        // AWS honors If-None-Match on Complete; R2 and some gateways reject it.
        if cond.is_some()
            && matches!(
                resp.status,
                StatusCode::BAD_REQUEST | StatusCode::NOT_IMPLEMENTED
            )
        {
            resp = self
                .send_via(&self.bulk, "POST", key, &query, None, xml.into_bytes())
                .await?;
        }
        if resp.status == StatusCode::PRECONDITION_FAILED {
            return Ok(PutOutcome::PreconditionFailed);
        }
        resp.check("CompleteMultipartUpload", key)?;
        ensure_complete_body_ok(resp.text()?, key)?;
        Ok(PutOutcome::Ok)
    }

    async fn abort(&self, upload_id: &str, key: &str) {
        let _ = self
            .send(
                "DELETE",
                key,
                &[("uploadId".into(), upload_id.to_string())],
                None,
                Vec::new(),
            )
            .await;
    }
}

impl RemoteStore for S3Client {
    async fn ensure_root(&self) -> Result<(), AppError> {
        let prefix = self.signer.full_prefix("");
        let query = [
            ("list-type".into(), "2".into()),
            ("max-keys".into(), "1".into()),
            ("prefix".into(), prefix.clone()),
        ];
        self.send("GET", "", &query, None, Vec::new())
            .await?
            .check("LIST", &prefix)
    }

    async fn get(&self, key: &str) -> Result<Option<(Vec<u8>, String)>, AppError> {
        let resp = self.send("GET", key, &[], None, Vec::new()).await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        resp.check("GET", key)?;
        Ok(Some((resp.body.to_vec(), resp.etag)))
    }

    async fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> Result<Option<String>, AppError> {
        let empty_hash = hex::encode(Sha256::digest([]));
        self.rate_limit
            .send_with_handler(
                "GET",
                key,
                || {
                    let signed = self.signer.sign("GET", key, &[], &empty_hash)?;
                    let req = signed.build_request(&self.bulk, None);
                    Ok((signed.method, signed.url, req))
                },
                |resp| async move {
                    if resp.status() == StatusCode::NOT_FOUND {
                        return Ok(None);
                    }
                    let resp = check(resp, "GET", key).await?;
                    let etag = etag_of(&resp);
                    response_to_file_with_progress(resp, &format!("GET {key}"), dest, on_bytes)
                        .await?;
                    Ok(Some(etag))
                },
            )
            .await
    }

    async fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition,
    ) -> Result<PutOutcome, AppError> {
        let resp = self
            .send("PUT", key, &[], condition.header()?, body)
            .await?;
        if resp.status == StatusCode::PRECONDITION_FAILED {
            return Ok(PutOutcome::PreconditionFailed);
        }
        resp.check("PUT", key)?;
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
        if let Some(outcome) =
            try_multipart_upload(self, key, file, len, &condition, on_bytes).await?
        {
            return Ok(outcome);
        }
        let payload_hash = match sha256 {
            Some(hash) => hash.to_string(),
            None => sha256_file(file).await?,
        };
        let extra_header = condition.header()?;
        self.rate_limit
            .send_streamed_file_put(
                key,
                file,
                len,
                on_bytes,
                |body| {
                    let signed = self.signer.sign("PUT", key, &[], &payload_hash)?;
                    let req = signed
                        .build_request(&self.bulk, extra_header.as_ref())
                        .body(body);
                    Ok((signed.url, req))
                },
                |resp| async move {
                    if resp.status() == StatusCode::PRECONDITION_FAILED {
                        return Ok(PutOutcome::PreconditionFailed);
                    }
                    check(resp, "PUT", key).await?;
                    Ok(PutOutcome::Ok)
                },
            )
            .await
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
            let Some(ours) = candidates.iter().find(|lock| lock.device_id == device_id) else {
                return Ok(LockOutcome::Busy);
            };
            let has_competitor = candidates.iter().any(|lock| {
                lock.device_id != device_id
                    && match (ours.modified_at, lock.modified_at) {
                        (Some(ours), Some(other)) => {
                            ours.saturating_sub(other) <= PUBLISH_LOCK_TTL_SECS
                        }
                        _ => true,
                    }
            });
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

// ---- S3 XML codecs & file hashing ----------------------------------------

fn parse_lock_listing(xml: &str, prefix: &str) -> Result<Vec<S3LockCandidate>, AppError> {
    let doc = roxmltree::Document::parse(xml)
        .map_err(|e| AppError::message(format!("LIST {prefix}: invalid XML: {e}")))?;
    let root = doc.root_element();
    let truncated = root
        .children()
        .find(|n| n.has_tag_name("IsTruncated"))
        .and_then(|n| n.text())
        .map(str::trim);
    // An incomplete listing might hide the active publisher.
    if !root.has_tag_name("ListBucketResult") || truncated != Some("false") {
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
            .strip_prefix(prefix)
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

fn parse_upload_id(xml: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(xml).ok()?;
    doc.descendants()
        .find(|n| n.has_tag_name("UploadId"))
        .and_then(|n| n.text())
        .map(str::to_owned)
}

fn build_complete_multipart_xml(parts: &[(u64, String)]) -> String {
    let mut xml = String::from("<CompleteMultipartUpload>");
    for (number, etag) in parts {
        let escaped = etag
            .replace('&', "&amp;")
            .replace('"', "&quot;")
            .replace('<', "&lt;");
        xml.push_str(&format!(
            "<Part><PartNumber>{number}</PartNumber><ETag>{escaped}</ETag></Part>"
        ));
    }
    xml.push_str("</CompleteMultipartUpload>");
    xml
}

/// Complete can fail inside a `200 OK` XML `<Error>` body to keep the
/// connection alive; treat that payload as an error too.
fn ensure_complete_body_ok(body: &str, key: &str) -> Result<(), AppError> {
    if let Ok(doc) = roxmltree::Document::parse(body) {
        if doc.root_element().has_tag_name("Error") {
            let detail: String = body.chars().take(300).collect();
            return Err(AppError::message(format!(
                "CompleteMultipartUpload {key}: {detail}"
            )));
        }
    }
    Ok(())
}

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
