//! Evidence citation provenance verification.
//!
//! Agentero research tools return opaque, revision-bound citation URIs
//! (`agentero://cite/<vault>/<payload>`, optionally `#excerpt=…`). Clicking one
//! in the desktop opens the source PDF or note at the exact passage. If a model
//! invents, truncates or alters a URI, the click fails or lands nowhere.
//!
//! At the end of a turn we check every `agentero://cite/…` URI in the
//! assistant's answer (ignoring fenced and inline code) against the URIs
//! actually observed in user messages and tool outputs of this session.

use crate::llm::{ContentPart, Message};
use crate::session::Session;
use std::collections::HashSet;

pub const CITE_PREFIX: &str = "agentero://cite/";
pub const VERIFICATION_OPEN: &str = "<citation_verification>";
pub const VERIFICATION_CLOSE: &str = "</citation_verification>";
pub const CONTINUATION_OPEN: &str = "<max_tokens_continuation>";
pub const CONTINUATION_CLOSE: &str = "</max_tokens_continuation>";

pub fn continuation_prompt() -> String {
    format!(
        "{CONTINUATION_OPEN}\n\
         Your previous reply stopped at the output token limit. Continue seamlessly from the \
         exact point where you stopped without repeating earlier text.\n\
         {CONTINUATION_CLOSE}"
    )
}

/// True for synthetic harness prompts (`<citation_verification>`, `<max_tokens_continuation>`).
pub fn is_synthetic_prompt(text: &str) -> bool {
    let trimmed = text.trim();
    (trimmed.starts_with(VERIFICATION_OPEN) && trimmed.ends_with(VERIFICATION_CLOSE))
        || (trimmed.starts_with(CONTINUATION_OPEN) && trimmed.ends_with(CONTINUATION_CLOSE))
}

/// Build the synthetic follow-up message asking the model to fix unverified citations.
pub fn verification_prompt(unverified: &[String]) -> String {
    let list = unverified
        .iter()
        .map(|u| format!("- `{u}`"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "{VERIFICATION_OPEN}\n\
         Your previous reply included citation URI(s) that were never returned by any tool or \
         provided in this session:\n{list}\n\n\
         Never invent, truncate or modify `agentero://cite/…` URIs. Retrieve the passage first \
         with `evidence_search` / `evidence_read` and copy its exact `cite` URI, or restate your \
         answer using only verified citations.\n\
         {VERIFICATION_CLOSE}"
    )
}

pub fn is_verification_prompt(text: &str) -> bool {
    is_synthetic_prompt(text)
}

/// Known citation URIs from user prompts and tool results in `session`.
#[derive(Debug, Default)]
pub struct KnownCitations {
    exact: HashSet<String>,
    bases: HashSet<String>,
}

impl KnownCitations {
    pub fn from_session(session: &Session) -> Self {
        let mut known = Self::default();
        for msg in session.transcript().iter().chain(session.context().iter()) {
            match msg {
                Message::User { content } => {
                    for part in content {
                        if let ContentPart::Text { text } = part {
                            if is_synthetic_prompt(text) {
                                continue;
                            }
                            for uri in scan_raw(text) {
                                known.insert(&uri);
                            }
                        }
                    }
                }
                Message::ToolResult { content, .. } => {
                    for uri in scan_raw(content) {
                        known.insert(&uri);
                    }
                }
                Message::Assistant { .. } => {}
            }
        }
        known
    }

    pub fn insert(&mut self, uri: &str) {
        self.exact.insert(uri.to_string());
        let base = strip_excerpt(uri);
        self.bases.insert(base.to_string());
    }

    /// True when `uri` was observed verbatim, or is the `#excerpt`-stripped
    /// base of an observed URI.
    pub fn is_verified(&self, uri: &str) -> bool {
        if self.exact.contains(uri) {
            return true;
        }
        !uri.contains("#excerpt=") && self.bases.contains(uri)
    }

    /// Snapshot of all observed exact & base citation URIs for background memory verification.
    pub fn observed_set(&self) -> std::collections::BTreeSet<String> {
        self.exact
            .iter()
            .chain(self.bases.iter())
            .cloned()
            .collect()
    }
}

fn strip_excerpt(uri: &str) -> &str {
    uri.split_once("#excerpt=").map_or(uri, |(base, _)| base)
}

/// Extract citation URIs from assistant prose, skipping fenced code blocks and
/// inline code spans so explanations of the format do not trigger checks.
pub fn extract_prose_citations(markdown: &str) -> Vec<String> {
    let stripped = strip_code(markdown);
    let mut out = Vec::new();
    for uri in scan_raw(&stripped) {
        if !out.contains(&uri) {
            out.push(uri);
        }
    }
    out
}

/// Return the citation URIs in `assistant_text` (in order of appearance) that
/// were never observed in `session`.
pub fn unverified_citations(session: &Session, assistant_text: &str) -> Vec<String> {
    let cited = extract_prose_citations(assistant_text);
    if cited.is_empty() {
        return Vec::new();
    }
    let known = KnownCitations::from_session(session);
    cited
        .into_iter()
        .filter(|uri| !known.is_verified(uri))
        .collect()
}

/// Scan raw text (JSON, Markdown or prose) for `agentero://cite/…` tokens.
pub fn scan_raw(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find(CITE_PREFIX) {
        let after = &rest[pos..];
        let end = after
            .char_indices()
            .skip(CITE_PREFIX.len())
            .find(|&(_, ch)| is_delimiter(ch))
            .map_or(after.len(), |(idx, _)| idx);
        let token = after[..end].trim_end_matches(['.', ',', ';', ':', '!', '?']);
        if token.len() > CITE_PREFIX.len() {
            out.push(token.to_string());
        }
        rest = &after[end..];
    }
    out
}

fn is_delimiter(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ')' | ']' | '>' | '<' | '"' | '\'' | '`' | '\\' | '{' | '}'
        )
}

