//! Anthropic Messages wire protocol (with prompt caching and signed
//! extended thinking).

use super::openai_chat::{error_message, parse_retry_after_headers};
use super::sse::sse_stream;
use super::types::*;
use super::{ModelClient, ModelInfo};
use crate::error::{AgentError, Result};
use async_trait::async_trait;
use futures_util::stream::{BoxStream, StreamExt};
use serde_json::{json, Map, Value};
use std::time::Duration;

pub const ANTHROPIC_VERSION: &str = "2023-06-01";

#[derive(Debug, Clone)]
pub struct AnthropicConfig {
    /// Base URL without the version segment, e.g. `https://api.anthropic.com`.
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub info: ModelInfo,
    pub extra_headers: Vec<(String, String)>,
}

pub struct AnthropicClient {
    config: AnthropicConfig,
    http: reqwest::Client,
}

impl AnthropicClient {
    pub fn new(config: AnthropicConfig) -> Result<Self> {
        let http = agentero_core::http::streaming_client(Duration::from_secs(300))
            .map_err(|e| AgentError::Config(e.to_string()))?;
        Ok(Self { config, http })
    }

    fn endpoint(&self) -> String {
        let base = self.config.base_url.trim_end_matches('/');
        if base.ends_with("/v1") {
            format!("{base}/messages")
        } else {
            format!("{base}/v1/messages")
        }
    }
}

fn thinking_budget(effort: ReasoningEffort) -> u32 {
    match effort {
        ReasoningEffort::Low => 2_048,
        ReasoningEffort::Medium => 8_192,
        ReasoningEffort::High => 24_576,
    }
}

pub(crate) fn build_body(config: &AnthropicConfig, request: &ModelRequest) -> Value {
    let thinking = request
        .reasoning
        .filter(|_| config.info.supports_reasoning)
        .map(thinking_budget);

    let mut messages: Vec<Value> = Vec::new();
    // Consecutive tool results collapse into one user turn.
    let mut pending_results: Vec<Value> = Vec::new();
    let flush = |messages: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            messages.push(json!({"role": "user", "content": std::mem::take(pending)}));
        }
    };
    for message in &request.messages {
        match message {
            Message::ToolResult {
                call_id,
                content,
                is_error,
                images,
                ..
            } => {
                let text = if content.is_empty() {
                    "(no output)"
                } else {
                    content.as_str()
                };
                let body = if !images.is_empty() && config.info.supports_images {
                    let mut blocks = vec![json!({"type": "text", "text": text})];
                    for img in images {
                        if let ContentPart::Image { media_type, data } = img {
                            blocks.push(json!({
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": data,
                                }
                            }));
                        }
                    }
                    Value::Array(blocks)
                } else {
                    json!(text)
                };
                pending_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": call_id,
                    "content": body,
                    "is_error": is_error,
                }));
            }
            Message::User { content } => {
                flush(&mut messages, &mut pending_results);
                let blocks: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        ContentPart::Text { text } => json!({"type": "text", "text": text}),
                        ContentPart::Image { media_type, data } if config.info.supports_images => {
                            json!({
                                "type": "image",
                                "source": {"type": "base64", "media_type": media_type, "data": data}
                            })
                        }
                        ContentPart::Image { .. } => json!({
                            "type": "text",
                            "text": "[image omitted: the current model does not accept images]"
                        }),
                    })
                    .collect();
                messages.push(json!({"role": "user", "content": blocks}));
            }
            Message::Assistant {
                text,
                reasoning,
                tool_calls,
            } => {
                flush(&mut messages, &mut pending_results);
                let mut blocks = Vec::new();
                if thinking.is_some() {
                    if let Some(r) = reasoning {
                        if let Some(sig) = &r.signature {
                            blocks.push(
                                json!({"type": "thinking", "thinking": r.text, "signature": sig}),
                            );
                        }
                    }
                }
                if !text.is_empty() {
                    blocks.push(json!({"type": "text", "text": text}));
                }
                for call in tool_calls {
                    let input = match call.parsed_arguments() {
                        Value::Object(map) => Value::Object(map),
                        _ => json!({}),
                    };
                    blocks.push(json!({"type": "tool_use", "id": call.id, "name": call.name, "input": input}));
                }
                if blocks.is_empty() {
                    blocks.push(json!({"type": "text", "text": "(empty)"}));
                }
                messages.push(json!({"role": "assistant", "content": blocks}));
            }
        }
    }
    flush(&mut messages, &mut pending_results);

    // Cache breakpoint on the last user turn so the growing prefix is reused.
    if let Some(last_user) = messages.iter_mut().rev().find(|m| m["role"] == "user") {
        if let Some(block) = last_user["content"]
            .as_array_mut()
            .and_then(|b| b.last_mut())
        {
            block["cache_control"] = json!({"type": "ephemeral"});
        }
    }

    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    let max_out = request
        .max_output_tokens
        .unwrap_or(config.info.max_output_tokens)
        .min(config.info.max_output_tokens.max(1));
    body.insert("max_tokens".into(), json!(max_out));
    body.insert("stream".into(), json!(true));
    if !request.system.is_empty() {
        body.insert(
            "system".into(),
            json!([{"type": "text", "text": request.system, "cache_control": {"type": "ephemeral"}}]),
        );
    }
    body.insert("messages".into(), Value::Array(messages));
    if !request.tools.is_empty() {
        let count = request.tools.len();
        body.insert(
            "tools".into(),
            Value::Array(
                request
                    .tools
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        let mut tool = json!({
                            "name": t.name,
                            "description": t.description,
                            "input_schema": t.parameters,
                        });
                        if i + 1 == count {
                            tool["cache_control"] = json!({"type": "ephemeral"});
                        }
                        tool
                    })
                    .collect(),
            ),
        );
    }
    if let Some(budget) = thinking {
        let budget = budget.min(max_out.saturating_sub(1024).max(1024));
        body.insert(
            "thinking".into(),
            json!({"type": "enabled", "budget_tokens": budget}),
        );
    } else if let Some(t) = request.temperature {
        body.insert("temperature".into(), json!(t));
    }
    Value::Object(body)
}

