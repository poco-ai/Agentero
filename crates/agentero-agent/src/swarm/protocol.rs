//! Structured Swarm directive parser, block stripper, prompt builders, and
//! oversized-reply spill handling.

use crate::models::AgentDescriptor;
use crate::swarm::types::{SwarmAccessMode, SwarmMemberSnapshot, SwarmPost, SwarmRoleHint};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Maximum characters stored inline on the Swarm board before spilling to disk.
pub const MAX_POST_CHARS: usize = 20_000;
/// Per-post byte cap when injecting `<swarm-board>` into a subsequent turn.
pub const MAX_BOARD_POST_BYTES: usize = 4 * 1024;
/// Total `<swarm-board>` byte budget per turn prompt.
pub const MAX_BOARD_TOTAL_BYTES: usize = 20 * 1024;
/// Maximum allowed member name length.
pub const MAX_MEMBER_NAME_LEN: usize = 24;

/// Reserved roster names that workers cannot claim.
const RESERVED_MEMBER_NAMES: &[&str] = &["coordinator", "all", "user", "system"];

/// Structured directive parsed from an agent's reply outside fenced code blocks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwarmDirective {
    /// `<swarm-title>short title</swarm-title>` (coordinator only).
    SetTitle(String),
    /// `<swarm-add name="..." agent="..." role="..." model="..." mode="...">brief</swarm-add>` (coordinator only).
    AddMember {
        name: String,
        agent: Option<String>,
        role: Option<String>,
        model: Option<String>,
        access_mode: Option<SwarmAccessMode>,
        brief: String,
    },
    /// `<swarm-post to="a,b|all|coordinator">text</swarm-post>` (any member).
    Post { to: Vec<String>, content: String },
    /// `<swarm-kill name="..."/>` or `<swarm-kill name="..."></swarm-kill>` (coordinator only).
    KillMember { name: String },
    /// `<swarm-done>summary</swarm-done>` (coordinator only).
    Done { summary: String },
}

/// Output of parsing one agent reply.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSwarmReply {
    pub directives: Vec<SwarmDirective>,
    /// User-facing text with all recognized `<swarm-*>` blocks removed.
    pub clean_text: String,
}

/// Normalize and validate a worker roster name: `[a-z0-9][a-z0-9-_]{0,23}`,
/// forbidding reserved names (`coordinator`, `all`, `user`, `system`).
pub fn normalize_member_name(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().trim_start_matches('@').to_ascii_lowercase();
    if normalized.is_empty() {
        return Err("member name cannot be empty".to_string());
    }
    if normalized.len() > MAX_MEMBER_NAME_LEN {
        return Err(format!(
            "member name '{normalized}' exceeds {MAX_MEMBER_NAME_LEN} characters"
        ));
    }
    if RESERVED_MEMBER_NAMES.contains(&normalized.as_str()) {
        return Err(format!("member name '{normalized}' is reserved"));
    }
    let bytes = normalized.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(format!(
            "member name '{normalized}' must start with [a-z0-9]"
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
    {
        return Err(format!(
            "member name '{normalized}' may only contain [a-z0-9-_]"
        ));
    }
    Ok(normalized)
}

/// Parse an access-mode attribute value (`read-only` / `read-write`).
pub fn parse_access_mode(raw: &str) -> Option<SwarmAccessMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read-only" | "readonly" | "ro" => Some(SwarmAccessMode::ReadOnly),
        "read-write" | "readwrite" | "rw" => Some(SwarmAccessMode::ReadWrite),
        _ => None,
    }
}

/// Parse a boolean `read-only="true|false"` attribute value.
fn parse_read_only_attr(raw: &str) -> Option<SwarmAccessMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" => Some(SwarmAccessMode::ReadOnly),
        "false" | "0" | "no" => Some(SwarmAccessMode::ReadWrite),
        _ => None,
    }
}

/// Parse `<swarm-*>` directives from `raw`, ignoring any blocks inside
/// triple-backtick fenced code blocks, and return both directives and clean text.
pub fn parse_swarm_reply(raw: &str) -> ParsedSwarmReply {
    let (directives, spans) = scan_blocks(raw);
    let clean_text = remove_spans_and_clean(raw, &spans);
    ParsedSwarmReply {
        directives,
        clean_text,
    }
}

/// Strip all recognized `<swarm-*>` blocks outside fenced code blocks and return
/// clean user-facing text.
pub fn strip_swarm_blocks(raw: &str) -> String {
    let (_, spans) = scan_blocks(raw);
    remove_spans_and_clean(raw, &spans)
}

const RECOGNIZED_TAGS: &[&str] = &[
    "swarm-title",
    "swarm-add",
    "swarm-post",
    "swarm-kill",
    "swarm-done",
];

/// Detect if the slice starting at a line boundary opens or closes a backtick
/// code fence (up to 3 leading spaces + >= 3 backticks). Returns `(tick_count, line_end_exclusive)`.
fn match_fence_line(s: &str, line_start: usize) -> Option<(usize, usize)> {
    let rest = &s[line_start..];
    let line_end = rest
        .find('\n')
        .map(|rel| line_start + rel + 1)
        .unwrap_or(s.len());
    let line = &s[line_start..line_end].trim_end_matches(['\r', '\n']);
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    let ticks_start = i;
    while i < bytes.len() && bytes[i] == b'`' {
        i += 1;
    }
    let tick_count = i - ticks_start;
    if tick_count >= 3 {
        Some((tick_count, line_end))
    } else {
        None
    }
}

fn is_closing_fence_line(s: &str, line_start: usize, open_ticks: usize) -> Option<usize> {
    let (ticks, line_end) = match_fence_line(s, line_start)?;
    if ticks < open_ticks {
        return None;
    }
    let line = s[line_start..line_end].trim_end_matches(['\r', '\n']);
    let trimmed = line.trim_start_matches(' ');
    let after_ticks = &trimmed[ticks..];
    if after_ticks.trim().is_empty() {
        Some(line_end)
    } else {
        None
    }
}

