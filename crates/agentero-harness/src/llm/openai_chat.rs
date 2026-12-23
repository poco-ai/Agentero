//! OpenAI Chat Completions wire protocol.
//!
//! Covers OpenAI and every OpenAI-compatible endpoint: the Agentero Credits
//! gateway, DeepSeek, Moonshot/Kimi, DashScope/Qwen, Zhipu/GLM, OpenRouter,
//! SiliconFlow, Ollama, LM Studio, …
//!
//! `strict` mode targets the Agentero gateway, whose request schema is
//! closed: text-only message content, no vendor extensions
//! (`reasoning_content`, `cache_control`, …) and at most 8192 output tokens.

use super::sse::sse_stream;
use super::types::*;
use super::{ModelClient, ModelInfo};
use crate::error::{AgentError, Result};
use async_trait::async_trait;
use futures_util::stream::{BoxStream, StreamExt};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

/// Output cap enforced by the Agentero gateway (32k on updated gateways; auto-clamped
/// to 8192 when talking to an older gateway deployment).
pub const GATEWAY_MAX_OUTPUT: u32 = 32_768;

#[derive(Debug, Clone)]
pub struct OpenAiChatConfig {
    /// Base URL including the version segment, e.g. `https://api.openai.com/v1`.
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub info: ModelInfo,
    /// Closed-schema mode for the Agentero gateway.
    pub strict: bool,
    /// Replay `reasoning_content` on assistant turns (DeepSeek thinking mode
    /// requires it when tools are involved).
    pub replay_reasoning: bool,
    pub extra_headers: Vec<(String, String)>,
}

pub struct OpenAiChatClient {
    config: OpenAiChatConfig,
    http: reqwest::Client,
    strict_max_output: AtomicU32,
}

impl OpenAiChatClient {
    pub fn new(config: OpenAiChatConfig) -> Result<Self> {
        let http = agentero_core::http::streaming_client(Duration::from_secs(300))
            .map_err(|e| AgentError::Config(e.to_string()))?;
        Ok(Self {
            config,
            http,
            strict_max_output: AtomicU32::new(GATEWAY_MAX_OUTPUT),
        })
    }

    pub fn config(&self) -> &OpenAiChatConfig {
        &self.config
    }

    fn endpoint(&self) -> String {
        format!(
            "{}/chat/completions",
            self.config.base_url.trim_end_matches('/')
        )
    }

    /// Build the JSON body (exposed for tests).
    pub fn build_body(&self, request: &ModelRequest) -> Value {
        build_body_with_cap(
            &self.config,
            request,
            self.strict_max_output.load(Ordering::Relaxed),
        )
    }

    fn send_builder(&self, body: &Value) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .post(self.endpoint())
            .header("Accept", "text/event-stream")
            .json(body);
        if let Some(key) = self.config.api_key.as_deref().filter(|k| !k.is_empty()) {
            req = req.bearer_auth(key);
        }
        if reqwest::Url::parse(&self.config.base_url)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| h.eq_ignore_ascii_case("api.perplexity.ai"))
            })
            .unwrap_or(false)
            && !self
                .config
                .extra_headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("X-Pplx-Integration"))
        {
            req = req.header("X-Pplx-Integration", "agentero");
        }
        for (k, v) in &self.config.extra_headers {
            req = req.header(k, v);
        }
        req
    }
}

#[cfg(test)]
pub(crate) fn build_body(config: &OpenAiChatConfig, request: &ModelRequest) -> Value {
    build_body_with_cap(config, request, GATEWAY_MAX_OUTPUT)
}

