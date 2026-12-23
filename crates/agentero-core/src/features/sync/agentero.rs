//! Official Agentero cloud. The client sends relative object keys and a login
//! bearer; the server owns the bucket prefix, the quota, and tenant isolation.

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::local;
use crate::features::sync::store::{
    bulk_client, check, counted_bytes_body, etag_of, file_body, response_to_file_with_progress,
    send_once_with_progress, send_with_retries, stall_window, ByteProgress, MultipartFailure,
    PutCondition, PutOutcome, RemoteStore, MAX_PART_TRANSPORT_RETRIES, MULTIPART_THRESHOLD,
    PART_SIZE,
};
use crate::http;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::sync::Mutex;

/// One vault already registered under the signed-in subject. The client pairs
/// a local vault with one by adopting its `vault_id` (see
/// `local::set_vault_id`); `id` only addresses the row for web browsing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CloudVaultRef {
    /// Server row id (the `:vaultId` path segment of the browsing API).
    pub id: String,
    /// Pairing key: the client-side `.agentero/vault.json` UUID.
    pub vault_id: String,
    pub name: String,
    pub updated_at: String,
}

pub struct AgenteroClient {
    http: reqwest::Client,
    /// Streamed blob transfers run on this client; the byte-progress
    /// watchdog in `store.rs` is the real stall detector (see `bulk_client`).
    bulk: reqwest::Client,
    api: String,
    token: String,
    subject: String,
    org_id: String,
    vault: PathBuf,
    server_id: Mutex<Option<String>>,
    /// Set when the server has no multipart API (old deployment); later
    /// large blobs then skip straight to the single-PUT fallback.
    multipart_unsupported: AtomicBool,
}

#[derive(Deserialize)]
struct UploadRef {
    #[serde(rename = "uploadId")]
    upload_id: String,
}

#[derive(Deserialize)]
struct PartRef {
    etag: String,
}

#[derive(Deserialize)]
struct ApiOk<T> {
    data: Option<T>,
}

#[derive(Deserialize)]
struct VaultRef {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudVaultItem {
    id: String,
    vault_id: String,
    name: String,
    updated_at: String,
}

/// Parse the `GET /api/sync/vaults` payload (separate from HTTP for tests).
fn parse_cloud_vaults(bytes: &[u8]) -> Result<Vec<CloudVaultRef>, AppError> {
    let parsed: ApiOk<Vec<CloudVaultItem>> = serde_json::from_slice(bytes)
        .map_err(|e| AppError::message(format!("list cloud vaults: {e}")))?;
    Ok(parsed
        .data
        .unwrap_or_default()
        .into_iter()
        .map(|item| CloudVaultRef {
            id: item.id,
            vault_id: item.vault_id,
            name: item.name,
            updated_at: item.updated_at,
        })
        .collect())
}

/// Percent-encode a query value (org ids are UUID-ish, but stay safe).
fn encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Cloud vaults already registered under the configured subject. The same
/// auth contract as [`AgenteroClient::new`]: a login bearer, the api origin,
/// and the subject the vaults were registered under.
pub async fn list_vaults(cfg: &SyncBackendConfig) -> Result<Vec<CloudVaultRef>, AppError> {
    if cfg.agentero_token.trim().is_empty() {
        return Err(AppError::message("sign in to use Agentero cloud sync"));
    }
    let api = cfg.agentero_api.trim().trim_end_matches('/');
    if api.is_empty() {
        return Err(AppError::message("cloud sync api is not configured"));
    }
    let subject = if cfg.agentero_subject == "organization" {
        if cfg.agentero_org_id.trim().is_empty() {
            return Err(AppError::message("choose a team to sync to"));
        }
        "organization"
    } else {
        "user"
    };
    let mut url = format!("{api}/api/sync/vaults?subject={subject}");
    if subject == "organization" {
        url.push_str("&id=");
        url.push_str(&encode_query(cfg.agentero_org_id.trim()));
    }
    let client = http::client_builder()
        // A stalled sync endpoint must fail the pass instead of hanging a
        // download lane forever; read-timeout covers slow-but-alive
        // transfers (it only trips on a byte-free window).
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| AppError::message(e.to_string()))?;
    let token = cfg.agentero_token.clone();
    let resp = send_with_retries(&reqwest::Method::GET, &url, || {
        client.get(&url).bearer_auth(&token)
    })
    .await?;
    if resp.status().as_u16() == 401 {
        return Err(AppError::message("sign in to use Agentero cloud sync"));
    }
    let resp = check(resp, "list", "cloud vaults").await?;
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| AppError::message(format!("list cloud vaults: {e}")))?;
    parse_cloud_vaults(&bytes)
}

