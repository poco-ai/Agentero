//! Zero-LLM Structured Research Receipt generator.
//!
//! Extracts an auditable provenance receipt directly from a persisted
//! [`Session`] transcript: user research questions, verified `agentero://cite/…`
//! sources (excluding any fabricated URIs), modified files, and a complete tool
//! execution audit with `tool_invoke` calls unwrapped to their real target tools.

use crate::agent::citations::{
    extract_prose_citations, is_synthetic_prompt, scan_raw, KnownCitations,
};
use crate::llm::{ContentPart, Message, ToolCall};
use crate::session::Session;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// Structured provenance summary extracted from an Agentero research session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResearchReceipt {
    pub session_id: String,
    pub title: String,
    pub generated_at: String,
    pub verified_citations: Vec<String>,
    pub tools_invoked: BTreeMap<String, usize>,
    pub files_touched: Vec<String>,
    pub turn_count: usize,
    pub user_questions: Vec<String>,
}

/// Extract a zero-LLM [`ResearchReceipt`] from `session.transcript()`.
pub fn extract_receipt(session: &Session) -> ResearchReceipt {
    let transcript = session.transcript();
    let known = KnownCitations::from_session(session);

    // Separate genuinely observed evidence URIs (tool results + non-synthetic
    // user messages) from URIs that only appeared inside synthetic
    // `<citation_verification>` correction prompts.
    let mut genuine_observed: HashSet<String> = HashSet::new();
    let mut synthetic_rejected: HashSet<String> = HashSet::new();
    for msg in &transcript {
        match msg {
            Message::User { content } => {
                let raw = join_user_text(content);
                if is_synthetic_prompt(&raw) {
                    for uri in scan_raw(&raw) {
                        synthetic_rejected.insert(strip_excerpt(&uri).to_string());
                        synthetic_rejected.insert(uri);
                    }
                } else {
                    for uri in scan_raw(&raw) {
                        genuine_observed.insert(strip_excerpt(&uri).to_string());
                        genuine_observed.insert(uri);
                    }
                }
            }
            Message::ToolResult { content, .. } => {
                for uri in scan_raw(content) {
                    genuine_observed.insert(strip_excerpt(&uri).to_string());
                    genuine_observed.insert(uri);
                }
            }
            Message::Assistant { .. } => {}
        }
    }

    let is_valid_citation = |uri: &str| -> bool {
        if !known.is_verified(uri) {
            return false;
        }
        if synthetic_rejected.contains(uri) && !genuine_observed.contains(uri) {
            return false;
        }
        true
    };

    let mut verified_citations: Vec<String> = Vec::new();
    let mut seen_citations: HashSet<String> = HashSet::new();
    let mut tools_invoked: BTreeMap<String, usize> = BTreeMap::new();
    let mut files_touched: Vec<String> = Vec::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut seen_call_ids: HashSet<String> = HashSet::new();
    let mut failed_call_ids: HashSet<String> = HashSet::new();
    let mut turn_count = 0usize;
    let mut user_questions: Vec<String> = Vec::new();

    // Pre-scan failed tool results so rejected/denied/errored `write`/`edit`
    // attempts are never falsely listed under `## Files Modified`.
    for msg in &transcript {
        if let Message::ToolResult {
            call_id,
            is_error: true,
            ..
        } = msg
        {
            if !call_id.is_empty() {
                failed_call_ids.insert(call_id.clone());
            }
        }
    }

    // Pass 1: user questions, tool invocations, files touched, and verified
    // citations explicitly cited in assistant prose (in order of appearance).
    for msg in &transcript {
        match msg {
            Message::User { content } => {
                let raw = join_user_text(content);
                if is_synthetic_prompt(&raw) {
                    continue;
                }
                turn_count += 1;
                if let Some(question) = clean_user_question(&raw) {
                    user_questions.push(question);
                }
            }
            Message::Assistant {
                text, tool_calls, ..
            } => {
                for uri in extract_prose_citations(text) {
                    if is_valid_citation(&uri) && seen_citations.insert(uri.clone()) {
                        verified_citations.push(uri);
                    }
                }
                for call in tool_calls {
                    if !call.id.is_empty() {
                        seen_call_ids.insert(call.id.clone());
                    }
                    let (tool_name, args) = unwrap_tool_call(call);
                    *tools_invoked.entry(tool_name.clone()).or_insert(0) += 1;
                    let call_failed =
                        !call.id.is_empty() && failed_call_ids.contains(call.id.as_str());
                    if !call_failed && matches!(tool_name.as_str(), "write" | "edit") {
                        if let Some(path) = args
                            .get("path")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            if seen_files.insert(path.to_string()) {
                                files_touched.push(path.to_string());
                            }
                        }
                    }
                }
            }
            Message::ToolResult { call_id, name, .. } => {
                if !call_id.is_empty() && seen_call_ids.contains(call_id.as_str()) {
                    continue;
                }
                if !name.is_empty() && name != "tool_invoke" {
                    *tools_invoked.entry(name.clone()).or_insert(0) += 1;
                }
            }
        }
    }

    // Pass 2: append any remaining verified citations observed in tool results
    // or non-synthetic user turns (preserving discovery order, deduplicated).
    for msg in &transcript {
        match msg {
            Message::ToolResult { content, .. } => {
                for uri in scan_raw(content) {
                    if is_valid_citation(&uri) && seen_citations.insert(uri.clone()) {
                        verified_citations.push(uri);
                    }
                }
            }
            Message::User { content } => {
                let raw = join_user_text(content);
                if is_synthetic_prompt(&raw) {
                    continue;
                }
                for uri in scan_raw(&raw) {
                    if is_valid_citation(&uri) && seen_citations.insert(uri.clone()) {
                        verified_citations.push(uri);
                    }
                }
            }
            Message::Assistant { .. } => {}
        }
    }

    let title = session
        .title()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| user_questions.first().cloned())
        .unwrap_or_else(|| format!("Session {}", session.id));

    let generated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    ResearchReceipt {
        session_id: session.id.clone(),
        title,
        generated_at,
        verified_citations,
        tools_invoked,
        files_touched,
        turn_count,
        user_questions,
    }
}

