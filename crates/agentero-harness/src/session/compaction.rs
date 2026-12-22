//! Context compaction: when the conversation approaches the model's context
//! window, older turns are summarized by the model and replaced (in the
//! model context only) by that summary.

use crate::error::Result;
use crate::llm::{ContentPart, Message, ModelClient, ModelInfo, ModelRequest, StreamEvent};
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;

/// Recent conversation kept verbatim after a compaction (~20k tokens).
pub const KEEP_RECENT_CHARS: usize = 80_000;
const MAX_TOOL_RESULT_IN_SUMMARY: usize = 2_000;

const SUMMARY_PROMPT: &str = "You are compacting a conversation between a user and a research agent so the agent can continue the work with less context. Write a dense, factual summary that preserves:\n\
1. The user's goals, constraints and preferences (verbatim where they are instructions).\n\
2. Key findings, decisions and conclusions so far, preserving exact `agentero://cite/…` URIs, sources and file paths verbatim (never shorten or alter a citation URI).\n\
3. Files created or modified and what changed.\n\
4. Open questions, errors encountered and how they were resolved.\n\
5. The current task state and the immediate next steps.\n\
Use short headed sections and bullet points. Do not invent anything. Write in the language the user writes in.";

pub fn wrap_summary(summary: &str) -> String {
    format!(
        "<conversation_summary>\nEarlier parts of this conversation were compacted. Summary:\n\n{}\n</conversation_summary>",
        summary.trim()
    )
}

/// Token threshold above which a compaction should run before the next call.
pub fn threshold(info: &ModelInfo) -> u64 {
    let window = info.context_window as u64;
    let reserve = (info.max_output_tokens as u64).min(32_000) + 8_000;
    window.saturating_sub(reserve).max(window / 2)
}

/// Pick the index of the first message to keep verbatim. Returns `None` when
/// there is nothing worth summarizing. The cut always lands on a user
/// message so tool calls and their results are never split.
pub fn choose_cut(context: &[(Option<String>, Message)], keep_chars: usize) -> Option<usize> {
    let mut acc = 0usize;
    let mut cut = context.len();
    for (i, (_, m)) in context.iter().enumerate().rev() {
        acc += m.approx_chars();
        cut = i;
        if acc >= keep_chars {
            break;
        }
    }
    // Advance to a user message with an id (never the synthetic summary).
    let pos = (cut..context.len())
        .find(|&i| context[i].0.is_some() && matches!(context[i].1, Message::User { .. }))?;
    (pos > 0).then_some(pos)
}

/// Render messages as plain text for the summarizer.
pub fn render_transcript(messages: &[Message]) -> String {
    let mut out = String::new();
    for m in messages {
        match m {
            Message::User { content } => {
                out.push_str("[user]\n");
                for p in content {
                    match p {
                        ContentPart::Text { text } => out.push_str(text),
                        ContentPart::Image { .. } => out.push_str("[image]"),
                    }
                    out.push('\n');
                }
            }
            Message::Assistant {
                text, tool_calls, ..
            } => {
                if !text.is_empty() {
                    out.push_str("[assistant]\n");
                    out.push_str(text);
                    out.push('\n');
                }
                for c in tool_calls {
                    let args: String = c.arguments.chars().take(500).collect();
                    out.push_str(&format!("[tool call {}] {args}\n", c.name));
                }
            }
            Message::ToolResult {
                name,
                content,
                is_error,
                ..
            } => {
                let body = crate::tools::truncate_middle(content, MAX_TOOL_RESULT_IN_SUMMARY);
                let tag = if *is_error {
                    "tool error"
                } else {
                    "tool result"
                };
                out.push_str(&format!("[{tag} {name}]\n{body}\n"));
            }
        }
        out.push('\n');
    }
    out
}

/// Ask the model for a summary of `messages`.
pub async fn summarize(
    model: &dyn ModelClient,
    messages: &[Message],
    cancel: &CancellationToken,
) -> Result<String> {
    summarize_with_focus(model, messages, None, cancel).await
}