impl AgenteroClient {
    pub fn new(cfg: &SyncBackendConfig, vault: &Path) -> Result<Self, AppError> {
        if cfg.agentero_token.trim().is_empty() {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        if cfg.agentero_api.trim().is_empty() {
            return Err(AppError::message("cloud sync api is not configured"));
        }
        Ok(Self {
            http: http::client_builder()
                // Fail fast on a dead endpoint instead of hanging a sync
                // pass; read-timeout only trips on a byte-free window, so
                // slow-but-alive metadata requests are unaffected.
                .connect_timeout(std::time::Duration::from_secs(15))
                .read_timeout(std::time::Duration::from_secs(60))
                .build()
                .map_err(|e| AppError::message(e.to_string()))?,
            bulk: bulk_client(http::client_builder())?,
            api: cfg.agentero_api.trim().trim_end_matches('/').to_string(),
            token: cfg.agentero_token.clone(),
            subject: cfg.agentero_subject.clone(),
            org_id: cfg.agentero_org_id.clone(),
            vault: vault.to_path_buf(),
            server_id: Mutex::new(None),
            multipart_unsupported: AtomicBool::new(false),
        })
    }

    fn auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        builder.bearer_auth(&self.token)
    }

    async fn server_id(&self) -> Result<String, AppError> {
        let mut guard = self.server_id.lock().await;
        if let Some(id) = guard.as_ref() {
            return Ok(id.clone());
        }
        let id = self.register().await?;
        *guard = Some(id.clone());
        Ok(id)
    }