pub(crate) fn build_body_with_cap(
    config: &OpenAiChatConfig,
    request: &ModelRequest,
    strict_max_output: u32,
) -> Value {
    let mut messages = Vec::with_capacity(request.messages.len() + 1);
    if !request.system.is_empty() {
        messages.push(json!({"role": "system", "content": request.system}));
    }
    let images_ok = !config.strict && config.info.supports_images;
    let mut pending_tool_images: Vec<ContentPart> = Vec::new();
    let flush_tool_images = |messages: &mut Vec<Value>, pending: &mut Vec<ContentPart>| {
        if !pending.is_empty() {
            let parts = std::mem::take(pending);
            messages.push(json!({
                "role": "user",
                "content": user_content(config, &parts),
            }));
        }
    };
    for message in &request.messages {
        match message {
            Message::User { content } => {
                flush_tool_images(&mut messages, &mut pending_tool_images);
                messages.push(json!({"role": "user", "content": user_content(config, content)}));
            }
            Message::Assistant {
                text,
                reasoning,
                tool_calls,
            } => {
                flush_tool_images(&mut messages, &mut pending_tool_images);
                let mut m = Map::new();
                m.insert("role".into(), json!("assistant"));
                m.insert(
                    "content".into(),
                    if text.is_empty() && !tool_calls.is_empty() {
                        Value::Null
                    } else {
                        json!(text)
                    },
                );
                if !tool_calls.is_empty() {
                    m.insert(
                        "tool_calls".into(),
                        Value::Array(
                            tool_calls
                                .iter()
                                .map(|c| {
                                    json!({
                                        "id": c.id,
                                        "type": "function",
                                        "function": {
                                            "name": c.name,
                                            "arguments": if c.arguments.trim().is_empty() { "{}" } else { c.arguments.as_str() },
                                        }
                                    })
                                })
                                .collect(),
                        ),
                    );
                }
                if config.replay_reasoning && !config.strict {
                    if let Some(r) = reasoning.as_ref().filter(|r| !r.text.is_empty()) {
                        m.insert("reasoning_content".into(), json!(r.text));
                    }
                }
                messages.push(Value::Object(m));
            }
            Message::ToolResult {
                call_id,
                name,
                content,
                images,
                ..
            } => {
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": content,
                }));
                if images_ok && !images.is_empty() {
                    pending_tool_images.push(ContentPart::text(format!(
                        "[Rendered image output from tool `{name}` ({call_id})]"
                    )));
                    for img in images {
                        if matches!(img, ContentPart::Image { .. }) {
                            pending_tool_images.push(img.clone());
                        }
                    }
                }
            }
        }
    }
    flush_tool_images(&mut messages, &mut pending_tool_images);

    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    body.insert("messages".into(), Value::Array(messages));
    body.insert("stream".into(), json!(true));
    body.insert("stream_options".into(), json!({"include_usage": true}));
    if !request.tools.is_empty() {
        body.insert(
            "tools".into(),
            Value::Array(
                request
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "type": "function",
                            "function": {
                                "name": t.name,
                                "description": t.description,
                                "parameters": t.parameters,
                            }
                        })
                    })
                    .collect(),
            ),
        );
        body.insert("tool_choice".into(), json!("auto"));
    }
    let mut max_out = request
        .max_output_tokens
        .unwrap_or(config.info.max_output_tokens)
        .min(config.info.max_output_tokens.max(1));
    if config.strict {
        max_out = max_out.min(strict_max_output.max(1));
    }
    body.insert("max_tokens".into(), json!(max_out));
    if let Some(t) = request.temperature {
        body.insert("temperature".into(), json!(t));
    }
    if let (Some(effort), false) = (request.reasoning, config.strict) {
        if config.info.supports_reasoning {
            body.insert(
                "reasoning_effort".into(),
                json!(match effort {
                    ReasoningEffort::Low => "low",
                    ReasoningEffort::Medium => "medium",
                    ReasoningEffort::High => "high",
                }),
            );
        }
    }
    Value::Object(body)
}

fn user_content(config: &OpenAiChatConfig, parts: &[ContentPart]) -> Value {
    let images_ok = !config.strict && config.info.supports_images;
    let has_emitted_image =
        images_ok && parts.iter().any(|p| matches!(p, ContentPart::Image { .. }));
    if !has_emitted_image {
        let text: Vec<&str> = parts
            .iter()
            .map(|p| match p {
                ContentPart::Text { text } => text.as_str(),
                ContentPart::Image { .. } => {
                    "[image omitted: the current model does not accept images]"
                }
            })
            .collect();
        return json!(text.join("\n\n"));
    }
    Value::Array(
        parts
            .iter()
            .map(|p| match p {
                ContentPart::Text { text } => json!({"type": "text", "text": text}),
                ContentPart::Image { media_type, data } => json!({
                    "type": "image_url",
                    "image_url": {"url": format!("data:{media_type};base64,{data}")}
                }),
            })
            .collect(),
    )
}

/// Translate one decoded chunk into stream events.
pub(crate) fn chunk_events(chunk: &Value, out: &mut Vec<StreamEvent>) {
    if let Some(usage) = chunk.get("usage").filter(|u| u.is_object()) {
        let cached = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .or_else(|| usage.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
            .unwrap_or(0);
        let prompt = usage
            .get("prompt_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        out.push(StreamEvent::Usage(Usage {
            input_tokens: prompt.saturating_sub(cached),
            output_tokens: usage
                .get("completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            cache_read_tokens: cached,
            cache_write_tokens: 0,
        }));
    }
    let Some(choice) = chunk.pointer("/choices/0") else {
        return;
    };
    if let Some(delta) = choice.get("delta") {
        for key in ["reasoning_content", "reasoning"] {
            if let Some(text) = delta
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push(StreamEvent::ReasoningDelta(text.to_string()));
                break;
            }
        }
        if let Some(text) = delta
            .get("content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.push(StreamEvent::TextDelta(text.to_string()));
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (position, call) in calls.iter().enumerate() {
                let index = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .map_or(position, |i| i as usize);
                let id = call.get("id").and_then(Value::as_str).unwrap_or_default();
                let name = call
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !id.is_empty() || !name.is_empty() {
                    out.push(StreamEvent::ToolCallStart {
                        index,
                        id: id.to_string(),
                        name: name.to_string(),
                    });
                }
                if let Some(args) = call
                    .pointer("/function/arguments")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    out.push(StreamEvent::ToolCallDelta {
                        index,
                        arguments: args.to_string(),
                    });
                }
            }
        }
    }
    if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
        out.push(StreamEvent::Done(match reason {
            "stop" => StopReason::EndTurn,
            "tool_calls" | "function_call" => StopReason::ToolUse,
            "length" => StopReason::MaxTokens,
            "content_filter" => StopReason::Refusal,
            other => StopReason::Other(other.to_string()),
        }));
    }
}