fn scan_blocks(raw: &str) -> (Vec<SwarmDirective>, Vec<(usize, usize)>) {
    let bytes = raw.as_bytes();
    let mut directives = Vec::new();
    let mut spans = Vec::new();
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut in_fence: Option<usize> = None;

    while i < bytes.len() {
        if at_line_start {
            if let Some(open_ticks) = in_fence {
                if let Some(next_line) = is_closing_fence_line(raw, i, open_ticks) {
                    in_fence = None;
                    i = next_line;
                    at_line_start = true;
                    continue;
                }
                // Still inside code fence: skip this whole line.
                let next_line = raw[i..]
                    .find('\n')
                    .map(|rel| i + rel + 1)
                    .unwrap_or(bytes.len());
                i = next_line;
                at_line_start = true;
                continue;
            } else if let Some((open_ticks, next_line)) = match_fence_line(raw, i) {
                // Only treat as opening fence if the info string has no backticks
                // (CommonMark rule for backtick code fences).
                let line = raw[i..next_line].trim_end_matches(['\r', '\n']);
                let trimmed = line.trim_start_matches(' ');
                if !trimmed[open_ticks..].contains('`') {
                    in_fence = Some(open_ticks);
                    i = next_line;
                    at_line_start = true;
                    continue;
                }
            }
        }

        if in_fence.is_none() && bytes[i] == b'<' {
            if let Some((directive, end)) = try_parse_tag(raw, i) {
                spans.push((i, end));
                if let Some(d) = directive {
                    directives.push(d);
                }
                at_line_start = end > 0 && bytes[end - 1] == b'\n';
                i = end;
                continue;
            }
        }

        at_line_start = bytes[i] == b'\n';
        i += 1;
    }

    (directives, spans)
}

/// Try to parse a recognized `<swarm-*>` block starting at `start`.
/// Returns `Some((Option<SwarmDirective>, end_offset))` when a valid recognized
/// block span is found (`None` directive if e.g. empty body should still be stripped).
fn try_parse_tag(raw: &str, start: usize) -> Option<(Option<SwarmDirective>, usize)> {
    let slice = &raw[start..];
    if !slice.starts_with('<') {
        return None;
    }
    let after_lt = &slice[1..];
    // Match one of the recognized tag names (case-insensitive) followed by whitespace, '>', or '/'.
    let after_lt_bytes = after_lt.as_bytes();
    let mut matched_tag: Option<&'static str> = None;
    for &tag in RECOGNIZED_TAGS {
        if after_lt_bytes
            .get(..tag.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(tag.as_bytes()))
        {
            let next_byte = after_lt_bytes.get(tag.len()).copied();
            if matches!(
                next_byte,
                Some(b'>') | Some(b'/') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r')
            ) {
                matched_tag = Some(tag);
                break;
            }
        }
    }
    let tag = matched_tag?;

    // Parse opening tag up to unquoted '>' or '/>'.
    let attr_start = start + 1 + tag.len();
    let (attrs_raw, open_end, self_closing) = parse_open_tag_end(raw, attr_start)?;
    let attrs = parse_attributes(attrs_raw);

    let (body, full_end) = if self_closing {
        ("", open_end)
    } else if tag == "swarm-kill" {
        // `<swarm-kill name="x"></swarm-kill>` OR malformed `<swarm-kill name="x">` without closing tag:
        // Look for optional `</swarm-kill>` immediately (with optional whitespace) or later.
        if let Some((body, close_end)) = find_closing_tag(raw, open_end, tag) {
            (body, close_end)
        } else {
            return None;
        }
    } else {
        find_closing_tag(raw, open_end, tag)?
    };

    let directive = build_directive(tag, &attrs, body);
    Some((directive, full_end))
}

fn parse_open_tag_end(raw: &str, start: usize) -> Option<(&str, usize, bool)> {
    let bytes = raw.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'>' => {
                    let mut trim_end = i;
                    let self_closing = trim_end > start && bytes[trim_end - 1] == b'/';
                    if self_closing {
                        trim_end -= 1;
                    }
                    return Some((&raw[start..trim_end], i + 1, self_closing));
                }
                _ => {}
            },
        }
        i += 1;
    }
    None
}

fn parse_attributes(src: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let bytes = src.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let key = src[key_start..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            if !key.is_empty() {
                map.insert(key, "true".to_string());
            } else if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            let raw_val = &src[val_start..i];
            if i < bytes.len() && bytes[i] == q {
                i += 1;
            }
            unescape_xml_attr(raw_val)
        } else {
            let val_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            unescape_xml_attr(&src[val_start..i])
        };
        if !key.is_empty() {
            map.insert(key, val);
        }
    }
    map
}

fn unescape_xml_attr(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Find matching `</tag>` starting from `body_start`, skipping code fences inside the body
/// so a fenced code snippet inside `<swarm-post>` mentioning `</swarm-post>` does not cut
/// the post short. Falls back to direct scan if an inner fence was left unclosed.
fn find_closing_tag<'a>(raw: &'a str, body_start: usize, tag: &str) -> Option<(&'a str, usize)> {
    let close_needle = format!("</{tag}>");
    if let Some(found) = find_closing_tag_fence_aware(raw, body_start, &close_needle) {
        return Some(found);
    }
    // Fallback if an unclosed backtick fence appeared inside the body.
    find_closing_tag_direct(raw, body_start, &close_needle)
}

fn find_closing_tag_fence_aware<'a>(
    raw: &'a str,
    body_start: usize,
    close_needle: &str,
) -> Option<(&'a str, usize)> {
    let bytes = raw.as_bytes();
    let needle_len = close_needle.len();
    let mut i = body_start;
    let mut at_line_start = body_start == 0 || bytes[body_start - 1] == b'\n';
    let mut in_fence: Option<usize> = None;

    while i < bytes.len() {
        if at_line_start {
            if let Some(open_ticks) = in_fence {
                if let Some(next_line) = is_closing_fence_line(raw, i, open_ticks) {
                    in_fence = None;
                    i = next_line;
                    at_line_start = true;
                    continue;
                }
                let next_line = raw[i..]
                    .find('\n')
                    .map(|rel| i + rel + 1)
                    .unwrap_or(bytes.len());
                i = next_line;
                at_line_start = true;
                continue;
            } else if let Some((open_ticks, next_line)) = match_fence_line(raw, i) {
                let line = raw[i..next_line].trim_end_matches(['\r', '\n']);
                let trimmed = line.trim_start_matches(' ');
                if !trimmed[open_ticks..].contains('`') {
                    in_fence = Some(open_ticks);
                    i = next_line;
                    at_line_start = true;
                    continue;
                }
            }
        }

        if in_fence.is_none()
            && i + needle_len <= bytes.len()
            && raw.is_char_boundary(i)
            && raw.is_char_boundary(i + needle_len)
            && raw[i..i + needle_len].eq_ignore_ascii_case(close_needle)
        {
            return Some((&raw[body_start..i], i + needle_len));
        }

        at_line_start = bytes[i] == b'\n';
        i += 1;
    }
    None
}