    async fn register(&self) -> Result<String, AppError> {
        let vault_id = local::ensure_vault_id(&self.vault)?;
        let name = self
            .vault
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("Vault");
        let mut body = serde_json::json!({
            "vaultId": vault_id,
            "name": name,
            "subject": self.subject,
        });
        if self.subject == "organization" {
            body["subjectId"] = serde_json::Value::String(self.org_id.clone());
        }
        let url = format!("{}/api/sync/vaults", self.api);
        let resp = send_with_retries(&reqwest::Method::POST, &url, || {
            self.auth(self.http.post(&url).json(&body))
        })
        .await?;
        if resp.status().as_u16() == 401 {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        let resp = check(resp, "register", "vault").await?;
        let parsed: ApiOk<VaultRef> = resp
            .json()
            .await
            .map_err(|e| AppError::message(format!("register vault: {e}")))?;
        parsed
            .data
            .map(|vault| vault.id)
            .ok_or_else(|| AppError::message("register vault: empty response"))
    }

    fn object_url(&self, id: &str, key: &str) -> String {
        format!("{}/api/sync/vaults/{id}/objects/{key}", self.api)
    }

    fn uploads_url(&self, id: &str) -> String {
        format!("{}/api/sync/vaults/{id}/uploads", self.api)
    }

    /// Multipart upload for a large blob, mirroring the S3 client's flow.
    /// The Worker forwards parts to R2's native multipart API, so each
    /// request stays small enough for the edge body limit and the isolate's
    /// memory cap, and a failed part is re-sent in place.
    async fn put_file_multipart(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        condition: &PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> Result<PutOutcome, MultipartFailure> {
        let id = self.server_id().await?;
        let url = self.uploads_url(&id);
        let body = serde_json::json!({ "key": key, "size": len });
        let condition_header = matches!(condition, PutCondition::IfNoneMatch)
            .then(|| ("If-None-Match", "*".to_string()));
        let resp = send_with_retries(&reqwest::Method::POST, &url, || {
            let mut req = self.http.post(&url).json(&body);
            if let Some((name, value)) = &condition_header {
                req = req.header(*name, value);
            }
            self.auth(req)
        })
        .await?;
        match resp.status().as_u16() {
            401 => {
                return Err(AppError::message("sign in to use Agentero cloud sync").into());
            }
            // A server without the multipart API answers 404 on the route.
            404 => return Err(MultipartFailure::Unsupported),
            412 | 409 => return Ok(PutOutcome::PreconditionFailed),
            _ => {}
        }
        let resp = check(resp, "create multipart", key).await?;
        let parsed: ApiOk<UploadRef> = resp
            .json()
            .await
            .map_err(|e| AppError::message(format!("create multipart {key}: {e}")))?;
        let upload_id = parsed
            .data
            .ok_or_else(|| AppError::message("create multipart: empty response"))?
            .upload_id;

        let result = self
            .upload_multipart_parts(&id, &upload_id, key, file, len, condition, on_bytes)
            .await;
        if !matches!(result, Ok(PutOutcome::Ok)) {
            // Best effort: releases the server-side quota reservation and
            // the orphaned R2 parts.
            let abort_url = format!("{}/{upload_id}", self.uploads_url(&id));
            let _ = send_with_retries(&reqwest::Method::DELETE, &abort_url, || {
                self.auth(self.http.delete(&abort_url))
            })
            .await;
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_multipart_parts(
        &self,
        id: &str,
        upload_id: &str,
        key: &str,
        file: &Path,
        len: u64,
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
                .upload_multipart_part(
                    id,
                    upload_id,
                    key,
                    number,
                    bytes::Bytes::from(buf),
                    base,
                    len,
                    on_bytes,
                )
                .await?;
            parts.push(serde_json::json!({ "partNumber": number, "etag": etag }));
            base += part_len;
            on_bytes(base, Some(len));
        }

        let url = format!("{}/{upload_id}/complete", self.uploads_url(id));
        let body = serde_json::json!({ "parts": parts });
        let condition_header = matches!(condition, PutCondition::IfNoneMatch)
            .then(|| ("If-None-Match", "*".to_string()));
        let resp = send_with_retries(&reqwest::Method::POST, &url, || {
            let mut req = self.http.post(&url).json(&body);
            if let Some((name, value)) = &condition_header {
                req = req.header(*name, value);
            }
            self.auth(req)
        })
        .await?;
        match resp.status().as_u16() {
            412 | 409 => return Ok(PutOutcome::PreconditionFailed),
            401 => {
                return Err(AppError::message("sign in to use Agentero cloud sync").into());
            }
            _ => {}
        }
        check(resp, "complete multipart", key).await?;
        Ok(PutOutcome::Ok)
    }

    /// PUT one part, retrying transport failures in place (idempotent) and
    /// backing off politely on `429`/`503` from the API's rate limiter.
    #[allow(clippy::too_many_arguments)]
    async fn upload_multipart_part(
        &self,
        id: &str,
        upload_id: &str,
        key: &str,
        number: u64,
        bytes: bytes::Bytes,
        base: u64,
        total: u64,
        on_bytes: ByteProgress<'_>,
    ) -> Result<String, AppError> {
        let url = format!("{}/{upload_id}/parts/{number}", self.uploads_url(id));
        let part_len = bytes.len() as u64;
        let mut transport_retries = 0_usize;
        let mut rate_retries = 0_usize;
        loop {
            // A retry rewinds to this part's start; the engine refunds the
            // file-level progress above `base`.
            on_bytes(base, Some(total));
            let counter = Arc::new(AtomicU64::new(0));
            let body = counted_bytes_body(bytes.clone(), counter.clone());
            let req = self.auth(
                self.bulk
                    .put(&url)
                    .header(reqwest::header::CONTENT_LENGTH, part_len)
                    .body(body),
            );
            let part_progress =
                |done: u64, _total: Option<u64>| on_bytes((base + done).min(total), Some(total));
            let resp = match send_once_with_progress(
                reqwest::Method::PUT,
                &url,
                req,
                counter,
                part_len,
                stall_window(part_len),
                &part_progress,
            )
            .await
            {
                Ok(resp) => resp,
                Err(e) => {
                    if transport_retries >= MAX_PART_TRANSPORT_RETRIES {
                        return Err(e);
                    }
                    transport_retries += 1;
                    log::warn!(
                        target: "agentero::sync",
                        "cloud part {key} #{number} attempt {transport_retries}: {e}; retrying part"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(
                        500 * transport_retries as u64,
                    ))
                    .await;
                    continue;
                }
            };
            let status = resp.status().as_u16();
            if status == 429 || status == 503 {
                if rate_retries >= 2 {
                    return Err(AppError::message(format!(
                        "PUT {url}: {status} after {} retries",
                        rate_retries
                    )));
                }
                let retry_after = resp
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse::<u64>().ok())
                    .unwrap_or(2 << rate_retries);
                rate_retries += 1;
                tokio::time::sleep(std::time::Duration::from_secs(retry_after.min(60))).await;
                continue;
            }
            if status == 401 {
                return Err(AppError::message("sign in to use Agentero cloud sync"));
            }
            let resp = check(resp, "upload part", key).await?;
            let parsed: ApiOk<PartRef> = resp
                .json()
                .await
                .map_err(|e| AppError::message(format!("upload part {key}: {e}")))?;
            return Ok(parsed
                .data
                .ok_or_else(|| AppError::message("upload part: empty response"))?
                .etag);
        }
    }
}

impl RemoteStore for AgenteroClient {
    async fn ensure_root(&self) -> Result<(), AppError> {
        self.server_id().await?;
        Ok(())
    }

    async fn get(&self, key: &str) -> Result<Option<(Vec<u8>, String)>, AppError> {
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let resp = send_with_retries(&reqwest::Method::GET, &url, || {
            self.auth(self.http.get(&url))
        })
        .await?;
        let status = resp.status().as_u16();
        if status == 404 {
            return Ok(None);
        }
        if status == 401 {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        let resp = check(resp, "get", key).await?;
        let etag = etag_of(&resp);
        let body = resp
            .bytes()
            .await
            .map_err(|e| AppError::message(format!("get {key}: {e}")))?
            .to_vec();
        Ok(Some((body, etag)))
    }

    async fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> Result<Option<String>, AppError> {
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let resp = send_with_retries(&reqwest::Method::GET, &url, || {
            self.auth(self.bulk.get(&url))
        })
        .await?;
        let status = resp.status().as_u16();
        if status == 404 {
            return Ok(None);
        }
        if status == 401 {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        let resp = check(resp, "get", key).await?;
        let etag = etag_of(&resp);
        response_to_file_with_progress(resp, &format!("get {key}"), dest, on_bytes).await?;
        Ok(Some(etag))
    }

    async fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition,
    ) -> Result<PutOutcome, AppError> {
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let condition_header = condition.header()?;
        let resp = send_with_retries(&reqwest::Method::PUT, &url, || {
            let mut req = self.http.put(&url).body(body.clone());
            if let Some((header, value)) = &condition_header {
                req = req.header(*header, value);
            }
            self.auth(req)
        })
        .await?;
        let status = resp.status().as_u16();
        if status == 412 || status == 409 {
            return Ok(PutOutcome::PreconditionFailed);
        }
        if status == 401 {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        check(resp, "put", key).await?;
        Ok(PutOutcome::Ok)
    }

    async fn put_file_with_progress(
        &self,
        key: &str,
        file: &Path,
        len: u64,
        _sha256: Option<&str>,
        condition: PutCondition,
        on_bytes: ByteProgress<'_>,
    ) -> Result<PutOutcome, AppError> {
        // Large content-addressed blobs go multipart (the Worker forwards
        // parts to R2); `If-Match` replaces stay on the single-PUT CAS path.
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
                        "cloud sync server has no multipart API; falling back to single PUT for {key}"
                    );
                }
                Err(MultipartFailure::Failed(e)) => return Err(e),
            }
        }
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let condition_header = condition.header()?;
        let counter = Arc::new(AtomicU64::new(0));
        let body = file_body(file, counter.clone()).await?;
        let mut req = self
            .bulk
            .put(&url)
            .header(reqwest::header::CONTENT_LENGTH, len)
            .body(body);
        if let Some((header, value)) = &condition_header {
            req = req.header(*header, value);
        }
        let req = self.auth(req);
        let resp = send_once_with_progress(
            reqwest::Method::PUT,
            &url,
            req,
            counter,
            len,
            super::store::stall_window(len),
            on_bytes,
        )
        .await?;
        let status = resp.status().as_u16();
        if status == 412 || status == 409 {
            return Ok(PutOutcome::PreconditionFailed);
        }
        if status == 401 {
            return Err(AppError::message("sign in to use Agentero cloud sync"));
        }
        check(resp, "put", key).await?;
        Ok(PutOutcome::Ok)
    }