/// Parse `retry-after-ms` (milliseconds) or `retry-after` (seconds) HTTP
/// headers into a bounded `Duration` (max 60s).
pub(crate) fn parse_retry_after_headers(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    if let Some(ms_raw) = headers.get("retry-after-ms").and_then(|v| v.to_str().ok()) {
        if let Ok(ms) = ms_raw.trim().parse::<f64>() {
            if ms.is_finite() && ms > 0.0 {
                return Some(Duration::from_secs_f64((ms / 1000.0).min(60.0)));
            }
        }
    }
    if let Some(sec_raw) = headers.get("retry-after").and_then(|v| v.to_str().ok()) {
        if let Ok(secs) = sec_raw.trim().parse::<f64>() {
            if secs.is_finite() && secs > 0.0 {
                return Some(Duration::from_secs_f64(secs.min(60.0)));
            }
        }
    }
    None
}

/// Extract a readable message from an error body.
pub(crate) fn error_message(status: u16, body: &str) -> AgentError {
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .or_else(|| v.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| agentero_core::http::http_err_snippet(body));
    AgentError::provider(status, message)
}

/// Parse a strict gateway's advertised output token ceiling from a 400 error body
/// (e.g. `"output limit from 1 to 8192"`).
pub(crate) fn parse_gateway_output_cap(body: &str) -> Option<u32> {
    let lower = body.to_ascii_lowercase();
    if let Some((_, after)) = lower.split_once("output limit from 1 to ") {
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(cap) = digits.parse::<u32>() {
            if cap >= 256 {
                return Some(cap);
            }
        }
    }
    None
}

#[async_trait]
impl ModelClient for OpenAiChatClient {
    fn info(&self) -> &ModelInfo {
        &self.config.info
    }