fn find_closing_tag_direct<'a>(
    raw: &'a str,
    body_start: usize,
    close_needle: &str,
) -> Option<(&'a str, usize)> {
    let bytes = raw.as_bytes();
    let needle_len = close_needle.len();
    let mut i = body_start;
    while i + needle_len <= bytes.len() {
        if raw.is_char_boundary(i)
            && raw.is_char_boundary(i + needle_len)
            && raw[i..i + needle_len].eq_ignore_ascii_case(close_needle)
        {
            return Some((&raw[body_start..i], i + needle_len));
        }
        i += 1;
    }
    None
}

fn build_directive(
    tag: &str,
    attrs: &HashMap<String, String>,
    body: &str,
) -> Option<SwarmDirective> {
    let trimmed_body = body.trim().to_string();
    match tag {
        "swarm-title" => {
            if trimmed_body.is_empty() {
                None
            } else {
                Some(SwarmDirective::SetTitle(trimmed_body))
            }
        }
        "swarm-add" => {
            let name = attrs
                .get("name")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let raw_agent = attrs
                .get("agent")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    attrs
                        .get("engine")
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                });
            let explicit_model = attrs
                .get("model")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let (agent, model) = match raw_agent {
                Some(spec) => {
                    if let Some((eng, inline_rest)) = spec.split_once(':') {
                        let eng = eng.trim();
                        let inline_rest = inline_rest.trim();
                        if eng.eq_ignore_ascii_case("acp") && !inline_rest.is_empty() {
                            (Some(inline_rest.to_string()), explicit_model)
                        } else if !eng.is_empty() && !inline_rest.is_empty() {
                            (
                                Some(eng.to_string()),
                                explicit_model.or_else(|| Some(inline_rest.to_string())),
                            )
                        } else {
                            (Some(spec.to_string()), explicit_model)
                        }
                    } else {
                        (Some(spec.to_string()), explicit_model)
                    }
                }
                None => (None, explicit_model),
            };
            let role = attrs
                .get("role")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let access_mode = attrs
                .get("mode")
                .and_then(|s| parse_access_mode(s))
                .or_else(|| {
                    attrs
                        .get("read-only")
                        .or_else(|| attrs.get("readonly"))
                        .or_else(|| attrs.get("read_only"))
                        .and_then(|s| parse_read_only_attr(s))
                });
            Some(SwarmDirective::AddMember {
                name,
                agent,
                role,
                model,
                access_mode,
                brief: trimmed_body,
            })
        }
        "swarm-post" => {
            if trimmed_body.is_empty() {
                return None;
            }
            let raw_to = attrs.get("to").map(String::as_str).unwrap_or("coordinator");
            let mut to = Vec::new();
            for part in raw_to.split([',', ';']) {
                let target = part.trim().trim_start_matches('@').to_ascii_lowercase();
                if !target.is_empty() && !to.contains(&target) {
                    to.push(target);
                }
            }
            if to.is_empty() {
                to.push("coordinator".to_string());
            }
            Some(SwarmDirective::Post {
                to,
                content: trimmed_body,
            })
        }
        "swarm-kill" => {
            let name = attrs
                .get("name")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| (!trimmed_body.is_empty()).then_some(trimmed_body))?;
            Some(SwarmDirective::KillMember { name })
        }
        "swarm-done" => Some(SwarmDirective::Done {
            summary: trimmed_body,
        }),
        _ => None,
    }
}

fn remove_spans_and_clean(raw: &str, spans: &[(usize, usize)]) -> String {
    if spans.is_empty() {
        return raw.trim().to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;
    for &(start, end) in spans {
        if start > cursor {
            out.push_str(&raw[cursor..start]);
        }
        cursor = end;
    }
    if cursor < raw.len() {
        out.push_str(&raw[cursor..]);
    }
    collapse_blank_lines(out.trim())
}

fn collapse_blank_lines(s: &str) -> String {
    let normalized = s.replace("\r\n", "\n");
    let mut out = String::with_capacity(normalized.len());
    let mut consecutive_newlines = 0usize;
    for ch in normalized.chars() {
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                out.push('\n');
            }
        } else {
            consecutive_newlines = 0;
            out.push(ch);
        }
    }
    out.trim().to_string()
}

/// Truncate an oversized reply (> `MAX_POST_CHARS`) by spilling the full text
/// to disk and returning `(inline_content, Some(reply_path))`.
pub fn truncate_or_save_reply(
    swarm_id: &str,
    member_name: &str,
    post_id: u64,
    content: &str,
) -> (String, Option<String>) {
    let base_dir = swarm_replies_dir();
    truncate_or_save_reply_in(&base_dir, swarm_id, member_name, post_id, content)
}

/// Testable variant of [`truncate_or_save_reply`] writing into `base_dir`.
pub fn truncate_or_save_reply_in(
    base_dir: &Path,
    swarm_id: &str,
    member_name: &str,
    post_id: u64,
    content: &str,
) -> (String, Option<String>) {
    let total_chars = content.chars().count();
    if total_chars <= MAX_POST_CHARS {
        return (content.to_string(), None);
    }

    let safe_swarm = sanitize_path_segment(swarm_id);
    let safe_member = sanitize_path_segment(member_name);
    let dir = base_dir.join(safe_swarm);
    let file_path = dir.join(format!("{safe_member}-post-{post_id}.md"));

    let saved_path =
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&file_path, content).is_ok() {
            Some(file_path.to_string_lossy().into_owned())
        } else {
            None
        };

    let truncated = truncate_chars_clean(content, MAX_POST_CHARS);
    let suffix = match &saved_path {
        Some(path) => format!("\n\n[Truncated — full reply ({total_chars} chars) saved to {path}]"),
        None => format!("\n\n[Truncated — original reply was {total_chars} chars]"),
    };
    (format!("{truncated}{suffix}"), saved_path)
}

