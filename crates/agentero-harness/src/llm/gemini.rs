//! Google Gemini (`streamGenerateContent?alt=sse`) native wire protocol.
//!
//! Supports Gemini 2.5 / 3 Pro & Flash with native thinking (`thought: true` +
//! `thoughtSignature` replay on tool calls), `functionDeclarations` with
//! OpenAPI schema sanitization, and multimodal `inlineData` images in both user
//! prompts and `functionResponse` turns.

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
pub struct GeminiConfig {
    /// Base URL, e.g. `https://generativelanguage.googleapis.com/v1beta`.
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub info: ModelInfo,
    pub extra_headers: Vec<(String, String)>,
}

pub struct GeminiClient {
    config: GeminiConfig,
    http: reqwest::Client,
}

impl GeminiClient {
    pub fn new(config: GeminiConfig) -> Result<Self> {
        let http = agentero_core::http::streaming_client(Duration::from_secs(300))
            .map_err(|e| AgentError::Config(e.to_string()))?;
        Ok(Self { config, http })
    }

    fn endpoint(&self) -> String {
        let base = self.config.base_url.trim_end_matches('/');
        let model = self
            .config
            .model
            .trim()
            .strip_prefix("models/")
            .unwrap_or(self.config.model.trim());
        format!("{base}/models/{model}:streamGenerateContent?alt=sse")
    }
}

fn thinking_budget(effort: ReasoningEffort) -> u32 {
    match effort {
        ReasoningEffort::Low => 2_048,
        ReasoningEffort::Medium => 8_192,
        ReasoningEffort::High => 24_576,
    }
}

/// Strip JSON Schema keywords rejected by Gemini's OpenAPI schema validator
/// (`additionalProperties`, `$schema`, `$id`, array `"type": ["T", "null"]`).
pub(crate) fn sanitize_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = Map::new();
            let mut nullable = false;
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "additionalProperties" | "$schema" | "$id" | "strict"
                ) {
                    continue;
                }
                if k == "type" {
                    if let Some(arr) = v.as_array() {
                        let non_null: Vec<&str> = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .filter(|t| *t != "null")
                            .collect();
                        if arr.iter().any(|t| t.as_str() == Some("null")) {
                            nullable = true;
                        }
                        if let Some(first) = non_null.first() {
                            out.insert("type".into(), json!(first));
                            continue;
                        }
                    }
                }
                out.insert(k.clone(), sanitize_schema(v));
            }
            if nullable {
                out.insert("nullable".into(), json!(true));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_schema).collect()),
        other => other.clone(),
    }
}

fn push_turn(contents: &mut Vec<Value>, role: &str, mut parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if let Some(last) = contents.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some(role) {
            if let Some(existing) = last.get_mut("parts").and_then(Value::as_array_mut) {
                existing.append(&mut parts);
                return;
            }
        }
    }
    contents.push(json!({ "role": role, "parts": parts }));
}

pub(crate) fn build_body(config: &GeminiConfig, request: &ModelRequest) -> Value {
    let mut contents: Vec<Value> = Vec::new();
    for message in &request.messages {
        match message {
            Message::User { content } => {
                let parts: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        ContentPart::Text { text } => json!({ "text": text }),
                        ContentPart::Image { media_type, data } if config.info.supports_images => {
                            json!({
                                "inlineData": {
                                    "mimeType": media_type,
                                    "data": data,
                                }
                            })
                        }
                        ContentPart::Image { .. } => json!({
                            "text": "[image omitted: the current model does not accept images]"
                        }),
                    })
                    .collect();
                push_turn(&mut contents, "user", parts);
            }
            Message::Assistant {
                text,
                reasoning,
                tool_calls,
            } => {
                let mut parts: Vec<Value> = Vec::new();
                let sig = reasoning
                    .as_ref()
                    .and_then(|r| r.signature.as_deref())
                    .filter(|s| !s.is_empty());
                if let Some(r) = reasoning.as_ref().filter(|r| !r.text.is_empty()) {
                    if let Some(s) = sig.filter(|_| tool_calls.is_empty()) {
                        parts.push(json!({
                            "thought": true,
                            "text": r.text,
                            "thoughtSignature": s,
                        }));
                    }
                }
                if !text.is_empty() {
                    parts.push(json!({ "text": text }));
                }
                for (idx, call) in tool_calls.iter().enumerate() {
                    let args = match call.parsed_arguments() {
                        Value::Object(m) => Value::Object(m),
                        _ => json!({}),
                    };
                    let mut fc_part = json!({
                        "functionCall": {
                            "name": call.name,
                            "args": args,
                        }
                    });
                    if idx == 0 {
                        if let Some(s) = sig {
                            fc_part["thoughtSignature"] = json!(s);
                        }
                    }
                    parts.push(fc_part);
                }
                if parts.is_empty() {
                    parts.push(json!({ "text": "(empty)" }));
                }
                push_turn(&mut contents, "model", parts);
            }
            Message::ToolResult {
                name,
                content,
                is_error,
                images,
                ..
            } => {
                let resp_obj = if *is_error {
                    json!({ "error": content })
                } else {
                    json!({ "output": content })
                };
                let mut parts = vec![json!({
                    "functionResponse": {
                        "name": name,
                        "response": resp_obj,
                    }
                })];
                if config.info.supports_images {
                    for img in images {
                        if let ContentPart::Image { media_type, data } = img {
                            parts.push(json!({
                                "inlineData": {
                                    "mimeType": media_type,
                                    "data": data,
                                }
                            }));
                        }
                    }
                }
                push_turn(&mut contents, "user", parts);
            }
        }
    }

    let mut body = Map::new();
    if !request.system.is_empty() {
        body.insert(
            "systemInstruction".into(),
            json!({ "parts": [{ "text": request.system }] }),
        );
    }
    body.insert("contents".into(), Value::Array(contents));
    if !request.tools.is_empty() {
        let decls: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "parameters": sanitize_schema(&t.parameters),
                })
            })
            .collect();
        body.insert("tools".into(), json!([{ "functionDeclarations": decls }]));
    }

    let mut gen_cfg = Map::new();
    let max_out = request
        .max_output_tokens
        .unwrap_or(config.info.max_output_tokens)
        .min(config.info.max_output_tokens.max(1));
    gen_cfg.insert("maxOutputTokens".into(), json!(max_out));
    if let Some(t) = request.temperature {
        gen_cfg.insert("temperature".into(), json!(t));
    }
    if let Some(effort) = request.reasoning.filter(|_| config.info.supports_reasoning) {
        gen_cfg.insert(
            "thinkingConfig".into(),
            json!({
                "includeThoughts": true,
                "thinkingBudget": thinking_budget(effort).min(max_out.saturating_sub(512).max(1024)),
            }),
        );
    }
    body.insert("generationConfig".into(), Value::Object(gen_cfg));
    Value::Object(body)
}