/// Replace fenced code blocks and inline backtick spans with spaces.
fn strip_code(markdown: &str) -> String {
    let mut lines_out = String::with_capacity(markdown.len());
    let mut fence: Option<&str> = None;
    for line in markdown.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if let Some(active) = fence {
            if trimmed.starts_with(active) {
                fence = None;
            }
            lines_out.push('\n');
            continue;
        }
        if trimmed.starts_with("```") {
            fence = Some("```");
            lines_out.push('\n');
            continue;
        }
        if trimmed.starts_with("~~~") {
            fence = Some("~~~");
            lines_out.push('\n');
            continue;
        }
        lines_out.push_str(line);
    }

    // Strip inline `...` spans (supporting multi-backtick delimiters).
    let bytes = lines_out.as_bytes();
    let mut out = String::with_capacity(lines_out.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            let ticks = &lines_out[start..i];
            if let Some(close) = lines_out[i..].find(ticks) {
                // Only treat single-line spans or explicit code spans as inline code.
                out.push(' ');
                i += close + ticks.len();
                continue;
            } else {
                out.push_str(ticks);
                continue;
            }
        }
        let ch = lines_out[i..].chars().next().expect("valid utf-8");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::SessionStore;

    #[test]
    fn extracts_links_and_ignores_code_spans() {
        let text = "Claim A [p. 3](agentero://cite/v1/abc_123#excerpt=e1) and \
                    bare agentero://cite/v1/def-456. \
                    Format is `agentero://cite/<vault>/<payload>`:\n\
                    ```text\nagentero://cite/fake/in_fence\n```";
        let got = extract_prose_citations(text);
        assert_eq!(
            got,
            vec![
                "agentero://cite/v1/abc_123#excerpt=e1".to_string(),
                "agentero://cite/v1/def-456".to_string(),
            ]
        );
    }

    #[test]
    fn verifies_exact_and_base_but_rejects_fabricated() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path());
        let mut session = store.create(dir.path(), None).unwrap();
        session
            .push_message(Message::user_text(" Compare papers "))
            .unwrap();
        session
            .push_message(Message::tool_result(
                "c1",
                "evidence_search",
                r#"{"items":[{"cite":"agentero://cite/k1/payload_ok#excerpt=sig1"}]}"#,
                false,
            ))
            .unwrap();

        // Exact URI and base URI without `#excerpt=` both pass.
        assert!(unverified_citations(
            &session,
            "See [1](agentero://cite/k1/payload_ok#excerpt=sig1) and [2](agentero://cite/k1/payload_ok)."
        )
        .is_empty());

        // Altered payload, forged excerpt or placeholder is caught.
        let bad = unverified_citations(
            &session,
            "See [1](agentero://cite/k1/payload_tampered) and [2](agentero://cite/k1/payload_ok#excerpt=forged) and [3](agentero://cite/…).",
        );
        assert_eq!(bad.len(), 3);

        // Synthetic `<citation_verification>` prompts echoing fabricated URIs
        // must NEVER whitelist those fabricated URIs into KnownCitations.
        session
            .push_message(Message::user_text(verification_prompt(&[
                "agentero://cite/k1/payload_tampered".into(),
            ])))
            .unwrap();
        let still_bad = unverified_citations(
            &session,
            "Still citing [1](agentero://cite/k1/payload_tampered).",
        );
        assert_eq!(
            still_bad,
            vec!["agentero://cite/k1/payload_tampered".to_string()]
        );
    }
}