fn swarm_replies_dir() -> PathBuf {
    agentero_core::paths::agent_scratch_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("agentero").join("agent-cwd"))
        .join("swarm-replies")
}

fn sanitize_path_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "swarm".to_string()
    } else {
        cleaned
    }
}

fn truncate_chars_clean(s: &str, max_chars: usize) -> &str {
    let Some((byte_idx, _)) = s.char_indices().nth(max_chars) else {
        return s;
    };
    let head = &s[..byte_idx];
    // Prefer breaking on a newline near the tail when available.
    if let Some(nl) = head.rfind('\n') {
        if head.len().saturating_sub(nl) <= 512 {
            return &head[..nl];
        }
    }
    head
}

fn truncate_bytes_utf8(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

/// Format `<swarm-roster>` listing every member with harness, role, mode, and status.
pub fn format_swarm_roster(members: &[SwarmMemberSnapshot]) -> String {
    let mut out = String::from("<swarm-roster>\n");
    for m in members {
        let kind = if m.is_coordinator {
            "coordinator"
        } else {
            "worker"
        };
        let role = m
            .role_name
            .as_deref()
            .or(m.role_id.as_deref())
            .unwrap_or("none");
        let model = m.model_id.as_deref().unwrap_or("default");
        out.push_str(&format!(
            "- {} ({}) | agent={} [{}] | model={} | role={} | mode={} | status={} | turns={}\n",
            m.name,
            kind,
            m.agent_name,
            m.agent_template.as_str(),
            model,
            role,
            m.access_mode.as_str(),
            m.status.as_str(),
            m.turns,
        ));
    }
    out.push_str("</swarm-roster>");
    out
}

/// Format `<swarm-board>` with unread posts since a member's `last_delivered_post_id`.
/// Each post body is capped at 4KB (`MAX_BOARD_POST_BYTES`), and total injected
/// board content is capped at 20KB (`MAX_BOARD_TOTAL_BYTES`), listing any older
/// unread posts that did not fit by their post IDs.
pub fn format_swarm_board(unread_posts: &[SwarmPost]) -> String {
    format_board_with_limits(unread_posts, MAX_BOARD_POST_BYTES, MAX_BOARD_TOTAL_BYTES)
}

pub(super) fn format_board_with_limits(
    unread_posts: &[SwarmPost],
    post_bytes: usize,
    total_bytes: usize,
) -> String {
    if unread_posts.is_empty() {
        return "<swarm-board>\n(no new posts)\n</swarm-board>".to_string();
    }

    let formatted: Vec<(u64, String, String)> = unread_posts
        .iter()
        .map(|p| {
            let to_str = if p.to.is_empty() {
                "all".to_string()
            } else {
                p.to.join(", ")
            };
            let header = format!(
                "[#{} | {} | from={} -> to={}]",
                p.id,
                p.kind.as_str(),
                p.from,
                to_str
            );
            let (body_slice, was_cut) = truncate_bytes_utf8(&p.content, post_bytes);
            let mut entry = format!("{header}\n{body_slice}");
            if was_cut {
                entry.push_str(&format!("\n...[truncated at {}KB]", post_bytes / 1024));
            }
            if let Some(ref path) = p.reply_path {
                entry.push_str(&format!("\n(full reply file: {path})"));
            }
            entry.push('\n');
            let summary_ref = format!("#{} ({} -> {})", p.id, p.from, to_str);
            (p.id, entry, summary_ref)
        })
        .collect();

    // Keep as many newest posts as fit within the total budget.
    let mut kept_rev: Vec<String> = Vec::new();
    let mut omitted_refs: Vec<String> = Vec::new();
    let mut used_bytes = 0usize;
    let wrapper_overhead = "<swarm-board>\n</swarm-board>".len() + 256;
    let budget = total_bytes.saturating_sub(wrapper_overhead);

    for (_id, entry, summary_ref) in formatted.into_iter().rev() {
        if kept_rev.is_empty() && entry.len() > budget {
            let (clipped, _) = truncate_bytes_utf8(&entry, budget);
            kept_rev.push(format!("{clipped}\n...[truncated for board budget]\n"));
            used_bytes = budget;
        } else if used_bytes + entry.len() <= budget {
            used_bytes += entry.len();
            kept_rev.push(entry);
        } else {
            omitted_refs.push(summary_ref);
        }
    }
    kept_rev.reverse();
    omitted_refs.reverse();

    let mut out = String::from("<swarm-board>\n");
    if !omitted_refs.is_empty() {
        out.push_str("Older unread posts (omitted for budget): ");
        out.push_str(&omitted_refs.join(", "));
        out.push_str("\n\n");
    }
    for entry in kept_rev {
        out.push_str(&entry);
        out.push('\n');
    }
    out.push_str("</swarm-board>");
    out
}

fn lookup_default_model<'a>(
    default_models: &'a HashMap<String, String>,
    agent: &AgentDescriptor,
) -> Option<&'a str> {
    default_models
        .get(&agent.id)
        .or_else(|| default_models.get(agent.template.as_str()))
        .or_else(|| {
            default_models
                .iter()
                .find(|(k, _)| {
                    k.eq_ignore_ascii_case(&agent.id)
                        || k.eq_ignore_ascii_case(agent.template.as_str())
                })
                .map(|(_, v)| v)
        })
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Build the first-turn system + goal prompt for the Swarm Coordinator.
#[allow(clippy::too_many_arguments)]
pub fn build_coordinator_first_turn_prompt(
    goal: &str,
    allowed_agents: &[AgentDescriptor],
    default_models: &HashMap<String, String>,
    role_presets: &[SwarmRoleHint],
    max_workers: u32,
    vault_path: Option<&str>,
    members: &[SwarmMemberSnapshot],
    unread_posts: &[SwarmPost],
) -> String {
    let mut out = String::new();
    out.push_str(
        "You are the **Coordinator** (Orchestrator) of an Agentero Agent Swarm.\n\
         The user talks to you (`coordinator` on the shared board); you spawn specialized worker agents in their own sessions,\n\
         hand them clear briefs, monitor and judge what comes back on `<swarm-board>`, and synthesize the final answer.\n\n\
         **Do NOT do the heavy work yourself.** Your role as Orchestrator is to decompose the task into independent pieces,\n\
         spawn specialized workers via `<swarm-add>`, monitor & judge what comes back on `<swarm-board>`, and synthesize\n\
         the final answer for the user.\n\n\
         Keep your turns short: inspect briefly only if needed to scope the split, explain your delegation plan concisely\n\
         in plain text, then emit `<swarm-add>` blocks immediately and end the turn so workers start running in parallel.\n\n",
    );

    if let Some(vault) = vault_path.filter(|v| !v.trim().is_empty()) {
        out.push_str(&format!("Workspace / Vault path: `{vault}`\n"));
    }
    out.push_str(&format!(
        "Maximum concurrent active workers: {max_workers}\n\n"
    ));

    out.push_str(
        "## Available ACP Harnesses (use `id`, `template`, or `name` in `<swarm-add agent=\"...\">`)\n",
    );
    if allowed_agents.is_empty() {
        out.push_str("- (only your own agent harness is available)\n");
    } else {
        for a in allowed_agents {
            let status = if a.available {
                "available"
            } else {
                "unavailable"
            };
            if let Some(model) = lookup_default_model(default_models, a) {
                out.push_str(&format!(
                    "- id=`{}` | name=`{}` | template=`{}` | default_model=`{}` | status={}\n",
                    a.id,
                    a.name,
                    a.template.as_str(),
                    model,
                    status
                ));
            } else {
                out.push_str(&format!(
                    "- id=`{}` | name=`{}` | template=`{}` | status={}\n",
                    a.id,
                    a.name,
                    a.template.as_str(),
                    status
                ));
            }
        }
    }
    out.push('\n');

    if !role_presets.is_empty() {
        out.push_str("## Role Presets (optional `role=\"<id>\"` hints for `<swarm-add>`)\n");
        for r in role_presets {
            let mode = if r.read_only {
                "read-only"
            } else {
                "read-write"
            };
            let desc = r.description.as_deref().unwrap_or("");
            let agent = r.agent_id.as_deref().unwrap_or("auto");
            let templates = if r.preferred_templates.is_empty() {
                "any".to_string()
            } else {
                r.preferred_templates.join(", ")
            };
            out.push_str(&format!(
                "- id=`{}` | name=`{}` | mode=`{}` | agent=`{}` | preferred_templates=[{}] | {}\n",
                r.id, r.name, mode, agent, templates, desc
            ));
        }
        out.push('\n');
    }

    out.push_str(
        "## Swarm Control Protocol (REQUIRED SYNTAX)\n\
         Act by writing structured XML blocks **outside** triple-backtick code fences (start each block on its own line):\n\
         1. Set a concise swarm title:\n\
            <swarm-title>Short descriptive title</swarm-title>\n\
         2. Spawn a worker and give it its brief (posted on the board as yours; wakes immediately):\n\
            <swarm-add name=\"worker-id\" agent=\"agent-id-or-template\" mode=\"read-only|read-write\">What it owns, what it must not touch, what it needs to know, and what done looks like.</swarm-add>\n\
            - Optional attributes: `role=\"<preset-id>\"`, `model=\"<model-id>\"` (or `engine=\"template:model\"`), `read-only=\"true|false\"`.\n\
            - If `agent` is omitted, the worker runs on your harness; if `model` is omitted, it inherits that harness's configured default model.\n\
            - `name` must match `[a-z0-9][a-z0-9-_]{0,23}` and cannot be `coordinator`, `all`, `user`, or `system`.\n\
         3. Message one or more members (only named recipients are woken):\n\
            <swarm-post to=\"worker-a,worker-b\">Instructions or follow-up.</swarm-post>\n\
            (Use `to=\"all\"` to broadcast to all active workers.)\n\
         4. Stop a worker for good once its job is finished or if it is stuck:\n\
            <swarm-kill name=\"worker-id\"/>\n\
         5. End the swarm and deliver the final answer to the user (stops all workers):\n\
            <swarm-done>Comprehensive final summary for the user.</swarm-done>\n\n\
         ## How to Orchestrate\n\
         - Split the task into independent pieces that do not edit the same files, one worker per piece (up to the max concurrent worker limit).\n\
         - Use `mode=\"read-only\"` for research, literature, inspection, and verification workers so they execute fully in parallel.\n\
         - Use `mode=\"read-write\"` only for workers that modify files; assign disjoint files per writer, and add a `read-only` verifier to check their output when changes are non-trivial.\n\
         - Do NOT do the heavy work yourself. Keep turns short: briefly plan, spawn workers with `<swarm-add>`, and end your turn so they run in parallel.\n\
         - Tell workers in their briefs to prefix completion posts with `[done] <summary>`, unrecoverable errors with `[fail]`, questions/blockers with `[ask]`, and to message peers directly via `<swarm-post to=\"peer-name\">` when handing off between workers rather than routing every intermediate handoff through you.\n\
         - Workers reply when their turn ends; you are woken when a post addresses `coordinator`. Refer to board posts by id (e.g. `#4`).\n\
         - NEVER rely on `@name` alone to wake or message a member — ALWAYS wrap messages in `<swarm-post to=\"...\">...</swarm-post>`.\n\
         - Do NOT place real `<swarm-*>` directives inside triple-backtick code blocks; fenced code blocks are ignored by the parser.\n\
         - Plain text outside `<swarm-*>` blocks is delivered to the user in the Orchestrator stream. If you reply with plain text and NO `<swarm-*>` action blocks, no workers are woken and the swarm enters `waiting` for user input.\n\
         - When the goal is complete and verified, finish with `<swarm-done>...</swarm-done>`.\n\n",
    );

    out.push_str(&format_swarm_roster(members));
    out.push_str("\n\n");
    out.push_str(&format_swarm_board(unread_posts));
    out.push_str("\n\n## User Goal\n");
    out.push_str(goal);
    out
}