#[derive(Default)]
pub(crate) struct GeminiStreamState {
    next_tool_index: usize,
    saw_tool_call: bool,
    emitted_done: bool,
}

impl GeminiStreamState {
    pub fn push_chunk(&mut self, chunk: &Value, out: &mut Vec<StreamEvent>) -> Result<()> {
        if let Some(err) = chunk.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Gemini stream error")
                .to_string();
            let status = err
                .get("code")
                .and_then(Value::as_u64)
                .and_then(|c| u16::try_from(c).ok())
                .unwrap_or(500);
            return Err(AgentError::provider(status, msg));
        }

        if let Some(u) = chunk.get("usageMetadata").filter(|v| v.is_object()) {
            let prompt = u
                .get("promptTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cached = u
                .get("cachedContentTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let candidates = u
                .get("candidatesTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let thoughts = u
                .get("thoughtsTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            out.push(StreamEvent::Usage(Usage {
                input_tokens: prompt.saturating_sub(cached),
                output_tokens: candidates + thoughts,
                cache_read_tokens: cached,
                cache_write_tokens: 0,
            }));
        }

        let Some(candidate) = chunk.pointer("/candidates/0") else {
            return Ok(());
        };
        if let Some(parts) = candidate
            .pointer("/content/parts")
            .and_then(Value::as_array)
        {
            for part in parts {
                if let Some(sig) = part
                    .get("thoughtSignature")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    out.push(StreamEvent::ReasoningSignature(sig.to_string()));
                }
                if part.get("thought").and_then(Value::as_bool) == Some(true) {
                    if let Some(t) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        out.push(StreamEvent::ReasoningDelta(t.to_string()));
                    }
                    continue;
                }
                if let Some(fc) = part.get("functionCall") {
                    let index = self.next_tool_index;
                    self.next_tool_index += 1;
                    self.saw_tool_call = true;
                    let id = fc
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("gemini_call_{}", index + 1));
                    let name = fc
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let args = fc
                        .get("args")
                        .map(|a| serde_json::to_string(a).unwrap_or_else(|_| "{}".into()))
                        .unwrap_or_else(|| "{}".into());
                    out.push(StreamEvent::ToolCallStart { index, id, name });
                    out.push(StreamEvent::ToolCallDelta {
                        index,
                        arguments: args,
                    });
                    continue;
                }
                if let Some(t) = part
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    out.push(StreamEvent::TextDelta(t.to_string()));
                }
            }
        }

        if let Some(reason) = candidate.get("finishReason").and_then(Value::as_str) {
            if !self.emitted_done {
                self.emitted_done = true;
                let stop = if self.saw_tool_call {
                    StopReason::ToolUse
                } else {
                    match reason {
                        "STOP" => StopReason::EndTurn,
                        "MAX_TOKENS" => StopReason::MaxTokens,
                        "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "SPII" => {
                            StopReason::Refusal
                        }
                        "MALFORMED_FUNCTION_CALL" => StopReason::Other(reason.to_string()),
                        other => StopReason::Other(other.to_string()),
                    }
                };
                out.push(StreamEvent::Done(stop));
            }
        }
        Ok(())
    }
}

