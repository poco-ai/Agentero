//! AWS SigV4 request signing and S3 bucket/prefix URL addressing.

use crate::error::AppError;
use crate::features::sync::config::SyncBackendConfig;
use crate::features::sync::store::percent_encode;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};

#[cfg(test)]
pub(super) type TestClock = std::sync::Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

pub(super) struct SigV4Signer {
    base_url: String,
    host: String,
    base_path: String,
    key_prefix: String,
    region: String,
    access_key: String,
    secret_key: String,
    session_token: Option<String>,
    #[cfg(test)]
    test_clock: Option<TestClock>,
}

pub(super) struct SignedRequest {
    pub(super) method: reqwest::Method,
    pub(super) url: String,
    headers: Vec<(&'static str, String)>,
}

impl SignedRequest {
    pub(super) fn build_request(
        &self,
        http: &reqwest::Client,
        extra_header: Option<&(&str, String)>,
    ) -> reqwest::RequestBuilder {
        let mut req = http.request(self.method.clone(), self.url.clone());
        for (name, value) in &self.headers {
            req = req.header(*name, value);
        }
        if let Some((name, value)) = extra_header {
            req = req.header(*name, value);
        }
        req
    }
}

impl SigV4Signer {
    pub(super) fn from_config(cfg: &SyncBackendConfig) -> Result<Self, AppError> {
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
        Ok(Self {
            base_url: format!("{scheme}://{host}"),
            host,
            base_path,
            key_prefix,
            region: cfg.region.clone(),
            access_key: cfg.access_key.clone(),
            secret_key: cfg.secret_key.clone(),
            session_token: cfg.session_token.clone(),
            #[cfg(test)]
            test_clock: None,
        })
    }

    #[cfg(test)]
    pub(super) fn set_test_clock(&mut self, clock: TestClock) {
        self.test_clock = Some(clock);
    }

    pub(super) fn full_prefix(&self, relative: &str) -> String {
        format!("{}{relative}", self.key_prefix)
    }

    fn now_utc(&self) -> DateTime<Utc> {
        #[cfg(test)]
        if let Some(clock) = &self.test_clock {
            return clock();
        }
        Utc::now()
    }

    pub(super) fn sign(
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
            .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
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
        assert_eq!(percent_encode("a-b_c.d~e"), "a-b_c.d~e");
        assert_eq!(percent_encode("a b/c"), "a%20b%2Fc");
    }
}