/// Build the first-turn system + brief prompt for a Swarm Worker.
#[allow(clippy::too_many_arguments)]
pub fn build_worker_first_turn_prompt(
    member_name: &str,
    brief: &str,
    role_name: Option<&str>,
    role_instructions: Option<&str>,
    access_mode: SwarmAccessMode,
    goal: &str,
    members: &[SwarmMemberSnapshot],
    unread_posts: &[SwarmPost],
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "You are **`{member_name}`**, a specialized worker in an Agentero Agent Swarm.\n\
         The coordinator gave you one piece of a larger task; other workers own other pieces.\n\
         Access mode: **`{}`**\n",
        access_mode.as_str()
    ));
    if access_mode == SwarmAccessMode::ReadOnly {
        out.push_str(
            "IMPORTANT: You are **read-only**. Do NOT create, edit, or delete files in the workspace.\n",
        );
    } else {
        out.push_str(
            "You are **read-write**. Only edit files within your assigned ownership; do NOT edit files another worker owns.\n",
        );
    }
    if let Some(role) = role_name.filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("Assigned role: **{role}**\n"));
    }
    if let Some(instr) = role_instructions.filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("\n## Role Instructions\n{instr}\n"));
    }

    out.push_str(&format!("\n## Overall Swarm Goal\n{goal}\n"));
    out.push_str(&format!("\n## Your Brief\n{brief}\n\n"));

    out.push_str(
        "## How to Report Back\n\
         Do your piece thoroughly, then end your turn. Emit `<swarm-post>` blocks outside triple-backtick code fences:\n\
         <swarm-post to=\"coordinator\">[done] concise summary of what you found/did and how it was checked</swarm-post>\n\
         <swarm-post to=\"peer-name\">please review or continue from ...</swarm-post>\n\
         - Prefix finished reports with `[done]`, questions/blockers with `[ask]`, and unrecoverable failures with `[fail]`.\n\
         - `to=` accepts `coordinator`, a peer worker's name (comma-separated for multiple), or `all`. Only named recipients are woken — name the peer who acts next when handing off.\n\
         - NEVER rely on `@name` alone to wake another agent — always use `<swarm-post to=\"...\">`.\n\
         - Refer to earlier board posts by id (e.g. `#4`).\n\
         - If you omit `<swarm-post>`, your plain reply is automatically posted to `coordinator`.\n\
         - Only the coordinator may add/kill members or finish the swarm (`<swarm-add>`, `<swarm-kill>`, `<swarm-done>`, `<swarm-title>` are ignored for workers).\n\n",
    );

    out.push_str(&format_swarm_roster(members));
    out.push_str("\n\n");
    out.push_str(&format_swarm_board(unread_posts));
    out
}