    async fn stream(
        &self,
        request: ModelRequest,
    ) -> Result<BoxStream<'static, Result<StreamEvent>>> {
        let current_cap = self.strict_max_output.load(Ordering::Relaxed);
        let body = build_body_with_cap(&self.config, &request, current_cap);
        let mut response = self.send_builder(&body).send().await?;
        if self.config.strict && response.status().as_u16() == 400 {
            let retry_after = parse_retry_after_headers(response.headers());
            let text = response.text().await.unwrap_or_default();
            if let Some(lower_cap) = parse_gateway_output_cap(&text).filter(|&c| c < current_cap) {
                self.strict_max_output.store(lower_cap, Ordering::Relaxed);
                let clamped_body = build_body_with_cap(&self.config, &request, lower_cap);
                response = self.send_builder(&clamped_body).send().await?;
            } else {
                return Err(error_message(400, &text).with_retry_after(retry_after));
            }
        }
        let status = response.status();
        if !status.is_success() {
            let retry_after = parse_retry_after_headers(response.headers());
            let text = response.text().await.unwrap_or_default();
            return Err(error_message(status.as_u16(), &text).with_retry_after(retry_after));
        }
        let events = sse_stream(response)
            .flat_map(|item| {
                let mut out: Vec<Result<StreamEvent>> = Vec::new();
                match item {
                    Err(e) => out.push(Err(e)),
                    Ok(sse) => {
                        let data = sse.data.trim();
                        if data == "[DONE]" || data.is_empty() {
                            // terminal marker; `finish_reason` already emitted Done
                        } else {
                            match serde_json::from_str::<Value>(data) {
                                Ok(chunk) => {
                                    if let Some(err) = chunk.get("error") {
                                        let msg = err
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("stream error")
                                            .to_string();
                                        out.push(Err(AgentError::provider(500, msg)));
                                    } else {
                                        let mut evs = Vec::new();
                                        chunk_events(&chunk, &mut evs);
                                        out.extend(evs.into_iter().map(Ok));
                                    }
                                }
                                Err(e) => {
                                    out.push(Err(AgentError::Stream(format!("invalid chunk: {e}"))))
                                }
                            }
                        }
                    }
                }
                futures_util::stream::iter(out)
            })
            .boxed();
        Ok(events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(strict: bool) -> OpenAiChatConfig {
        OpenAiChatConfig {
            base_url: "https://example.test/v1".into(),
            api_key: Some("k".into()),
            model: "m".into(),
            info: ModelInfo::lookup("gpt-5"),
            strict,
            replay_reasoning: true,
            extra_headers: vec![],
        }
    }

    fn request() -> ModelRequest {
        ModelRequest {
            system: "sys".into(),
            messages: vec![
                Message::User {
                    content: vec![
                        ContentPart::text("look"),
                        ContentPart::Image {
                            media_type: "image/png".into(),
                            data: "AAAA".into(),
                        },
                    ],
                },
                Message::Assistant {
                    text: String::new(),
                    reasoning: Some(Reasoning {
                        text: "think".into(),
                        signature: None,
                    }),
                    tool_calls: vec![ToolCall {
                        id: "c1".into(),
                        name: "read".into(),
                        arguments: "{\"path\":\"a\"}".into(),
                    }],
                },
                Message::tool_result("c1", "read", "ok", false),
            ],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "Read".into(),
                parameters: json!({"type":"object"}),
            }],
            max_output_tokens: Some(100_000),
            temperature: None,
            reasoning: None,
        }
    }

    #[test]
    fn strict_body_is_text_only_and_capped() {
        let body = build_body(&config(true), &request());
        let user = &body["messages"][1];
        let content = user["content"]
            .as_str()
            .expect("strict/text-only user message must serialize as plain string");
        assert!(content.contains("look"));
        assert!(content.contains("[image omitted"));
        assert!(body["messages"][2].get("reasoning_content").is_none());
        assert_eq!(body["max_tokens"], GATEWAY_MAX_OUTPUT);
        assert_eq!(body["messages"][2]["content"], Value::Null);
        assert_eq!(body["messages"][3]["role"], "tool");
    }

    #[test]
    fn text_only_non_strict_model_flattens_omitted_images_to_string() {
        let mut cfg = config(false);
        cfg.info = ModelInfo::lookup("deepseek-chat");
        assert!(!cfg.info.supports_images);
        let body = build_body(&cfg, &request());
        let content = body["messages"][1]["content"]
            .as_str()
            .expect("text-only model must serialize omitted images as plain string");
        assert!(content.contains("look"));
        assert!(content.contains("[image omitted"));
    }

    #[test]
    fn lenient_body_keeps_images_and_reasoning() {
        let body = build_body(&config(false), &request());
        assert_eq!(body["messages"][1]["content"][1]["type"], "image_url");
        assert_eq!(body["messages"][2]["reasoning_content"], "think");
    }

    #[test]
    fn parses_tool_call_chunks_and_usage() {
        let mut out = Vec::new();
        chunk_events(
            &json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"grep","arguments":"{\"pa"}}]}}]}),
            &mut out,
        );
        chunk_events(
            &json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ttern\":1}"}}]},"finish_reason":"tool_calls"}]}),
            &mut out,
        );
        chunk_events(
            &json!({"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":40}}}),
            &mut out,
        );
        assert_eq!(
            out,
            vec![
                StreamEvent::ToolCallStart {
                    index: 0,
                    id: "c1".into(),
                    name: "grep".into()
                },
                StreamEvent::ToolCallDelta {
                    index: 0,
                    arguments: "{\"pa".into()
                },
                StreamEvent::ToolCallDelta {
                    index: 0,
                    arguments: "ttern\":1}".into()
                },
                StreamEvent::Done(StopReason::ToolUse),
                StreamEvent::Usage(Usage {
                    input_tokens: 60,
                    output_tokens: 5,
                    cache_read_tokens: 40,
                    cache_write_tokens: 0
                }),
            ]
        );
    }

    #[test]
    fn parses_retry_after_and_retry_after_ms_headers() {
        let mut h = reqwest::header::HeaderMap::new();
        assert_eq!(parse_retry_after_headers(&h), None);

        h.insert("retry-after", "12".parse().unwrap());
        assert_eq!(parse_retry_after_headers(&h), Some(Duration::from_secs(12)));

        h.insert("retry-after", "120".parse().unwrap());
        assert_eq!(parse_retry_after_headers(&h), Some(Duration::from_secs(60)));

        h.insert("retry-after-ms", "1500".parse().unwrap());
        assert_eq!(
            parse_retry_after_headers(&h),
            Some(Duration::from_millis(1500))
        );
    }

    #[test]
    fn parses_gateway_output_cap_from_400_message() {
        let body = r#"{"error":{"message":"Unsupported request: use text messages, function tools, one completion and an output limit from 1 to 8192","type":"invalid_request_error"}}"#;
        assert_eq!(parse_gateway_output_cap(body), Some(8192));
        assert_eq!(parse_gateway_output_cap("unrelated 400"), None);
    }
}