#[async_trait]
impl ModelClient for GeminiClient {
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
            req = req.header("x-goog-api-key", key);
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
            .scan(GeminiStreamState::default(), |state, item| {
                let mut out: Vec<Result<StreamEvent>> = Vec::new();
                match item {
                    Err(e) => out.push(Err(e)),
                    Ok(sse) => {
                        let raw = sse.data.trim();
                        if !raw.is_empty() && raw != "[DONE]" {
                            match serde_json::from_str::<Value>(raw) {
                                Ok(chunk) => {
                                    let mut evs = Vec::new();
                                    match state.push_chunk(&chunk, &mut evs) {
                                        Ok(()) => out.extend(evs.into_iter().map(Ok)),
                                        Err(e) => out.push(Err(e)),
                                    }
                                }
                                Err(e) => out.push(Err(AgentError::Stream(format!(
                                    "invalid Gemini SSE chunk: {e}"
                                )))),
                            }
                        }
                    }
                }
                futures_util::future::ready(Some(futures_util::stream::iter(out)))
            })
            .flatten()
            .boxed();
        Ok(events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_tool_schemas_merges_turns_and_parses_thoughts() {
        let cfg = GeminiConfig {
            base_url: "https://generativelanguage.googleapis.com/v1beta".into(),
            api_key: Some("gk".into()),
            model: "gemini-2.5-pro".into(),
            info: ModelInfo::lookup("gemini-2.5-pro"),
            extra_headers: vec![],
        };
        let req = ModelRequest {
            system: "Ground every claim.".into(),
            messages: vec![
                Message::user_text("Compare papers"),
                Message::Assistant {
                    text: String::new(),
                    reasoning: Some(Reasoning {
                        text: "Checking catalog".into(),
                        signature: Some("sig_abc".into()),
                    }),
                    tool_calls: vec![
                        ToolCall {
                            id: "g1".into(),
                            name: "paper_list".into(),
                            arguments: "{}".into(),
                        },
                        ToolCall {
                            id: "g2".into(),
                            name: "evidence_search".into(),
                            arguments: r#"{"query":"MAE"}"#.into(),
                        },
                    ],
                },
                Message::tool_result("g1", "paper_list", "[]", false),
                Message::tool_result("g2", "evidence_search", "[]", false),
            ],
            tools: vec![ToolSpec {
                name: "paper_list".into(),
                description: "List papers".into(),
                parameters: json!({
                    "$schema": "http://json-schema.org/draft-07/schema#",
                    "type": "object",
                    "properties": {
                        "tag": { "type": ["string", "null"] }
                    },
                    "additionalProperties": false
                }),
            }],
            reasoning: Some(ReasoningEffort::High),
            ..Default::default()
        };
        let body = build_body(&cfg, &req);
        let params = &body["tools"][0]["functionDeclarations"][0]["parameters"];
        assert!(params.get("additionalProperties").is_none());
        assert!(params.get("$schema").is_none());
        assert_eq!(params["properties"]["tag"]["type"], "string");
        assert_eq!(params["properties"]["tag"]["nullable"], true);

        // Two consecutive ToolResults collapse into one `user` turn.
        let contents = body["contents"].as_array().unwrap();
        assert_eq!(contents.len(), 3);
        assert_eq!(contents[2]["role"], "user");
        assert_eq!(contents[2]["parts"].as_array().unwrap().len(), 2);
        // `thoughtSignature` replayed on first functionCall.
        assert_eq!(contents[1]["parts"][0]["thoughtSignature"], "sig_abc");

        let mut st = GeminiStreamState::default();
        let mut evs = Vec::new();
        st.push_chunk(
            &json!({
                "candidates": [{
                    "content": {
                        "parts": [
                            {"thought": true, "text": "Thinking..."},
                            {"functionCall": {"name": "paper_list", "args": {}}, "thoughtSignature": "sig_xyz"}
                        ]
                    },
                    "finishReason": "STOP"
                }],
                "usageMetadata": {
                    "promptTokenCount": 50,
                    "cachedContentTokenCount": 10,
                    "candidatesTokenCount": 8,
                    "thoughtsTokenCount": 12
                }
            }),
            &mut evs,
        )
        .unwrap();
        assert!(evs.contains(&StreamEvent::ReasoningDelta("Thinking...".into())));
        assert!(evs.contains(&StreamEvent::ReasoningSignature("sig_xyz".into())));
        assert_eq!(evs.last(), Some(&StreamEvent::Done(StopReason::ToolUse)));
        assert!(evs.contains(&StreamEvent::Usage(Usage {
            input_tokens: 40,
            output_tokens: 20,
            cache_read_tokens: 10,
            cache_write_tokens: 0,
        })));
    }
}