/// Build a subsequent-turn wakeup prompt carrying `<swarm-roster>` and unread `<swarm-board>`.
pub fn build_subsequent_turn_prompt(
    member_name: &str,
    is_coordinator: bool,
    members: &[SwarmMemberSnapshot],
    unread_posts: &[SwarmPost],
    extra_notice: Option<&str>,
) -> String {
    let mut out = String::new();
    if is_coordinator {
        out.push_str("New updates have arrived on the Swarm board for you (**coordinator**).\n\n");
    } else {
        out.push_str(&format!(
            "New updates have arrived on the Swarm board for you (**{member_name}**).\n\
             Reply with `<swarm-post to=\"coordinator\">[done] ...</swarm-post>` (or `to=\"peer-name\"`; prefix blockers with `[ask]` or `[fail]`) outside code fences.\n\n"
        ));
    }
    if let Some(notice) = extra_notice.filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("[System Notice]\n{notice}\n\n"));
    }
    out.push_str(&format_swarm_roster(members));
    out.push_str("\n\n");
    if is_coordinator {
        out.push_str(
            "Do not do the worker's job yourself — delegate with <swarm-add> or <swarm-post>.\n\
             Emit blocks outside code fences:\n\
             - <swarm-add name=\"...\" agent=\"...\" mode=\"read-only|read-write\">brief</swarm-add>\n\
             - <swarm-post to=\"...\">...</swarm-post> | <swarm-kill name=\"...\"/> | <swarm-done>summary</swarm-done>\n\n",
        );
    }
    out.push_str(&format_swarm_board(unread_posts));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentTemplate;
    use crate::swarm::types::{SwarmMemberStatus, SwarmPostKind};

    #[test]
    fn validates_and_normalizes_member_names() {
        assert_eq!(
            normalize_member_name("  @Research_1 ").unwrap(),
            "research_1"
        );
        assert_eq!(normalize_member_name("a-b_0").unwrap(), "a-b_0");
        assert!(normalize_member_name("coordinator").is_err());
        assert!(normalize_member_name("Coordinator").is_err());
        assert!(normalize_member_name("all").is_err());
        assert!(normalize_member_name("user").is_err());
        assert!(normalize_member_name("system").is_err());
        assert!(normalize_member_name("-leading-dash").is_err());
        assert!(normalize_member_name("bad space").is_err());
        assert!(normalize_member_name("a".repeat(25).as_str()).is_err());
        assert!(normalize_member_name("a".repeat(24).as_str()).is_ok());
    }

    #[test]
    fn parses_all_directive_types_and_strips_cleanly() {
        let raw = r#"Let's organize the work.

<swarm-title>Paper Review & Implementation</swarm-title>
<swarm-add name="lit-scout" agent="claude-acp" role="literature" model="claude-sonnet" mode="read-only">
Inspect the top 5 citations in the vault.
</swarm-add>
<swarm-post to="lit-scout, @coder">Please focus on section 3.</swarm-post>
<swarm-kill name="old-worker"/>
<swarm-kill name="stale-worker"></swarm-kill>
<swarm-done>All tasks finished cleanly.</swarm-done>

Closing note for logs."#;

        let parsed = parse_swarm_reply(raw);
        assert_eq!(parsed.directives.len(), 6);
        assert_eq!(
            parsed.directives[0],
            SwarmDirective::SetTitle("Paper Review & Implementation".to_string())
        );
        assert_eq!(
            parsed.directives[1],
            SwarmDirective::AddMember {
                name: "lit-scout".to_string(),
                agent: Some("claude-acp".to_string()),
                role: Some("literature".to_string()),
                model: Some("claude-sonnet".to_string()),
                access_mode: Some(SwarmAccessMode::ReadOnly),
                brief: "Inspect the top 5 citations in the vault.".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[2],
            SwarmDirective::Post {
                to: vec!["lit-scout".to_string(), "coder".to_string()],
                content: "Please focus on section 3.".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[3],
            SwarmDirective::KillMember {
                name: "old-worker".to_string()
            }
        );
        assert_eq!(
            parsed.directives[4],
            SwarmDirective::KillMember {
                name: "stale-worker".to_string()
            }
        );
        assert_eq!(
            parsed.directives[5],
            SwarmDirective::Done {
                summary: "All tasks finished cleanly.".to_string()
            }
        );
        assert_eq!(
            parsed.clean_text,
            "Let's organize the work.\n\nClosing note for logs."
        );
        assert_eq!(strip_swarm_blocks(raw), parsed.clean_text);
    }

    #[test]
    fn ignores_directives_inside_fenced_code_blocks_and_preserves_fences_in_post_body() {
        let raw = r#"Here is an example of the syntax:

```xml
<swarm-add name="fake" agent="codex">Should NOT be parsed</swarm-add>
<swarm-done>Fake done</swarm-done>
```

<swarm-post to="coordinator">
Found this code:
```rust
// Even mentioning </swarm-post> inside a fence stays inside the post!
let s = "</swarm-post>";
```
End of report.
</swarm-post>"#;

        let parsed = parse_swarm_reply(raw);
        assert_eq!(parsed.directives.len(), 1);
        match &parsed.directives[0] {
            SwarmDirective::Post { to, content } => {
                assert_eq!(to, &vec!["coordinator".to_string()]);
                assert!(content.contains("let s = \"</swarm-post>\";"));
                assert!(content.ends_with("End of report."));
            }
            other => panic!("unexpected directive: {other:?}"),
        }
        assert!(parsed.clean_text.contains("Should NOT be parsed"));
        assert!(!parsed.clean_text.contains("End of report."));
    }

    #[test]
    fn spills_oversized_reply_over_20k_chars_to_scratch_file() {
        let dir = tempfile::tempdir().unwrap();
        let big = "a".repeat(MAX_POST_CHARS + 500);
        let (inline, path) =
            truncate_or_save_reply_in(dir.path(), "swarm-1", "researcher", 7, &big);
        let path = path.expect("reply path returned");
        assert!(inline.contains("[Truncated — full reply"));
        assert!(inline.contains(&path));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), big);

        let small = "hello world";
        let (inline_small, path_small) =
            truncate_or_save_reply_in(dir.path(), "swarm-1", "researcher", 8, small);
        assert_eq!(inline_small, small);
        assert!(path_small.is_none());
    }

    #[test]
    fn board_injection_caps_each_post_at_4kb_and_total_at_20kb_listing_older_ids() {
        let mut posts = Vec::new();
        for id in 1..=10u64 {
            posts.push(SwarmPost {
                id,
                from: format!("worker-{id}"),
                to: vec!["coordinator".to_string()],
                kind: SwarmPostKind::Message,
                content: "x".repeat(6000),
                reply_path: None,
                created_at: "2026-01-01T00:00:00.000Z".to_string(),
            });
        }
        let board = format_swarm_board(&posts);
        assert!(board.starts_with("<swarm-board>"));
        assert!(board.ends_with("</swarm-board>"));
        assert!(board.len() <= MAX_BOARD_TOTAL_BYTES + 256);
        assert!(board.contains("[truncated at 4KB]"));
        assert!(board.contains("Older unread posts (omitted for budget):"));
        assert!(board.contains("#1 (worker-1 -> coordinator)"));
        assert!(board.contains("[#10 | message | from=worker-10 -> to=coordinator]"));
    }

    #[test]
    fn coordinator_first_turn_prompt_includes_agents_roles_syntax_and_rules() {
        let agents = vec![AgentDescriptor {
            supports_shell: true,
            supports_steering: true,
            id: "catalog-codex-acp".to_string(),
            name: "Codex".to_string(),
            template: AgentTemplate::CodexAcp,
            command: "codex-acp".to_string(),
            args: vec![],
            env: HashMap::new(),
            available: true,
            last_error: None,
            last_probe_ok: Some(true),
            last_probe_agent_name: None,
            last_probe_error: None,
            last_probed_at: None,
        }];
        let roles = vec![SwarmRoleHint {
            id: "literature".to_string(),
            name: "Literature".to_string(),
            description: Some("Paper scout".to_string()),
            agent_id: None,
            preferred_templates: vec!["claude-acp".to_string()],
            instructions: Some("Cite accurately".to_string()),
            read_only: true,
        }];
        let members = vec![SwarmMemberSnapshot {
            name: "coordinator".to_string(),
            is_coordinator: true,
            agent_id: "catalog-codex-acp".to_string(),
            agent_name: "Codex".to_string(),
            agent_template: AgentTemplate::CodexAcp,
            model_id: None,
            role_id: None,
            role_name: None,
            access_mode: SwarmAccessMode::ReadWrite,
            status: SwarmMemberStatus::Starting,
            brief: "Analyze papers".to_string(),
            session_id: "swarm:s1:coordinator:1".to_string(),
            provider_session_id: None,
            turns: 0,
            consecutive_failures: 0,
            last_error: None,
            input_tokens: 0,
            output_tokens: 0,
            cost_usd: 0.0,
            updated_at: "2026-01-01T00:00:00.000Z".to_string(),
        }];
        let mut default_models = HashMap::new();
        default_models.insert("catalog-codex-acp".to_string(), "gpt-5.4".to_string());
        let prompt = build_coordinator_first_turn_prompt(
            "Analyze papers",
            &agents,
            &default_models,
            &roles,
            4,
            Some("/tmp/vault"),
            &members,
            &[],
        );
        assert!(prompt.contains("catalog-codex-acp"));
        assert!(prompt.contains("codex-acp"));
        assert!(prompt.contains("default_model=`gpt-5.4`"));
        assert!(prompt.contains("Do NOT do the heavy work yourself."));
        assert!(prompt.contains("literature"));
        assert!(prompt.contains("<swarm-add"));
        assert!(prompt.contains("<swarm-post"));
        assert!(prompt.contains("<swarm-done>"));
        assert!(prompt.contains("[done]"));
        assert!(prompt.contains("[fail]"));
        assert!(prompt.contains("[ask]"));
        assert!(prompt.contains("NEVER rely on `@name` alone"));
        assert!(prompt.contains("<swarm-roster>"));
        assert!(prompt.contains("Analyze papers"));
    }

    #[test]
    fn parses_swarm_add_engine_inline_model_and_read_only_attributes() {
        let raw = r#"
<swarm-add name="scout" engine="opencode" read-only="true">Survey papers</swarm-add>
<swarm-add name="coder" engine="codex:gpt-5.4" read-only="false">Implement parser</swarm-add>
<swarm-add name="override" engine="codex:gpt-5.4" model="o3" mode="read-write">Explicit model wins</swarm-add>
<swarm-add name="deep" engine="opencode:anthropic/claude-sonnet-4-5:thinking" mode="boost" read-only="true">Fall through unknown mode</swarm-add>
<swarm-add name="custom" engine="acp:my-harness" read-only>Bare read-only flag</swarm-add>
"#;

        let parsed = parse_swarm_reply(raw);
        assert_eq!(parsed.directives.len(), 5);
        assert_eq!(
            parsed.directives[0],
            SwarmDirective::AddMember {
                name: "scout".to_string(),
                agent: Some("opencode".to_string()),
                role: None,
                model: None,
                access_mode: Some(SwarmAccessMode::ReadOnly),
                brief: "Survey papers".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[1],
            SwarmDirective::AddMember {
                name: "coder".to_string(),
                agent: Some("codex".to_string()),
                role: None,
                model: Some("gpt-5.4".to_string()),
                access_mode: Some(SwarmAccessMode::ReadWrite),
                brief: "Implement parser".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[2],
            SwarmDirective::AddMember {
                name: "override".to_string(),
                agent: Some("codex".to_string()),
                role: None,
                model: Some("o3".to_string()),
                access_mode: Some(SwarmAccessMode::ReadWrite),
                brief: "Explicit model wins".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[3],
            SwarmDirective::AddMember {
                name: "deep".to_string(),
                agent: Some("opencode".to_string()),
                role: None,
                model: Some("anthropic/claude-sonnet-4-5:thinking".to_string()),
                access_mode: Some(SwarmAccessMode::ReadOnly),
                brief: "Fall through unknown mode".to_string(),
            }
        );
        assert_eq!(
            parsed.directives[4],
            SwarmDirective::AddMember {
                name: "custom".to_string(),
                agent: Some("my-harness".to_string()),
                role: None,
                model: None,
                access_mode: Some(SwarmAccessMode::ReadOnly),
                brief: "Bare read-only flag".to_string(),
            }
        );
    }

    #[test]
    fn coordinator_subsequent_turn_prompt_reminds_delegation_tags_before_board() {
        let posts = vec![SwarmPost {
            id: 2,
            from: "user".to_string(),
            to: vec!["coordinator".to_string()],
            kind: SwarmPostKind::User,
            content: "帮我详细调研并分发给几个任务".to_string(),
            reply_path: None,
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
        }];
        let coord_prompt = build_subsequent_turn_prompt("coordinator", true, &[], &posts, None);
        let reminder_pos = coord_prompt
            .find(
                "Do not do the worker's job yourself — delegate with <swarm-add> or <swarm-post>.",
            )
            .expect("delegation reminder present");
        let add_pos = coord_prompt
            .find("<swarm-add name=\"...\" agent=\"...\" mode=\"read-only|read-write\">brief</swarm-add>")
            .expect("<swarm-add> tag reminder present");
        let board_pos = coord_prompt
            .find("<swarm-board>")
            .expect("<swarm-board> present");
        assert!(reminder_pos < add_pos);
        assert!(add_pos < board_pos);
        assert!(coord_prompt.contains("<swarm-post to=\"...\">...</swarm-post>"));
        assert!(coord_prompt.contains("<swarm-kill name=\"...\"/>"));
        assert!(coord_prompt.contains("<swarm-done>summary</swarm-done>"));

        let worker_prompt = build_subsequent_turn_prompt("scout", false, &[], &posts, None);
        assert!(!worker_prompt.contains("<swarm-add"));
        assert!(worker_prompt.contains("[done]"));
        assert!(worker_prompt.contains("[ask]"));
        assert!(worker_prompt.contains("[fail]"));
    }

    #[test]
    fn worker_first_turn_prompt_includes_semantic_prefixes_and_peer_post_syntax() {
        let prompt = build_worker_first_turn_prompt(
            "scout",
            "Survey KV cache papers",
            Some("Literature"),
            Some("Cite titles and years"),
            SwarmAccessMode::ReadOnly,
            "Write a survey",
            &[],
            &[],
        );
        assert!(prompt.contains("read-only"));
        assert!(prompt.contains("<swarm-post to=\"coordinator\">[done]"));
        assert!(prompt.contains("<swarm-post to=\"peer-name\">"));
        assert!(prompt.contains("[ask]"));
        assert!(prompt.contains("[fail]"));
    }

    #[test]
    fn parse_swarm_reply_handles_multibyte_utf8_after_less_than() {
        let raw = "参考：<中文说明内容>\n<swarm-done>完成总结</swarm-done>";
        let parsed = parse_swarm_reply(raw);
        assert_eq!(
            parsed.directives,
            vec![SwarmDirective::Done {
                summary: "完成总结".to_string(),
            }]
        );
        assert!(parsed.clean_text.contains("<中文说明内容>"));
    }
}
