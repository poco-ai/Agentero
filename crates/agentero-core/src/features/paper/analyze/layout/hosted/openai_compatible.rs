//! OpenAI-compatible provider registered for the settings connectivity
//! probe only — PDF body OCR runs in `paper::analyze::parse::engines`, and this
//! provider has no layout-analysis capability.

use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::engine::{
    HostedLayoutAnalyzer, HostedProviderCredentials, LayoutAnalyzeContext,
};
use crate::features::paper::analyze::layout::hosted::{
    LayoutRemoteAnalyzePdfResult, LayoutRemoteProbeArgs, LayoutRemoteProbeResult,
};
use crate::http;
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;

const DEFAULT_BASE_URL: &str = "https://api.siliconflow.cn/v1";
const MAX_MODELS_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RETURNED_MODELS: usize = 200;

fn is_ocr_or_vl_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    [
        "ocr", "vl", "vision", "layout", "doc", "parse", "paddle", "deepseek",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_models_response(body: &str) -> Result<Option<Vec<String>>, AppError> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Ok(None);
    };
    if value.get("error").is_some_and(|v| !v.is_null()) {
        return Err(AppError::message(format!(
            "OpenAI-compatible probe returned an error payload: {}",
            http::http_err_snippet(body)
        )));
    }
    let Some(entries) = value.get("data").and_then(Value::as_array) else {
        return Ok(None);
    };
    let mut seen = HashSet::new();
    let (mut prioritized, mut others) = (Vec::new(), Vec::new());
    for entry in entries {
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        if seen.insert(id.to_string()) {
            if is_ocr_or_vl_model(id) {
                prioritized.push(id.to_string());
            } else {
                others.push(id.to_string());
            }
        }
    }
    prioritized.sort();
    others.sort();
    prioritized.extend(others);
    prioritized.truncate(MAX_RETURNED_MODELS);
    Ok(Some(prioritized))
}

async fn read_capped_text(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Option<String>, AppError> {
    if response
        .content_length()
        .is_some_and(|n| n > max_bytes as u64)
    {
        return Ok(None);
    }
    let mut out = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| {
        AppError::message(format!(
            "OpenAI-compatible probe read failed: {}",
            e.without_url()
        ))
    })? {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Ok(None);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(out).ok())
}

pub struct OpenAiCompatibleEngine;

#[async_trait]
impl HostedLayoutAnalyzer for OpenAiCompatibleEngine {
    fn id(&self) -> &'static str {
        "openaiCompatible"
    }

    async fn analyze_pdf(
        &self,
        _ctx: LayoutAnalyzeContext,
    ) -> Result<LayoutRemoteAnalyzePdfResult, AppError> {
        Err(AppError::message(
            "openaiCompatible is not a layout-analysis provider",
        ))
    }

    /// Validate key + endpoint with the standard `GET {base}/models` listing.
    async fn probe(
        &self,
        credentials: &HostedProviderCredentials,
        _args: LayoutRemoteProbeArgs,
    ) -> Result<LayoutRemoteProbeResult, AppError> {
        let api_key = credentials
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .ok_or_else(|| AppError::message("OpenAI-compatible OCR requires apiKey"))?;
        let base = credentials
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_BASE_URL)
            .trim_end_matches('/');
        let client = http::client_with(Duration::from_secs(30), 10, http::USER_AGENT)?;
        let response = client
            .get(format!("{base}/models"))
            .bearer_auth(api_key)
            .send()
            .await
            .map_err(|e| AppError::message(format!("OpenAI-compatible probe failed: {e}")))?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let snippet = http::http_err_snippet(&text);
            return Err(AppError::message(format!(
                "OpenAI-compatible probe failed (HTTP {status}): {snippet}"
            )));
        }
        let models = match read_capped_text(response, MAX_MODELS_RESPONSE_BYTES).await? {
            Some(body) => parse_models_response(&body)?,
            None => None,
        };
        Ok(LayoutRemoteProbeResult {
            job_id: "openai-compatible-probe-ok".to_string(),
            models,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_models_response_cleans_dedupes_prioritizes_and_rejects_errors() {
        let body = r#"{"data":[{"id":"z-chat"},{"id":" a-chat "},{"id":"PaddleOCR-VL"},{"id":"z-chat"},{"id":" "}]}"#;
        assert_eq!(
            parse_models_response(body).unwrap(),
            Some(vec![
                "PaddleOCR-VL".into(),
                "a-chat".into(),
                "z-chat".into()
            ])
        );
        assert_eq!(
            parse_models_response(r#"{"data":[]}"#).unwrap(),
            Some(vec![])
        );
        assert_eq!(parse_models_response("not-json").unwrap(), None);
        assert!(parse_models_response(r#"{"data":null,"error":{"message":"bad"}}"#).is_err());
    }

    /// Live settings-probe check against a real OpenAI-compatible endpoint.
    ///
    /// ```sh
    /// AGENTERO_VLM_API_KEY=sk-… \
    ///   cargo test -p agentero --lib -- live_openai_compatible_probe --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "live network + API key"]
    async fn live_openai_compatible_probe() {
        let api_key = std::env::var("AGENTERO_VLM_API_KEY").expect("set AGENTERO_VLM_API_KEY");
        let base_url = std::env::var("AGENTERO_VLM_BASE_URL").unwrap_or_default();
        let credentials = HostedProviderCredentials {
            api_key: Some(api_key),
            base_url: (!base_url.is_empty()).then_some(base_url),
            ..Default::default()
        };
        let args = LayoutRemoteProbeArgs {
            provider: Some("openaiCompatible".to_string()),
            image_base64: String::new(),
            api_key: None,
        };
        let result = OpenAiCompatibleEngine
            .probe(&credentials, args)
            .await
            .expect("probe should succeed");
        println!("probe ok: {}", result.job_id);

        let bad = HostedProviderCredentials {
            api_key: Some("sk-definitely-invalid".to_string()),
            base_url: credentials.base_url.clone(),
            ..Default::default()
        };
        let err = OpenAiCompatibleEngine
            .probe(
                &bad,
                LayoutRemoteProbeArgs {
                    provider: Some("openaiCompatible".to_string()),
                    image_base64: String::new(),
                    api_key: None,
                },
            )
            .await
            .expect_err("an invalid key must not probe green");
        println!("invalid key rejected: {err}");
    }
}