/// Translate one SSE event; returns `Err` for in-stream `error` events.
pub(crate) fn event_to_stream(
    event: Option<&str>,
    data: &Value,
    out: &mut Vec<StreamEvent>,
) -> Result<()> {
    let kind = event
        .or_else(|| data.get("type").and_then(Value::as_str))
        .unwrap_or("");
    match kind {
        "message_start" => {
            if let Some(u) = data.pointer("/message/usage") {
                out.push(StreamEvent::Usage(usage(u)));
            }
        }
        "content_block_start" => {
            let index = data.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
            let block = &data["content_block"];
            match block.get("type").and_then(Value::as_str) {
                Some("tool_use") => out.push(StreamEvent::ToolCallStart {
                    index,
                    id: block["id"].as_str().unwrap_or_default().to_string(),
                    name: block["name"].as_str().unwrap_or_default().to_string(),
                }),
                Some("text") => {
                    if let Some(t) = block["text"].as_str().filter(|t| !t.is_empty()) {
                        out.push(StreamEvent::TextDelta(t.to_string()));
                    }
                }
                _ => {}
            }
        }
        "content_block_delta" => {
            let index = data.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
            let delta = &data["delta"];
            match delta.get("type").and_then(Value::as_str) {
                Some("text_delta") => out.push(StreamEvent::TextDelta(
                    delta["text"].as_str().unwrap_or_default().to_string(),
                )),
                Some("thinking_delta") => out.push(StreamEvent::ReasoningDelta(
                    delta["thinking"].as_str().unwrap_or_default().to_string(),
                )),
                Some("signature_delta") => out.push(StreamEvent::ReasoningSignature(
                    delta["signature"].as_str().unwrap_or_default().to_string(),
                )),
                Some("input_json_delta") => out.push(StreamEvent::ToolCallDelta {
                    index,
                    arguments: delta["partial_json"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                }),
                _ => {}
            }
        }
        "message_delta" => {
            if let Some(u) = data.get("usage") {
                out.push(StreamEvent::Usage(usage(u)));
            }
            if let Some(reason) = data.pointer("/delta/stop_reason").and_then(Value::as_str) {
                out.push(StreamEvent::Done(match reason {
                    "end_turn" | "stop_sequence" | "pause_turn" => StopReason::EndTurn,
                    "tool_use" => StopReason::ToolUse,
                    "max_tokens" => StopReason::MaxTokens,
                    "refusal" => StopReason::Refusal,
                    other => StopReason::Other(other.to_string()),
                }));
            }
        }
        "error" => {
            let message = data
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("stream error")
                .to_string();
            let status = match data.pointer("/error/type").and_then(Value::as_str) {
                Some("overloaded_error") => 529,
                Some("rate_limit_error") => 429,
                Some("authentication_error") => 401,
                Some("invalid_request_error") => 400,
                _ => 500,
            };
            return Err(AgentError::provider(status, message));
        }
        _ => {}
    }
    Ok(())
}

fn usage(u: &Value) -> Usage {
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    Usage {
        input_tokens: n("input_tokens"),
        output_tokens: n("output_tokens"),
        cache_read_tokens: n("cache_read_input_tokens"),
        cache_write_tokens: n("cache_creation_input_tokens"),
    }
}

#[async_trait]
impl ModelClient for AnthropicClient {
    fn info(&self) -> &ModelInfo {
        &self.config.info
    }

    async fn stream(
        &self,
        request: ModelRequest,
    ) -> Result<BoxStream<'static, Result<StreamEvent>>> {
        let body = build_body(&self.config, &request);
        let mut req = self
            .http
            .post(self.endpoint())
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("Accept", "text/event-stream")
            .json(&body);
        if let Some(key) = self.config.api_key.as_deref().filter(|k| !k.is_empty()) {
            req = req.header("x-api-key", key);
        }
        for (k, v) in &self.config.extra_headers {
            req = req.header(k, v);
        }
        let response = req.send().await?;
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
                    Ok(sse) => match serde_json::from_str::<Value>(&sse.data) {
                        Ok(data) => {
                            let mut evs = Vec::new();
                            match event_to_stream(sse.event.as_deref(), &data, &mut evs) {
                                Ok(()) => out.extend(evs.into_iter().map(Ok)),
                                Err(e) => out.push(Err(e)),
                            }
                        }
                        Err(e) => out.push(Err(AgentError::Stream(format!("invalid event: {e}")))),
                    },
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

    fn config() -> AnthropicConfig {
        AnthropicConfig {
            base_url: "https://api.anthropic.com".into(),
            api_key: None,
            model: "claude-sonnet-4-5".into(),
            info: ModelInfo::lookup("claude-sonnet-4-5"),
            extra_headers: vec![],
        }
    }

    #[test]
    fn merges_tool_results_and_marks_cache() {
        let req = ModelRequest {
            system: "s".into(),
            messages: vec![
                Message::user_text("hi"),
                Message::Assistant {
                    text: "".into(),
                    reasoning: None,
                    tool_calls: vec![
                        ToolCall {
                            id: "a".into(),
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                        ToolCall {
                            id: "b".into(),
                            name: "read".into(),
                            arguments: "".into(),
                        },
                    ],
                },
                Message::tool_result("a", "read", "1", false),
                Message::tool_result("b", "read", "2", true),
            ],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "r".into(),
                parameters: json!({"type":"object"}),
            }],
            ..Default::default()
        };
        let body = build_body(&config(), &req);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[2]["content"].as_array().unwrap().len(), 2);
        assert_eq!(msgs[2]["content"][1]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["tools"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["system"][0]["text"], "s");
    }

    #[test]
    fn parses_stream_events() {
        let mut out = Vec::new();
        event_to_stream(
            Some("message_start"),
            &json!({"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":90}}}),
            &mut out,
        )
        .unwrap();
        event_to_stream(
            Some("content_block_start"),
            &json!({"index":1,"content_block":{"type":"tool_use","id":"t1","name":"grep"}}),
            &mut out,
        )
        .unwrap();
        event_to_stream(
            Some("content_block_delta"),
            &json!({"index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
            &mut out,
        )
        .unwrap();
        event_to_stream(
            Some("message_delta"),
            &json!({"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}),
            &mut out,
        )
        .unwrap();
        assert!(matches!(
            out[1],
            StreamEvent::ToolCallStart { index: 1, .. }
        ));
        assert_eq!(out.last(), Some(&StreamEvent::Done(StopReason::ToolUse)));
        let err = event_to_stream(
            Some("error"),
            &json!({"error":{"type":"overloaded_error","message":"busy"}}),
            &mut out,
        )
        .unwrap_err();
        assert!(err.is_retryable());
    }
}
