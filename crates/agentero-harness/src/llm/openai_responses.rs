//! OpenAI Responses API (`/v1/responses`) wire protocol.
//!
//! Supports GPT-5, Codex (`gpt-5-codex`, `codex-mini-latest`), o3 and o4-mini
//! models with native reasoning summaries, stateless multi-turn function calls
//! (`store: false`), and multimodal `input_image` blocks.

use super::openai_chat::{error_message, parse_retry_after_headers};
use super::sse::sse_stream;
use super::types::*;
use super::{ModelClient, ModelInfo};
use crate::error::{AgentError, Result};
use async_trait::async_trait;
use futures_util::stream::{BoxStream, StreamExt};
use serde_json::{json, Map, Value};
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct OpenAiResponsesConfig {
    /// Base URL, e.g. `https://api.openai.com/v1`.
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub info: ModelInfo,
    pub extra_headers: Vec<(String, String)>,
}

pub struct OpenAiResponsesClient {
    config: OpenAiResponsesConfig,
    http: reqwest::Client,
}

impl OpenAiResponsesClient {
    pub fn new(config: OpenAiResponsesConfig) -> Result<Self> {
        let http = agentero_core::http::streaming_client(Duration::from_secs(300))
            .map_err(|e| AgentError::Config(e.to_string()))?;
        Ok(Self { config, http })
    }

    fn endpoint(&self) -> String {
        let base = self.config.base_url.trim_end_matches('/');
        if base.ends_with("/v1") {
            format!("{base}/responses")
        } else {
            format!("{base}/v1/responses")
        }
    }
}

pub(crate) fn build_body(config: &OpenAiResponsesConfig, request: &ModelRequest) -> Value {
    let mut input: Vec<Value> = Vec::with_capacity(request.messages.len());
    for message in &request.messages {
        match message {
            Message::User { content } => {
                let parts: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        ContentPart::Text { text } => {
                            json!({"type": "input_text", "text": text})
                        }
                        ContentPart::Image { media_type, data } if config.info.supports_images => {
                            json!({
                                "type": "input_image",
                                "image_url": format!("data:{media_type};base64,{data}"),
                            })
                        }
                        ContentPart::Image { .. } => json!({
                            "type": "input_text",
                            "text": "[image omitted: the current model does not accept images]",
                        }),
                    })
                    .collect();
                input.push(json!({"role": "user", "content": parts}));
            }
            Message::Assistant {
                text, tool_calls, ..
            } => {
                if !text.is_empty() || tool_calls.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": text}],
                    }));
                }
                for call in tool_calls {
                    let args = if call.arguments.trim().is_empty() {
                        "{}"
                    } else {
                        call.arguments.as_str()
                    };
                    input.push(json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": args,
                    }));
                }
            }
            Message::ToolResult {
                call_id,
                name,
                content,
                images,
                ..
            } => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": content,
                }));
                if config.info.supports_images && !images.is_empty() {
                    let mut parts = vec![json!({
                        "type": "input_text",
                        "text": format!("[Rendered image output from tool `{name}` ({call_id})]"),
                    })];
                    for img in images {
                        if let ContentPart::Image { media_type, data } = img {
                            parts.push(json!({
                                "type": "input_image",
                                "image_url": format!("data:{media_type};base64,{data}"),
                            }));
                        }
                    }
                    input.push(json!({"role": "user", "content": parts}));
                }
            }
        }
    }

    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    body.insert("stream".into(), json!(true));
    body.insert("store".into(), json!(false));
    if !request.system.is_empty() {
        body.insert("instructions".into(), json!(request.system));
    }
    body.insert("input".into(), Value::Array(input));
    let max_out = request
        .max_output_tokens
        .unwrap_or(config.info.max_output_tokens)
        .min(config.info.max_output_tokens.max(1));
    body.insert("max_output_tokens".into(), json!(max_out));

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
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.parameters,
                        })
                    })
                    .collect(),
            ),
        );
        body.insert("tool_choice".into(), json!("auto"));
    }

    if let Some(effort) = request.reasoning.filter(|_| config.info.supports_reasoning) {
        body.insert(
            "reasoning".into(),
            json!({
                "effort": match effort {
                    ReasoningEffort::Low => "low",
                    ReasoningEffort::Medium => "medium",
                    ReasoningEffort::High => "high",
                },
                "summary": "auto",
            }),
        );
    } else if let Some(t) = request.temperature {
        body.insert("temperature".into(), json!(t));
    }
    Value::Object(body)
}

