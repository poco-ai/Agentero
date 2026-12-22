//! Minimal S3-compatible client — exactly what sync needs and nothing more:
//! GET / PUT / DELETE / ListObjectsV2, signed with SigV4.
//! Implements the [`RemoteStore`] contract; retry/error plumbing is shared
//! in `store.rs`.
//!
//! Conditional writes are required by default. Only explicit degraded sync
//! uses the publish lock with an unconditional HEAD PUT.

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::store::{
    check, etag_of, file_body, lock_key, response_to_file_with_progress, send_once_with_progress,
    send_with_retries, ByteProgress, LockInfo, LockOutcome, PutCondition, PutOutcome, RemoteStore,
    PUBLISH_LOCK_PREFIX, PUBLISH_LOCK_TTL_SECS,
};
use crate::http;
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

pub struct S3Client {
    http: reqwest::Client,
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
            // slow-but-alive transfers are unaffected.
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(60));
        if let Some(ua) = user_agent {
            builder = builder.user_agent(ua);
        }
        Ok(Self {
            http: builder
                .build()
                .map_err(|e| AppError::message(e.to_string()))?,
            base_url: format!("{scheme}://{host}"),
            host,
            base_path,
            key_prefix,
            region: cfg.region.clone(),
            access_key: cfg.access_key.clone(),
            secret_key: cfg.secret_key.clone(),
            session_token: cfg.session_token.clone(),
        })
    }

    /// DELETE an object. 404 counts as success (idempotent cleanup).
    async fn delete(&self, key: &str) -> Result<(), AppError> {
        let resp = self.send("DELETE", key, &[], None, Vec::new()).await?;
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
        let resp = self.send("GET", "", &query, None, Vec::new()).await?;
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
        let resp = self.send("GET", "", &query, None, Vec::new()).await?;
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
        let now = Utc::now();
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

    /// Sign and send one buffered request. `key` empty → bucket-level request.
    async fn send(
        &self,
        method: &str,
        key: &str,
        query: &[(String, String)],
        extra_header: Option<(&str, String)>,
        body: Vec<u8>,
    ) -> Result<reqwest::Response, AppError> {
        let payload_hash = hex::encode(Sha256::digest(&body));
        let signed = self.sign(method, key, query, &payload_hash)?;
        let extra = extra_header.map(|(name, value)| (name, value.clone()));
        // Transport-level retries live in `send_with_retries`; every sync
        // operation is idempotent (see its doc comment).
        send_with_retries(&signed.method, &signed.url, || {
            let mut req = self.http.request(signed.method.clone(), signed.url.clone());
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
        .await
    }
}

struct SignedRequest {
    method: reqwest::Method,
    url: String,
    headers: Vec<(&'static str, String)>,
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
        let resp = self.send("GET", key, &[], None, Vec::new()).await?;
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
        let resp = self.send("GET", key, &[], None, Vec::new()).await?;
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
        let resp = self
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
        // S3 signs the encoded payload, so it must be known before the body
        // is streamed. Callers that compressed the blob already have it.
        let payload_hash = match sha256 {
            Some(hash) => hash.to_string(),
            None => sha256_file(file).await?,
        };
        let signed = self.sign("PUT", key, &[], &payload_hash)?;
        let counter = Arc::new(AtomicU64::new(0));
        let body = file_body(file, counter.clone()).await?;
        let mut request = self
            .http
            .request(signed.method.clone(), signed.url.clone())
            .header(reqwest::header::CONTENT_LENGTH, len)
            .body(body);
        for (name, value) in &signed.headers {
            request = request.header(*name, value.clone());
        }
        if let Some((name, value)) = condition.header()? {
            request = request.header(name, value);
        }
        let resp =
            send_once_with_progress(signed.method, &signed.url, request, counter, len, on_bytes)
                .await?;
        if resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
            return Ok(PutOutcome::PreconditionFailed);
        }
        check(resp, "PUT", key).await?;
        Ok(PutOutcome::Ok)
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

    fn test_s3_config(endpoint: &str, user_agent: Option<&str>) -> SyncBackendConfig {
        SyncBackendConfig {
            endpoint: endpoint.into(),
            region: "us-east-1".into(),
            bucket: "vault".into(),
            access_key: "testkey".into(),
            secret_key: "testsecret".into(),
            force_path_style: true,
            user_agent: user_agent.map(str::to_owned),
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
            let cfg = test_s3_config("http://127.0.0.1:9000", Some(bad));
            let err = S3Client::new(&cfg)
                .err()
                .expect("invalid UA must be rejected")
                .to_string();
            assert!(
                err.contains("User-Agent"),
                "expected User-Agent error for {bad:?}, got {err}"
            );
        }
        assert!(S3Client::new(&test_s3_config("http://127.0.0.1:9000", Some("   "))).is_ok());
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
        let cfg = test_s3_config(&endpoint, Some("  rclone/v1.70.0  "));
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
        let mirror_cfg = test_s3_config(&mirror_endpoint, Some("rclone/v1.70.0")).normalized();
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
            let client = S3Client::new(&test_s3_config(&endpoint, unset)).unwrap();
            client.ensure_root().await.unwrap();
            let raw_headers = server.join().unwrap();
            let lower = raw_headers.to_ascii_lowercase();
            assert!(
                !lower.lines().any(|line| line.starts_with("user-agent:")),
                "expected no User-Agent header when unset ({unset:?}), got:\n{raw_headers}"
            );
        }
    }
}
