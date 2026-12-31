//! SiliconFlow image adapter. Only the model request goes to the inference
//! endpoint. Signed result URLs, credentials and response bodies stay off logs.
use crate::{error::AppError, http};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{redirect::Policy, Response, Url};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

#[derive(Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WritingImageRequest {
    pub model: WritingImageModel,
    pub prompt: String,
    pub images: Vec<String>,
    pub width: u32,
    pub height: u32,
}

#[derive(Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum WritingImageModel {
    SenseNova,
    Moss,
    QwenEdit,
}

const MAX_IMAGE: usize = 16 * 1024 * 1024;

fn invalid() -> AppError {
    AppError::domain("image_invalid", "Invalid image or model input")
}

impl WritingImageRequest {
    fn payload(&self) -> Result<serde_json::Value, AppError> {
        let n = self.images.len();
        if self.prompt.trim().is_empty()
            || self.prompt.len() > 64 * 1024
            || self.width == 0
            || self.height == 0
            || self
                .images
                .iter()
                .any(|s| !s.starts_with("data:image/png;base64,"))
            || self.images.iter().map(String::len).sum::<usize>() > MAX_IMAGE * 2
        {
            return Err(invalid());
        }
        let (model, sizes): (&str, &[(u32, u32)]) = match self.model {
            WritingImageModel::SenseNova if n <= 4 => (
                "sensenova/SenseNova-U1.6-8B-MoT",
                &[
                    (2720, 1536),
                    (2496, 1664),
                    (2336, 1760),
                    (2048, 2048),
                    (1760, 2336),
                    (1664, 2496),
                    (1536, 2720),
                ],
            ),
            WritingImageModel::Moss if n == 0 => ("OpenMOSS-Team/MOSS-Image", &[(1344, 768)]),
            // Image Edit infers its size from the input and rejects image_size.
            WritingImageModel::QwenEdit if (1..=3).contains(&n) => {
                ("Qwen/Qwen-Image-Edit-2509", &[])
            }
            _ => return Err(invalid()),
        };
        let mut payload = json!({ "model": model, "prompt": self.prompt });
        if let Some((w, h)) = sizes.iter().min_by(|a, b| {
            let distance = |&(w, h): &(u32, u32)| {
                let ratio = f64::from(self.width) / f64::from(self.height);
                (f64::from(w) / f64::from(h) / ratio).ln().abs()
            };
            distance(a).total_cmp(&distance(b))
        }) {
            payload["image_size"] = json!(format!("{w}x{h}"));
        }
        if n > 0 {
            payload["images"] = self.images.iter().map(|url| json!({"url": url})).collect();
        }
        Ok(payload)
    }
}

fn network(_: reqwest::Error) -> AppError {
    AppError::domain("image_network", "Image service unavailable")
}

async fn read(mut response: Response, limit: usize) -> Result<Vec<u8>, AppError> {
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return Err(AppError::domain(
            "image_http",
            format!("Image service returned HTTP {status}"),
        )
        .with_details(json!(status)));
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if bytes.len() + chunk.len() > limit {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn result_url(body: &[u8]) -> Result<Url, AppError> {
    let value: serde_json::Value = serde_json::from_slice(body).map_err(|_| invalid())?;
    let url = Url::parse(value["images"][0]["url"].as_str().ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    if url.scheme() != "https"
        || url.host_str() != Some("s3.siliconflow.cn")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

pub async fn generate(request: WritingImageRequest, key: &str) -> Result<String, AppError> {
    let client = http::client_builder()
        .redirect(Policy::none())
        // Inference may be silent for minutes. Keep an idle connection
        // alive while waiting for the provider's single response.
        .http1_only()
        .tcp_keepalive(Duration::from_secs(25))
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(network)?;
    let response = client
        .post("https://api.siliconflow.cn/v1/images/generations")
        .timeout(Duration::from_secs(240))
        .bearer_auth(key)
        .json(&request.payload()?)
        .send()
        .await
        .map_err(network)?;
    let url = result_url(&read(response, 64 * 1024).await?)?;
    let result = client
        .get(url)
        .timeout(Duration::from_secs(90))
        .send()
        .await
        .map_err(network)?;
    let data = read(result, MAX_IMAGE).await?;
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid());
    }
    Ok(STANDARD.encode(data))
}
