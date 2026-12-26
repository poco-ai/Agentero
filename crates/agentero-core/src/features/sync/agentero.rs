//! Official Agentero cloud. The client sends relative object keys and a login
//! bearer; the server owns the bucket prefix, the quota, and tenant isolation.
//!
//! Rate-limiting (`429`/`503` backoff, shared cooldown, circuit breaker),
//! retries, streamed transfers, and multipart orchestration are all shared via
//! [`super::transport`] and [`super::store`].

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::local;
use crate::features::sync::store::{
    bulk_client, check, control_client, etag_of, percent_encode, response_to_file_with_progress,
    send_with_retries, ByteProgress, MultipartFailure, PutCondition, PutOutcome, RemoteStore,
};
use crate::features::sync::transport::{
    try_multipart_upload, BufferedResponse, MultipartInit, MultipartUpload, RateLimitController,
};
use crate::http;
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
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
    bulk: reqwest::Client,
    api: String,
    token: String,
    subject: String,
    org_id: String,
    vault: PathBuf,
    server_id: Mutex<Option<String>>,
    rate_limit: RateLimitController,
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

fn unauthorized_error() -> AppError {
    AppError::message("sign in to use Agentero cloud sync")
}

fn ensure_authorized(status: StatusCode) -> Result<(), AppError> {
    if status == StatusCode::UNAUTHORIZED {
        return Err(unauthorized_error());
    }
    Ok(())
}

fn is_precondition_failed(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::PRECONDITION_FAILED | StatusCode::CONFLICT
    )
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

/// Cloud vaults already registered under the configured subject.
pub async fn list_vaults(cfg: &SyncBackendConfig) -> Result<Vec<CloudVaultRef>, AppError> {
    if cfg.agentero_token.trim().is_empty() {
        return Err(unauthorized_error());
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
        url.push_str(&percent_encode(cfg.agentero_org_id.trim()));
    }
    let client = control_client(http::client_builder())?;
    let resp = send_with_retries(&Method::GET, &url, || {
        client.get(&url).bearer_auth(&cfg.agentero_token)
    })
    .await?;
    ensure_authorized(resp.status())?;
    let bytes = check(resp, "list", "cloud vaults")
        .await?
        .bytes()
        .await
        .map_err(|e| AppError::message(format!("list cloud vaults: {e}")))?;
    parse_cloud_vaults(&bytes)
}

impl AgenteroClient {
    pub fn new(cfg: &SyncBackendConfig, vault: &Path) -> Result<Self, AppError> {
        if cfg.agentero_token.trim().is_empty() {
            return Err(unauthorized_error());
        }
        if cfg.agentero_api.trim().is_empty() {
            return Err(AppError::message("cloud sync api is not configured"));
        }
        Ok(Self {
            http: control_client(http::client_builder())?,
            bulk: bulk_client(http::client_builder())?,
            api: cfg.agentero_api.trim().trim_end_matches('/').to_string(),
            token: cfg.agentero_token.clone(),
            subject: cfg.agentero_subject.clone(),
            org_id: cfg.agentero_org_id.clone(),
            vault: vault.to_path_buf(),
            server_id: Mutex::new(None),
            rate_limit: RateLimitController::new("Agentero cloud", None),
            multipart_unsupported: AtomicBool::new(false),
        })
    }

    fn auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        builder.bearer_auth(&self.token)
    }

    /// Send one authenticated buffered request through [`RateLimitController`],
    /// mapping `401` to the sign-in error in one place.
    async fn send_via(
        &self,
        http: &reqwest::Client,
        method: Method,
        url: &str,
        display_key: &str,
        build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
    ) -> Result<BufferedResponse, AppError> {
        let resp = self
            .rate_limit
            .send_buffered(method.as_str(), display_key, || {
                Ok((method.clone(), url.to_string(), self.auth(build(http))))
            })
            .await?;
        ensure_authorized(resp.status)?;
        Ok(resp)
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
        let resp = self
            .send_via(&self.http, Method::POST, &url, "vault", |http| {
                http.post(&url).json(&body)
            })
            .await?;
        resp.check("register", "vault")?;
        let parsed: ApiOk<VaultRef> = resp.json("register vault")?;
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
}