pub(crate) fn event_to_stream(
    event: Option<&str>,
    data: &Value,
    out: &mut Vec<StreamEvent>,
) -> Result<()> {
    let kind = event
        .or_else(|| data.get("type").and_then(Value::as_str))
        .unwrap_or("");
    match kind {
        "response.output_text.delta" => {
            if let Some(d) = data
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push(StreamEvent::TextDelta(d.to_string()));
            }
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
            if let Some(d) = data
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push(StreamEvent::ReasoningDelta(d.to_string()));
            }
        }
        "response.output_item.added" => {
            let index = data
                .get("output_index")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let item = &data["item"];
            if item.get("type").and_then(Value::as_str) == Some("function_call") {
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                out.push(StreamEvent::ToolCallStart { index, id, name });
                if let Some(args) = item
                    .get("arguments")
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
        "response.function_call_arguments.delta" => {
            let index = data
                .get("output_index")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            if let Some(d) = data
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push(StreamEvent::ToolCallDelta {
                    index,
                    arguments: d.to_string(),
                });
            }
        }
        "response.completed" | "response.incomplete" => {
            let resp = data.get("response").unwrap_or(data);
            if let Some(u) = resp.get("usage").filter(|v| v.is_object()) {
                let cached = u
                    .pointer("/input_tokens_details/cached_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                out.push(StreamEvent::Usage(Usage {
                    input_tokens: input.saturating_sub(cached),
                    output_tokens: output,
                    cache_read_tokens: cached,
                    cache_write_tokens: 0,
                }));
            }
            let has_tool = resp
                .get("output")
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    items
                        .iter()
                        .any(|i| i.get("type").and_then(Value::as_str) == Some("function_call"))
                });
            let stop = if has_tool {
                StopReason::ToolUse
            } else if resp.get("status").and_then(Value::as_str) == Some("incomplete") {
                match resp
                    .pointer("/incomplete_details/reason")
                    .and_then(Value::as_str)
                {
                    Some("max_output_tokens") => StopReason::MaxTokens,
                    Some("content_filter") => StopReason::Refusal,
                    _ => StopReason::EndTurn,
                }
            } else {
                StopReason::EndTurn
            };
            out.push(StreamEvent::Done(stop));
        }
        "response.failed" | "error" => {
            let message = data
                .pointer("/response/error/message")
                .or_else(|| data.pointer("/error/message"))
                .or_else(|| data.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("responses stream failed")
                .to_string();
            return Err(AgentError::provider(500, message));
        }
        _ => {}
    }
    Ok(())
}

#[async_trait]
impl ModelClient for OpenAiResponsesClient {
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
            .header("Accept", "text/event-stream")
            .json(&body);
        if let Some(key) = self.config.api_key.as_deref().filter(|k| !k.is_empty()) {
            req = req.bearer_auth(key);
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
                    Ok(sse) => {
                        let raw = sse.data.trim();
                        if !raw.is_empty() && raw != "[DONE]" {
                            match serde_json::from_str::<Value>(raw) {
                                Ok(data) => {
                                    let mut evs = Vec::new();
                                    match event_to_stream(sse.event.as_deref(), &data, &mut evs) {
                                        Ok(()) => out.extend(evs.into_iter().map(Ok)),
                                        Err(e) => out.push(Err(e)),
                                    }
                                }
                                Err(e) => out.push(Err(AgentError::Stream(format!(
                                    "invalid responses event: {e}"
                                )))),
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

    #[test]
    fn builds_responses_body_and_parses_stream() {
        let cfg = OpenAiResponsesConfig {
            base_url: "https://api.openai.com/v1".into(),
            api_key: Some("sk".into()),
            model: "gpt-5-codex".into(),
            info: ModelInfo::lookup("gpt-5"),
            extra_headers: vec![],
        };
        let req = ModelRequest {
            system: "Be brief.".into(),
            messages: vec![
                Message::user_text("Read a.md"),
                Message::Assistant {
                    text: String::new(),
                    reasoning: None,
                    tool_calls: vec![ToolCall {
                        id: "call_1".into(),
                        name: "read".into(),
                        arguments: r#"{"path":"a.md"}"#.into(),
                    }],
                },
                Message::tool_result("call_1", "read", "hello", false),
            ],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "Read file".into(),
                parameters: json!({"type": "object"}),
            }],
            reasoning: Some(ReasoningEffort::Medium),
            ..Default::default()
        };
        let body = build_body(&cfg, &req);
        assert_eq!(body["instructions"], "Be brief.");
        assert_eq!(body["store"], false);
        assert_eq!(body["tools"][0]["name"], "read");
        assert_eq!(body["input"][1]["type"], "function_call");
        assert_eq!(body["input"][2]["type"], "function_call_output");
        assert_eq!(body["reasoning"]["effort"], "medium");

        let mut evs = Vec::new();
        event_to_stream(
            Some("response.output_item.added"),
            &json!({"output_index": 0, "item": {"type": "function_call", "call_id": "c9", "name": "grep"}}),
            &mut evs,
        )
        .unwrap();
        event_to_stream(
            Some("response.function_call_arguments.delta"),
            &json!({"output_index": 0, "delta": "{\"pattern\":\"MAE\"}"}),
            &mut evs,
        )
        .unwrap();
        event_to_stream(
            Some("response.completed"),
            &json!({
                "response": {
                    "status": "completed",
                    "output": [{"type": "function_call", "call_id": "c9", "name": "grep"}],
                    "usage": {"input_tokens": 120, "output_tokens": 15, "input_tokens_details": {"cached_tokens": 20}}
                }
            }),
            &mut evs,
        )
        .unwrap();
        assert_eq!(evs.last(), Some(&StreamEvent::Done(StopReason::ToolUse)));
        assert!(evs.contains(&StreamEvent::Usage(Usage {
            input_tokens: 100,
            output_tokens: 15,
            cache_read_tokens: 20,
            cache_write_tokens: 0,
        })));
    }
}