/// Render a [`ResearchReceipt`] into an academic-grade Markdown document with
/// YAML frontmatter.
pub fn render_receipt_markdown(receipt: &ResearchReceipt) -> String {
    let date = receipt
        .generated_at
        .split('T')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(receipt.generated_at.as_str());
    let total_tool_calls: usize = receipt.tools_invoked.values().sum();

    let mut out = String::new();
    out.push_str("---\n");
    out.push_str("type: research-receipt\n");
    out.push_str(&format!(
        "session_id: {}\n",
        yaml_scalar(&receipt.session_id)
    ));
    out.push_str(&format!("title: {}\n", yaml_quoted(&receipt.title)));
    out.push_str(&format!("date: {date}\n"));
    out.push_str(&format!(
        "generated_at: {}\n",
        yaml_quoted(&receipt.generated_at)
    ));
    out.push_str(&format!("turns: {}\n", receipt.turn_count));
    out.push_str(&format!(
        "verified_citations: {}\n",
        receipt.verified_citations.len()
    ));
    out.push_str(&format!(
        "files_modified: {}\n",
        receipt.files_touched.len()
    ));
    out.push_str("---\n\n");

    let heading_title = receipt.title.replace(['\r', '\n'], " ").trim().to_string();
    out.push_str(&format!("# Research Receipt: {heading_title}\n\n"));
    out.push_str(&format!(
        "> Provenance audit for Agentero session `{}` generated at `{}` ({} user turn(s), {} tool invocation(s), {} verified citation(s)).\n\n",
        receipt.session_id,
        receipt.generated_at,
        receipt.turn_count,
        total_tool_calls,
        receipt.verified_citations.len()
    ));

    out.push_str("## Research Questions\n\n");
    if receipt.user_questions.is_empty() {
        out.push_str("_No user questions recorded._\n\n");
    } else {
        for (idx, q) in receipt.user_questions.iter().enumerate() {
            out.push_str(&format!("{}. {}\n", idx + 1, q));
        }
        out.push('\n');
    }

    out.push_str("## Verified Sources & Citations\n\n");
    if receipt.verified_citations.is_empty() {
        out.push_str("_No verified Agentero citations were observed in this session._\n\n");
    } else {
        for (idx, uri) in receipt.verified_citations.iter().enumerate() {
            out.push_str(&format!(
                "{}. [Source {}]({uri}) (`{uri}`)\n",
                idx + 1,
                idx + 1
            ));
        }
        out.push('\n');
    }

    out.push_str("## Files Modified\n\n");
    if receipt.files_touched.is_empty() {
        out.push_str("_No workspace files were modified via `write`/`edit` tools._\n\n");
    } else {
        for path in &receipt.files_touched {
            out.push_str(&format!("- `{path}`\n"));
        }
        out.push('\n');
    }

    out.push_str("## Tool Execution Audit\n\n");
    if receipt.tools_invoked.is_empty() {
        out.push_str("_No tools were invoked in this session._\n");
    } else {
        out.push_str("| Tool | Invocations |\n");
        out.push_str("| --- | ---: |\n");
        for (tool, count) in &receipt.tools_invoked {
            out.push_str(&format!("| `{tool}` | {count} |\n"));
        }
    }

    out
}