/// Ask the model for a summary of `messages` with optional user focus guidance
/// (from `/compact <focus>`).
pub async fn summarize_with_focus(
    model: &dyn ModelClient,
    messages: &[Message],
    focus: Option<&str>,
    cancel: &CancellationToken,
) -> Result<String> {
    let transcript = render_transcript(messages);
    let extra = match focus.map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) => format!("\n\nAdditional user focus for this summary: {f}"),
        None => String::new(),
    };
    let request = ModelRequest {
        system: SUMMARY_PROMPT.to_string(),
        messages: vec![Message::user_text(format!(
            "<transcript>\n{transcript}\n</transcript>{extra}\n\nWrite the summary now."
        ))],
        tools: Vec::new(),
        max_output_tokens: Some(model.info().max_output_tokens.min(8_192)),
        temperature: None,
        reasoning: None,
    };
    let mut stream = model.stream(request).await?;
    let mut text = String::new();
    loop {
        tokio::select! {
            next = stream.next() => match next {
                Some(Ok(StreamEvent::TextDelta(d))) => text.push_str(&d),
                Some(Ok(StreamEvent::Done(_))) | None => break,
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(e),
            },
            () = cancel.cancelled() => return Err(crate::error::AgentError::Cancelled),
        }
    }
    if text.trim().is_empty() {
        return Ok(text);
    }
    Ok(append_missing_citations(text, messages))
}

/// Keep observed `agentero://cite/…` URIs available to the model after
/// compaction even when the free-form summary omitted them.
fn append_missing_citations(mut summary: String, older: &[Message]) -> String {
    use crate::agent::citations::{extract_prose_citations, scan_raw};
    const MAX_PRESERVED: usize = 32;

    let mut observed: Vec<String> = Vec::new();
    let push_unique = |uri: String, list: &mut Vec<String>| {
        if !list.contains(&uri) {
            list.push(uri);
        }
    };
    for msg in older {
        match msg {
            Message::User { content } => {
                for part in content {
                    if let ContentPart::Text { text } = part {
                        for uri in scan_raw(text) {
                            push_unique(uri, &mut observed);
                        }
                    }
                }
            }
            Message::ToolResult { content, .. } => {
                for uri in scan_raw(content) {
                    push_unique(uri, &mut observed);
                }
            }
            Message::Assistant { .. } => {}
        }
    }
    if observed.is_empty() {
        return summary;
    }

    // Prioritize verified URIs the assistant actually cited, then recent tool-result URIs.
    let mut keep: Vec<String> = Vec::new();
    for msg in older {
        if let Message::Assistant { text, .. } = msg {
            for uri in extract_prose_citations(text) {
                if observed.contains(&uri) {
                    push_unique(uri, &mut keep);
                }
            }
        }
    }
    for uri in observed.into_iter().rev() {
        if keep.len() >= MAX_PRESERVED {
            break;
        }
        push_unique(uri, &mut keep);
    }

    let missing: Vec<String> = keep
        .into_iter()
        .take(MAX_PRESERVED)
        .filter(|uri| !summary.contains(uri.as_str()))
        .collect();
    if !missing.is_empty() {
        summary.push_str("\n\n## Preserved Evidence Citations\n");
        for uri in missing {
            summary.push_str("- ");
            summary.push_str(&uri);
            summary.push('\n');
        }
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(n: usize, size: usize) -> Vec<(Option<String>, Message)> {
        (0..n)
            .map(|i| {
                let m = if i % 2 == 0 {
                    Message::user_text("u".repeat(size))
                } else {
                    Message::assistant_text("a".repeat(size))
                };
                (Some(format!("m{i}")), m)
            })
            .collect()
    }

    #[test]
    fn cut_lands_on_user_message() {
        let c = ctx(10, 100);
        let cut = choose_cut(&c, 250).unwrap();
        assert!(matches!(c[cut].1, Message::User { .. }));
        assert!(cut > 0 && cut < 10);
    }

    #[test]
    fn nothing_to_cut_when_small() {
        assert_eq!(choose_cut(&ctx(4, 10), 10_000), None);
    }

    #[test]
    fn threshold_reserves_output_room() {
        let info = ModelInfo::lookup("claude-sonnet-4-5");
        assert!(threshold(&info) < info.context_window as u64);
    }

    #[test]
    fn preserves_observed_citations_omitted_by_summary() {
        let older = vec![
            Message::user_text("Check MAE"),
            Message::tool_result(
                "c1",
                "evidence_search",
                r#"{"cite":"agentero://cite/v1/mae_p4"}"#,
                false,
            ),
            Message::assistant_text("MAE masks 75% [p. 4](agentero://cite/v1/mae_p4)."),
        ];
        let out = append_missing_citations("Short summary.".into(), &older);
        assert!(out.contains("agentero://cite/v1/mae_p4"));
    }
}