impl MultipartUpload for AgenteroClient {
    fn backend_label(&self) -> &'static str {
        "cloud sync server"
    }

    fn multipart_unsupported(&self) -> &AtomicBool {
        &self.multipart_unsupported
    }

    async fn initiate(
        &self,
        key: &str,
        len: u64,
        condition: &PutCondition,
    ) -> Result<MultipartInit, MultipartFailure> {
        let id = self.server_id().await?;
        let url = self.uploads_url(&id);
        let body = serde_json::json!({ "key": key, "size": len });
        let if_none_match = matches!(condition, PutCondition::IfNoneMatch);
        let resp = self
            .send_via(&self.http, Method::POST, &url, key, |http| {
                let req = http.post(&url).json(&body);
                if if_none_match {
                    req.header("If-None-Match", "*")
                } else {
                    req
                }
            })
            .await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Err(MultipartFailure::Unsupported);
        }
        if is_precondition_failed(resp.status) {
            return Ok(MultipartInit::PreconditionFailed);
        }
        resp.check("create multipart", key)?;
        let parsed: ApiOk<UploadRef> = resp.json(&format!("create multipart {key}"))?;
        let upload_id = parsed
            .data
            .ok_or_else(|| AppError::message("create multipart: empty response"))?
            .upload_id;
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
        let id = self.server_id().await?;
        let url = format!("{}/{upload_id}/parts/{number}", self.uploads_url(&id));
        self.rate_limit
            .send_part(
                key,
                number,
                bytes,
                base,
                total,
                on_bytes,
                |body| Ok((url.clone(), self.auth(self.bulk.put(&url).body(body)))),
                |resp| async move {
                    ensure_authorized(resp.status())?;
                    let resp = check(resp, "upload part", key).await?;
                    let parsed: ApiOk<PartRef> = resp
                        .json()
                        .await
                        .map_err(|e| AppError::message(format!("upload part {key}: {e}")))?;
                    Ok(parsed
                        .data
                        .ok_or_else(|| AppError::message("upload part: empty response"))?
                        .etag)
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
        let id = self.server_id().await?;
        let url = format!("{}/{upload_id}/complete", self.uploads_url(&id));
        let payload: Vec<_> = parts
            .iter()
            .map(|(number, etag)| serde_json::json!({ "partNumber": number, "etag": etag }))
            .collect();
        let body = serde_json::json!({ "parts": payload });
        let if_none_match = matches!(condition, PutCondition::IfNoneMatch);
        // Server assembles R2 parts and verifies the full gzip SHA-256 stream,
        // so Complete uses the bulk client's read-timeout headroom.
        let resp = self
            .send_via(&self.bulk, Method::POST, &url, key, |http| {
                let req = http.post(&url).json(&body);
                if if_none_match {
                    req.header("If-None-Match", "*")
                } else {
                    req
                }
            })
            .await?;
        if is_precondition_failed(resp.status) {
            return Ok(PutOutcome::PreconditionFailed);
        }
        resp.check("complete multipart", key)?;
        Ok(PutOutcome::Ok)
    }

    async fn abort(&self, upload_id: &str, key: &str) {
        let Ok(id) = self.server_id().await else {
            return;
        };
        let url = format!("{}/{upload_id}", self.uploads_url(&id));
        let _ = self
            .send_via(&self.http, Method::DELETE, &url, key, |http| {
                http.delete(&url)
            })
            .await;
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
        let resp = self
            .send_via(&self.http, Method::GET, &url, key, |http| http.get(&url))
            .await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        resp.check("get", key)?;
        Ok(Some((resp.body.to_vec(), resp.etag)))
    }

    async fn get_to_file_with_progress(
        &self,
        key: &str,
        dest: &Path,
        on_bytes: ByteProgress<'_>,
    ) -> Result<Option<String>, AppError> {
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        self.rate_limit
            .send_with_handler(
                "GET",
                key,
                || Ok((Method::GET, url.clone(), self.auth(self.bulk.get(&url)))),
                |resp| async move {
                    if resp.status() == StatusCode::NOT_FOUND {
                        return Ok(None);
                    }
                    ensure_authorized(resp.status())?;
                    let resp = check(resp, "get", key).await?;
                    let etag = etag_of(&resp);
                    response_to_file_with_progress(resp, &format!("get {key}"), dest, on_bytes)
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
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let condition_header = condition.header()?;
        let resp = self
            .send_via(&self.http, Method::PUT, &url, key, |http| {
                let mut req = http.put(&url).body(body.clone());
                if let Some((header, value)) = &condition_header {
                    req = req.header(*header, value);
                }
                req
            })
            .await?;
        if is_precondition_failed(resp.status) {
            return Ok(PutOutcome::PreconditionFailed);
        }
        resp.check("put", key)?;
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
        if let Some(outcome) =
            try_multipart_upload(self, key, file, len, &condition, on_bytes).await?
        {
            return Ok(outcome);
        }
        let id = self.server_id().await?;
        let url = self.object_url(&id, key);
        let condition_header = condition.header()?;
        self.rate_limit
            .send_streamed_file_put(
                key,
                file,
                len,
                on_bytes,
                |body| {
                    let mut req = self.bulk.put(&url).body(body);
                    if let Some((header, value)) = &condition_header {
                        req = req.header(*header, value);
                    }
                    Ok((url.clone(), self.auth(req)))
                },
                |resp| async move {
                    ensure_authorized(resp.status())?;
                    if is_precondition_failed(resp.status()) {
                        return Ok(PutOutcome::PreconditionFailed);
                    }
                    check(resp, "put", key).await?;
                    Ok(PutOutcome::Ok)
                },
            )
            .await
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
        assert_eq!(percent_encode("0f1e2d3c-4b5a"), "0f1e2d3c-4b5a");
        assert_eq!(percent_encode("a b/c"), "a%20b%2Fc");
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
