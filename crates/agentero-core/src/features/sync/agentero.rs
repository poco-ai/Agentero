//! Official Agentero cloud. The client sends relative object keys and a login
//! bearer; the server owns the bucket prefix, the quota, and tenant isolation.

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::local;
use crate::features::sync::store::{
    bulk_client, check, etag_of, file_body, response_to_file_with_progress,
    send_once_with_progress, send_with_retries, ByteProgress, PutCondition, PutOutcome,
    RemoteStore,
};
use crate::http;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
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
}