/// Atomically write pre-rendered Markdown receipt bytes to `target_path`.
pub fn write_receipt_markdown(markdown: &str, target_path: &Path) -> std::io::Result<PathBuf> {
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    agentero_core::fs::atomic_write(target_path, markdown.as_bytes())?;
    Ok(target_path.to_path_buf())
}

/// Generate and atomically write a Markdown Research Receipt to `target_path`.
pub fn write_receipt(session: &Session, target_path: &Path) -> std::io::Result<PathBuf> {
    let receipt = extract_receipt(session);
    let markdown = render_receipt_markdown(&receipt);
    write_receipt_markdown(&markdown, target_path)
}

fn unwrap_tool_call(call: &ToolCall) -> (String, Value) {
    let parsed = call.parsed_arguments();
    if call.name == "tool_invoke" {
        if let Some(obj) = parsed.as_object() {
            if let Some(target) = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let inner_args = obj
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| Value::Object(Default::default()));
                return (target.to_string(), inner_args);
            }
        }
    }
    (call.name.clone(), parsed)
}

fn join_user_text(parts: &[ContentPart]) -> String {
    parts
        .iter()
        .filter_map(|p| match p {
            ContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn strip_xml_blocks(text: &str, open_prefix: &str, close_tag: &str) -> String {
    let mut out = text.to_string();
    let open_lower = open_prefix.to_ascii_lowercase();
    let close_lower = close_tag.to_ascii_lowercase();
    loop {
        let lower = out.to_ascii_lowercase();
        let Some(start) = lower.find(&open_lower) else {
            break;
        };
        let end = lower[start..]
            .find(&close_lower)
            .map(|rel| start + rel + close_lower.len())
            .unwrap_or(out.len());
        out.replace_range(start..end, "");
    }
    out
}

fn strip_turn_footer(text: &str) -> String {
    let stripped = strip_xml_blocks(text, "<agentero_turn>", "</agentero_turn>");
    let stripped = strip_xml_blocks(&stripped, "<attached_file", "</attached_file>");
    stripped.trim().to_string()
}

fn clean_user_question(raw: &str) -> Option<String> {
    if is_synthetic_prompt(raw) {
        return None;
    }
    let without_footer = strip_turn_footer(raw);
    let unwrapped = without_footer
        .rfind("User request:\n")
        .map(|pos| without_footer[pos + "User request:\n".len()..].trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(without_footer.as_str());
    let body = if let Some(after_skill) = unwrapped
        .find("<skill ")
        .and_then(|start| unwrapped[start..].rfind("</skill>").map(|rel| start + rel))
        .map(|idx| unwrapped[idx + "</skill>".len()..].trim())
        .filter(|s| !s.is_empty())
    {
        after_skill
    } else {
        unwrapped
    };
    let collapsed = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    const MAX_QUESTION_CHARS: usize = 240;
    if collapsed.chars().count() > MAX_QUESTION_CHARS {
        let mut truncated: String = collapsed.chars().take(MAX_QUESTION_CHARS).collect();
        truncated.push('…');
        Some(truncated)
    } else {
        Some(collapsed)
    }
}

fn strip_excerpt(uri: &str) -> &str {
    uri.split_once("#excerpt=").map_or(uri, |(base, _)| base)
}

fn yaml_scalar(raw: &str) -> String {
    if !raw.is_empty()
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        raw.to_string()
    } else {
        yaml_quoted(raw)
    }
}

fn yaml_quoted(raw: &str) -> String {
    let escaped = raw
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\r', "")
        .replace('\n', " ");
    format!("\"{escaped}\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::citations::{continuation_prompt, verification_prompt};
    use crate::session::SessionStore;

    #[test]
    fn extracts_receipt_unwrapping_tool_invoke_and_excluding_fabricated_citations() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut session = store.create(dir.path(), None).unwrap();
        session.set_title("MAE Ablation Study").unwrap();

        session
            .push_message(Message::user_text(
                "Compare MAE and ViT on ImageNet.\n<agentero_turn>{\"turn\":1}</agentero_turn>",
            ))
            .unwrap();

        session
            .push_message(Message::Assistant {
                text: String::new(),
                reasoning: None,
                tool_calls: vec![
                    ToolCall {
                        id: "c1".into(),
                        name: "evidence_search".into(),
                        arguments: r#"{"query":"MAE ImageNet"}"#.into(),
                    },
                    ToolCall {
                        id: "c2".into(),
                        name: "tool_invoke".into(),
                        arguments: r#"{"name":"paper_get","arguments":{"paper_id":"he2022"}}"#
                            .into(),
                    },
                    ToolCall {
                        id: "c3".into(),
                        name: "write".into(),
                        arguments: r##"{"path":"notes/summary.md","content":"# MAE"}"##.into(),
                    },
                    ToolCall {
                        id: "c4".into(),
                        name: "edit".into(),
                        arguments:
                            r##"{"path":"notes/summary.md","old_string":"# MAE","new_string":"# MAE Notes"}"##
                                .into(),
                    },
                    ToolCall {
                        id: "c5".into(),
                        name: "tool_invoke".into(),
                        arguments:
                            r#"{"name":"edit","arguments":{"path":"paper/method.tex","old_string":"a","new_string":"b"}}"#
                                .into(),
                    },
                ],
            })
            .unwrap();

        session
            .push_message(Message::tool_result(
                "c1",
                "evidence_search",
                r#"{"items":[{"cite":"agentero://cite/v1/he2022_p4#excerpt=e1"},{"cite":"agentero://cite/v1/vit_p2#excerpt=e2"}]}"#,
                false,
            ))
            .unwrap();
        session
            .push_message(Message::tool_result("c2", "tool_invoke", "ok", false))
            .unwrap();
        session
            .push_message(Message::tool_result(
                "c3",
                "write",
                "Created notes/summary.md",
                false,
            ))
            .unwrap();
        session
            .push_message(Message::tool_result(
                "c4",
                "edit",
                "Edited notes/summary.md",
                false,
            ))
            .unwrap();
        session
            .push_message(Message::tool_result(
                "c5",
                "tool_invoke",
                "Edited paper/method.tex",
                false,
            ))
            .unwrap();

        // Assistant cites one real URI and one fabricated URI.
        session
            .push_message(Message::assistant_text(
                "MAE reaches 87.8% [p. 4](agentero://cite/v1/he2022_p4#excerpt=e1) \
                 and fabricated [p. 9](agentero://cite/v1/fabricated_xyz#excerpt=bad).",
            ))
            .unwrap();

        // Synthetic harness prompts must be excluded from questions & turn_count,
        // and fabricated URIs echoed inside `<citation_verification>` must stay excluded.
        session
            .push_message(Message::user_text(verification_prompt(&[
                "agentero://cite/v1/fabricated_xyz#excerpt=bad".into(),
            ])))
            .unwrap();
        session
            .push_message(Message::user_text(continuation_prompt()))
            .unwrap();
        session
            .push_message(Message::assistant_text(
                "Verified: MAE reaches 87.8% [p. 4](agentero://cite/v1/he2022_p4#excerpt=e1).",
            ))
            .unwrap();
        session
            .push_message(Message::user_text("Draft the ablation table."))
            .unwrap();

        let receipt = extract_receipt(&session);
        assert_eq!(receipt.session_id, session.id);
        assert_eq!(receipt.title, "MAE Ablation Study");
        assert_eq!(receipt.turn_count, 2);
        assert_eq!(
            receipt.user_questions,
            vec![
                "Compare MAE and ViT on ImageNet.".to_string(),
                "Draft the ablation table.".to_string(),
            ]
        );
        assert_eq!(
            receipt.verified_citations,
            vec![
                "agentero://cite/v1/he2022_p4#excerpt=e1".to_string(),
                "agentero://cite/v1/vit_p2#excerpt=e2".to_string(),
            ]
        );
        assert!(!receipt
            .verified_citations
            .iter()
            .any(|u| u.contains("fabricated_xyz")));
        assert_eq!(receipt.tools_invoked.get("evidence_search"), Some(&1));
        assert_eq!(receipt.tools_invoked.get("paper_get"), Some(&1));
        assert_eq!(receipt.tools_invoked.get("write"), Some(&1));
        assert_eq!(receipt.tools_invoked.get("edit"), Some(&2));
        assert!(!receipt.tools_invoked.contains_key("tool_invoke"));
        assert_eq!(
            receipt.files_touched,
            vec![
                "notes/summary.md".to_string(),
                "paper/method.tex".to_string()
            ]
        );
    }

    #[test]
    fn renders_markdown_and_writes_receipt_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut session = store.create(dir.path(), None).unwrap();
        session.set_title("Diffusion Noise Schedules").unwrap();
        session
            .push_message(Message::user_text("Compare cosine vs linear schedules."))
            .unwrap();
        session
            .push_message(Message::Assistant {
                text: String::new(),
                reasoning: None,
                tool_calls: vec![ToolCall {
                    id: "c1".into(),
                    name: "write".into(),
                    arguments: r#"{"path":"notes/schedules.md","content":"ok"}"#.into(),
                }],
            })
            .unwrap();
        session
            .push_message(Message::tool_result(
                "c1",
                "write",
                "Verified cite agentero://cite/v1/iddpm_p3#excerpt=s1",
                false,
            ))
            .unwrap();
        session
            .push_message(Message::assistant_text(
                "Cosine schedules improve log-likelihood [p. 3](agentero://cite/v1/iddpm_p3#excerpt=s1).",
            ))
            .unwrap();

        let target = dir.path().join("exports").join("research-receipt.md");
        let written = write_receipt(&session, &target).unwrap();
        assert_eq!(written, target);

        let md = std::fs::read_to_string(&target).unwrap();
        assert!(md.starts_with("---\n"));
        assert!(md.contains("type: research-receipt\n"));
        assert!(md.contains(&format!("session_id: {}\n", session.id)));
        assert!(md.contains("date: "));
        assert!(md.contains("# Research Receipt: Diffusion Noise Schedules"));
        assert!(md.contains("## Research Questions"));
        assert!(md.contains("1. Compare cosine vs linear schedules."));
        assert!(md.contains("## Verified Sources & Citations"));
        assert!(md.contains("[Source 1](agentero://cite/v1/iddpm_p3#excerpt=s1)"));
        assert!(md.contains("## Files Modified"));
        assert!(md.contains("- `notes/schedules.md`"));
        assert!(md.contains("## Tool Execution Audit"));
        assert!(md.contains("| `write` | 1 |"));
    }
}