    async fn probe_conditional_writes(&self) -> Result<bool, AppError> {
        // The API always honors If-Match / If-None-Match. A probe object would
        // not be on the relative-key allowlist.
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_vault_list_parses_entries() {
        let body = br#"{"data":[
            {"id":"srv-1","vaultId":"11111111-1111-1111-1111-111111111111","name":"kb1","updatedAt":"2026-11-30T08:00:00.000Z"},
            {"id":"srv-2","vaultId":"22222222-2222-2222-2222-222222222222","name":"kb2","updatedAt":"2026-12-01T09:30:00.000Z"}
        ]}"#;
        let vaults = parse_cloud_vaults(body).unwrap();
        assert_eq!(vaults.len(), 2);
        assert_eq!(vaults[0].id, "srv-1");
        assert_eq!(vaults[0].vault_id, "11111111-1111-1111-1111-111111111111");
        assert_eq!(vaults[1].name, "kb2");
        assert_eq!(vaults[1].updated_at, "2026-12-01T09:30:00.000Z");
    }

    #[test]
    fn cloud_vault_list_without_data_yields_empty() {
        assert!(parse_cloud_vaults(b"{}").unwrap().is_empty());
        assert!(parse_cloud_vaults(br#"{"data":null}"#).unwrap().is_empty());
    }

    #[test]
    fn cloud_vault_list_rejects_garbage() {
        assert!(parse_cloud_vaults(b"not json").is_err());
        // Partial entries never reach the pane as a pairing candidate.
        assert!(parse_cloud_vaults(br#"{"data":[{"id":"x"}]}"#).is_err());
    }

    #[test]
    fn query_encoding_passes_uuids_through() {
        assert_eq!(encode_query("0f1e2d3c-4b5a"), "0f1e2d3c-4b5a");
        assert_eq!(encode_query("a b/c"), "a%20b%2Fc");
    }

    // ---- scripted-server tests for the multipart upload flow -------------

    struct Captured {
        method: String,
        target: String,
        headers: std::collections::HashMap<String, String>,
        body: Vec<u8>,
    }

    fn spawn_api_server(
        responses: Vec<Vec<u8>>,
    ) -> (String, std::thread::JoinHandle<Vec<Captured>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut captured = Vec::with_capacity(responses.len());
            for resp in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(10)))
                    .unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 16 * 1024];
                let header_end = loop {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0, "unexpected EOF before request headers");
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
                let mut headers = std::collections::HashMap::new();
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
                captured.push(Captured {
                    method,
                    target,
                    headers,
                    body: raw[header_end..header_end + content_len].to_vec(),
                });
                stream.write_all(&resp).unwrap();
                stream.flush().unwrap();
            }
            captured
        });
        (format!("http://{addr}"), handle)
    }

    fn json_resp(status: &str, body: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    fn empty_resp(status: &str) -> Vec<u8> {
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes()
    }

    fn test_client(endpoint: &str, vault: &Path) -> AgenteroClient {
        AgenteroClient::new(
            &SyncBackendConfig {
                agentero_api: endpoint.to_string(),
                agentero_token: "tok".into(),
                ..SyncBackendConfig::default()
            },
            vault,
        )
        .unwrap()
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
    async fn large_blob_uploads_via_cloud_multipart_api() {
        let (tmp, payload) = large_tmp_file();
        let len = payload.len() as u64;
        let responses = vec![
            json_resp("200 OK", r#"{"data":{"id":"srv-1"}}"#),
            json_resp("200 OK", r#"{"data":{"uploadId":"up-1"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e1"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e2"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e3"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"final-3"}}"#),
        ];
        let (endpoint, server) = spawn_api_server(responses);
        let vault = tempfile::tempdir().unwrap();
        let client = test_client(&endpoint, vault.path());
        let samples = std::sync::Mutex::new(Vec::<(u64, Option<u64>)>::new());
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
        assert_eq!(captured.len(), 6);
        assert_eq!(captured[0].method, "POST");
        assert_eq!(captured[0].target, "/api/sync/vaults");
        assert_eq!(captured[1].method, "POST");
        assert_eq!(captured[1].target, "/api/sync/vaults/srv-1/uploads");
        assert_eq!(captured[1].headers["if-none-match"], "*");
        let create: serde_json::Value = serde_json::from_slice(&captured[1].body).unwrap();
        assert_eq!(create["key"], "blobs/aa/big");
        assert_eq!(create["size"], len);
        let mut off = 0;
        for (i, size) in PART_SIZES.iter().enumerate() {
            let req = &captured[i + 2];
            assert_eq!(req.method, "PUT");
            assert_eq!(
                req.target,
                format!("/api/sync/vaults/srv-1/uploads/up-1/parts/{}", i + 1)
            );
            assert_eq!(req.body, payload[off..off + size]);
            assert_eq!(req.headers["authorization"], "Bearer tok");
            off += size;
        }
        let complete = &captured[5];
        assert_eq!(complete.method, "POST");
        assert_eq!(
            complete.target,
            "/api/sync/vaults/srv-1/uploads/up-1/complete"
        );
        assert_eq!(complete.headers["if-none-match"], "*");
        let body: serde_json::Value = serde_json::from_slice(&complete.body).unwrap();
        assert_eq!(body["parts"][0]["partNumber"], 1);
        assert_eq!(body["parts"][0]["etag"], "e1");
        assert_eq!(body["parts"][2]["etag"], "e3");

        let samples = samples.lock().unwrap();
        assert_eq!(samples.last().copied(), Some((len, Some(len))));
        assert!(samples.windows(2).all(|w| w[1].0 >= w[0].0));
    }

    #[tokio::test]
    async fn failed_part_retries_in_place() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            json_resp("200 OK", r#"{"data":{"id":"srv-1"}}"#),
            json_resp("200 OK", r#"{"data":{"uploadId":"up-1"}}"#),
            // Part 1: connection dropped before any response byte.
            Vec::new(),
            json_resp("200 OK", r#"{"data":{"etag":"e1"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e2"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e3"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"final-3"}}"#),
        ];
        let (endpoint, server) = spawn_api_server(responses);
        let vault = tempfile::tempdir().unwrap();
        let client = test_client(&endpoint, vault.path());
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
        assert_eq!(captured.len(), 7);
        let p1 = &payload[..PART_SIZES[0]];
        assert_eq!(captured[2].body, p1);
        assert_eq!(captured[3].body, p1, "part 1 must be re-sent in place");
        assert_eq!(captured[2].target, captured[3].target);
        assert_eq!(
            captured[4].body,
            payload[PART_SIZES[0]..PART_SIZES[0] + PART_SIZES[1]]
        );
    }

    #[tokio::test]
    async fn old_server_without_multipart_falls_back_to_single_put() {
        let (tmp, payload) = large_tmp_file();
        let len = payload.len() as u64;
        let responses = vec![
            json_resp("200 OK", r#"{"data":{"id":"srv-1"}}"#),
            empty_resp("404 Not Found"),
            empty_resp("200 OK"),
            empty_resp("200 OK"),
        ];
        let (endpoint, server) = spawn_api_server(responses);
        let vault = tempfile::tempdir().unwrap();
        let client = test_client(&endpoint, vault.path());
        for _ in 0..2 {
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
        }
        let captured = server.join().unwrap();
        assert_eq!(
            captured.len(),
            4,
            "second upload must skip the multipart probe entirely"
        );
        for req in &captured[2..] {
            assert_eq!(req.method, "PUT");
            assert_eq!(req.target, "/api/sync/vaults/srv-1/objects/blobs/aa/big");
            assert_eq!(req.body, payload);
            assert_eq!(req.headers["if-none-match"], "*");
        }
    }

    #[tokio::test]
    async fn complete_precondition_failure_aborts_the_upload() {
        let (tmp, payload) = large_tmp_file();
        let responses = vec![
            json_resp("200 OK", r#"{"data":{"id":"srv-1"}}"#),
            json_resp("200 OK", r#"{"data":{"uploadId":"up-1"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e1"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e2"}}"#),
            json_resp("200 OK", r#"{"data":{"etag":"e3"}}"#),
            empty_resp("412 Precondition Failed"),
            empty_resp("204 No Content"),
        ];
        let (endpoint, server) = spawn_api_server(responses);
        let vault = tempfile::tempdir().unwrap();
        let client = test_client(&endpoint, vault.path());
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
        assert_eq!(captured.len(), 7);
        assert_eq!(captured[6].method, "DELETE");
        assert_eq!(captured[6].target, "/api/sync/vaults/srv-1/uploads/up-1");
    }
}
