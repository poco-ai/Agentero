use crate::prompt::skills::{
    format_skill_mention, SkillMentionStyle, SKILL_TAG_CLOSE, SKILL_TAG_OPEN,
};
use agent_client_protocol::v1::schema::{ContentBlock, SystemPrompt, SystemPromptMode};
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

/// Static CLI guidance included in session-level `system_prompt` when a local
/// turn CLI is available for this vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StaticCliContext<'a> {
    pub cli_exe: &'a Path,
    pub vault_path: &'a Path,
}

/// Delimiters for the receipt and hosted CLI instruction on both ACP prompt paths.
pub const TURN_TAG_OPEN: &str = "<agentero_turn>";
pub const TURN_TAG_CLOSE: &str = "</agentero_turn>";
pub const TURN_RECEIPT_KEY: &str = "receipt=";

/// Delimiters for trailing per-turn dynamic research context on the ACP `systemPrompt` path.
pub const CONTEXT_TAG_OPEN: &str = "<agentero_context>";
pub const CONTEXT_TAG_CLOSE: &str = "</agentero_context>";

fn build_workflow_system_text(
    workflow: &str,
    skill_style: SkillMentionStyle,
    skill_ids: &[String],
    response_language: Option<&str>,
    personal_prompt: Option<&str>,
) -> String {
    // Vault layout, reading order, citations, and CLI policy live in `AGENTS.md`
    // (cwd = vault root) and selected skills. Envelope only sets the turn role.
    // Skill activation wording is not duplicated here for free/qa/etc. — that lives in
    // `skill_activation_prefix` + injected SKILL.md; paper_reader keeps its activation line.
    let role = match workflow {
        "summary" => {
            "You are helping with a research vault. Summarize the target paper \
             (follow vault AGENTS.md for reading order and citations)."
                .to_string()
        }
        "paper_reader" => {
            let skill_line = paper_reader_skill_line(skill_style, skill_ids);
            format!(
                "You are running the Agentero paper-reader workflow. {skill_line} \
                 Target is a paper folder under papers/; write lecture notes to that paper's NOTES.md."
            )
        }
        "qa" => {
            "You are answering questions about a local research vault \
             (follow vault AGENTS.md; read only what you need)."
                .to_string()
        }
        "related_work" => {
            "Draft a Related Work section from local papers in this Vault \
             (prefer each paper's NOTES.md; follow vault AGENTS.md)."
                .to_string()
        }
        _ => {
            "You are an assistant working inside a Agentero research Vault (cwd is the vault root). \
             Follow vault AGENTS.md."
                .to_string()
        }
    };

    format!(
        "{role} {VAULT_BOUNDARY}{}{}{}",
        language_directive(response_language),
        personal_preference_directive(personal_prompt),
        ui_blocks_guidance()
    )
}

/// Build session-level static instructions for ACP `sessionCapabilities.systemPrompt`.
///
/// Returns `None` for closed transforms (`translate`) so they never receive
/// conflicting chat, language, personal, or UI instructions.
pub fn build_static_system_prompt(
    workflow: Option<&str>,
    skill_style: SkillMentionStyle,
    skill_ids: &[String],
    response_language: Option<&str>,
    personal_prompt: Option<&str>,
    cli: Option<StaticCliContext<'_>>,
) -> Option<String> {
    let workflow = workflow.unwrap_or("free");
    if workflow == "translate" {
        return None;
    }

    let mut system = build_workflow_system_text(
        workflow,
        skill_style,
        skill_ids,
        response_language,
        personal_prompt,
    );

    system.push_str(
        "\n\nPer-turn vault sources, quotes, and active background context appear in a trailing \
         `<agentero_context>...</agentero_context>` block when present. Attachments are starting \
         points; respect any source limits the user specifies.",
    );

    if let Some(cli) = cli {
        system.push_str(&format!(
            "\n\nUse `{}` for every Agentero command, including skill examples and `app present FILE`. \
             The host binds AGENTERO_VAULT to `{}`. Use native tools for local files and the CLI for \
             the catalog, online literature, paper metadata, PDF locations, annotations and citations. \
             Start with `-h`; use `--help` for options, `--json --fields` for specific data and \
             `--output` for images. Prefer default text for reading. A `read_ref` lasts one turn. \
             Cite the full cite URI or a verified location. If the binding is unavailable, report it \
             and stop using the CLI.",
            agentero_core::features::context::hosted_cli_prefix(cli.cli_exe),
            cli.vault_path.display(),
        ));
    }

    Some(system)
}

/// Stable SHA-256 fingerprint of session-level static instructions for warm pool
/// key matching and invalidation.
pub fn system_prompt_fingerprint(static_prompt: Option<&str>) -> Option<String> {
    let text = static_prompt?.trim();
    if text.is_empty() {
        return None;
    }
    Some(hex::encode(Sha256::digest(text.as_bytes())))
}

/// Construct the ACP `SystemPrompt` payload using `SystemPromptMode::Append` only.
pub fn acp_system_prompt(static_prompt: Option<&str>) -> Option<SystemPrompt> {
    let text = static_prompt?.trim();
    if text.is_empty() {
        return None;
    }
    Some(SystemPrompt::new(vec![ContentBlock::from(text)]).mode(SystemPromptMode::Append))
}

/// Compact per-turn receipt footer used when static CLI guidance is already
/// delivered via ACP `sessionCapabilities.systemPrompt`.
pub fn format_compact_turn_footer(receipt_id: &str) -> String {
    format!("{TURN_TAG_OPEN}{TURN_RECEIPT_KEY}{receipt_id}{TURN_TAG_CLOSE}")
}

/// Repeat the prefix on resumed sessions and providers without a system prompt.
pub fn format_turn_footer(receipt_id: &str, cli_prefix: &str) -> String {
    format!("{TURN_TAG_OPEN}{TURN_RECEIPT_KEY}{receipt_id} Prefix every Agentero command with `{cli_prefix}`, including skill examples and `app present FILE`. Prefer default text for reading. If the binding is unavailable, report it and stop using the CLI.{TURN_TAG_CLOSE}")
}

/// Build the per-turn `user` prompt when static session instructions are
/// delivered via ACP `sessionCapabilities.systemPrompt`.
///
/// The real human request always starts at byte 0 so provider title derivation
/// and external history views see the user's message first. Dynamic host
/// context (`target` and `context_block`) is appended inside a trailing
/// `<agentero_context>...</agentero_context>` block before any fallback skill
/// bodies and the receipt footer.
pub fn build_slim_user_prompt(
    user_prompt: &str,
    target: Option<&str>,
    context_block: &str,
    resume_transcript: Option<&str>,
    skill_instructions: &str,
    turn_footer: Option<&str>,
) -> String {
    let mut context_parts: Vec<String> = Vec::new();
    if let Some(t) = target.map(str::trim).filter(|t| !t.is_empty()) {
        context_parts.push(format!("Target path (Vault-relative): `{t}`"));
    }
    let trimmed_context = context_block.trim();
    if !trimmed_context.is_empty() {
        context_parts.push(trimmed_context.to_string());
    }
    let context_tag = if context_parts.is_empty() {
        None
    } else {
        Some(format!(
            "{CONTEXT_TAG_OPEN}\n{}\n{CONTEXT_TAG_CLOSE}",
            context_parts.join("\n")
        ))
    };

    let resume_transcript = resume_transcript
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let mut out = match resume_transcript {
        Some(transcript) if user_prompt.trim().is_empty() => transcript.to_string(),
        Some(transcript) => format!("{transcript}\n\n{USER_REQUEST_MARKER}{user_prompt}"),
        None => user_prompt.to_string(),
    };

    if let Some(tag) = context_tag {
        if out.trim().is_empty() {
            out = tag;
        } else {
            out.push_str("\n\n");
            out.push_str(&tag);
        }
    }

    if !skill_instructions.is_empty() {
        out.push_str(skill_instructions);
    }

    if let Some(footer) = turn_footer.map(str::trim).filter(|f| !f.is_empty()) {
        if out.trim().is_empty() {
            out = footer.to_string();
        } else {
            out.push_str("\n\n");
            out.push_str(footer);
        }
    }
    out
}

/// Build a workflow-oriented prompt. Vault-relative guidance is progressive-disclosure oriented.
///
/// `skill_style` / `skill_ids` shape wording for skill activation — different CLIs use
/// different triggers (Codex `$id`, Claude `/id`, others Agentero-injected body only).
pub fn build_prompt(
    workflow: Option<&str>,
    user_prompt: &str,
    target: Option<&str>,
    skill_style: SkillMentionStyle,
    skill_ids: &[String],
    response_language: Option<&str>,
    personal_prompt: Option<&str>,
) -> String {
    let workflow = workflow.unwrap_or("free");
    let target_line = target
        .map(|t| format!("Target path (Vault-relative): `{t}`\n"))
        .unwrap_or_default();

    // Translation is a closed transform. The caller already puts engine rules
    // first and the source text last. Prefixing "User request:" makes the
    // model treat that as a chat turn and ask what the user wants.
    // `language_directive` and the personal prompt would also override the
    // requested target language.
    if workflow == "translate" {
        return format!("{target_line}{user_prompt}");
    }

    let system = build_workflow_system_text(
        workflow,
        skill_style,
        skill_ids,
        response_language,
        personal_prompt,
    );

    format!("{system}\n\n{target_line}User request:\n{user_prompt}")
}

/// Short pointer to the bundled `openui-blocks` skill. The full catalog lives
/// in `templates/vault/.agents/skills/openui-blocks/SKILL.md` and is generated
/// from the frontend catalog, so it scales without growing every system prompt.
/// The frontend render switch is `AGENT_OPENUI_BLOCKS_ENABLED` in
/// `src/lib/agent/openui/config.ts`; when it is off, fenced blocks still render
/// as ordinary Markdown, so this pointer stays harmless.
const UI_BLOCKS_GUIDANCE: &str = include_str!("openui_guidance.generated.txt");

fn ui_blocks_guidance() -> String {
    format!("\n\n{}", UI_BLOCKS_GUIDANCE.trim())
}

/// Marker Host always inserts before the real user text in `build_prompt`.
pub const USER_REQUEST_MARKER: &str = "User request:\n";

/// Host safety invariant for every interactive turn: reads stay inside the Vault.
///
/// macOS attributes privacy (TCC) prompts to the responsible app, so an agent
/// shell command that scans `$HOME` (or Desktop / Downloads / another app's
/// folder) surfaces as Agentero asking for unrelated permissions — Music,
/// iCloud, app data (#570, #1119). ACP sessions already start in the Vault and
/// reads are Vault-relative by policy; this states the boundary where agents
/// look for their working directory, so it also covers vaults created before
/// the rule reached `AGENTS.md`.
pub const VAULT_BOUNDARY: &str = "Stay inside the Vault: use Vault-relative paths and never scan \
                                   `$HOME`, Desktop, Downloads, or other apps' folders — macOS \
                                   attributes those reads to Agentero and prompts the user for \
                                   unrelated permissions.";

/// Repeatedly remove `<open>…</close>` blocks (case-insensitive tag match).
fn strip_tagged_blocks(text: &str, open: &str, close: &str) -> String {
    let mut out = text.to_string();
    loop {
        let lower = out.to_ascii_lowercase();
        let Some(start) = lower.find(open) else {
            break;
        };
        let after_open = &out[start..];
        let close_end = after_open
            .to_ascii_lowercase()
            .find(close)
            .map(|i| start + i + close.len());
        let end = close_end.unwrap_or(out.len());
        out = format!("{}{}", &out[..start], &out[end..]);
    }
    out
}

/// Codex injects a separate user turn with only this block; never show it in Chat.
fn strip_environment_context_blocks(text: &str) -> String {
    strip_tagged_blocks(text, "<environment_context", "</environment_context>")
}

/// Strip `<agentero_context>...</agentero_context>` blocks appended on the ACP
/// systemPrompt path so chat UI never renders machine context blocks.
fn strip_agentero_context_blocks(text: &str) -> String {
    strip_tagged_blocks(text, CONTEXT_TAG_OPEN, CONTEXT_TAG_CLOSE)
}

/// Strip `<agentero_turn>...</agentero_turn>` footer tags injected on the ACP
/// system prompt path (receipt ID and CLI location).
fn strip_agentero_turn_blocks(text: &str) -> String {
    strip_tagged_blocks(text, TURN_TAG_OPEN, TURN_TAG_CLOSE)
}

/// Strip `<agentero_skill ...>...</agentero_skill>` fallback skill blocks injected
/// by the host so chat UI never renders raw skill bodies in user bubbles.
fn strip_agentero_skill_blocks(text: &str) -> String {
    strip_tagged_blocks(text, SKILL_TAG_OPEN, SKILL_TAG_CLOSE)
}

fn looks_like_machine_only_user_turn(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    // Pure Codex environment / permissions / skill dumps.
    if lower.starts_with("<environment_context") && lower.contains("</environment_context>") {
        let without = strip_environment_context_blocks(t);
        if without.trim().is_empty() {
            return true;
        }
    }
    lower.starts_with("<permissions instructions>")
        || lower.starts_with("<skills_instructions>")
        || lower.starts_with("<multi_agent_mode>")
}

/// Extract the receipt UUID from the trailing `<agentero_turn>...</agentero_turn>`
/// footer block, if present.
pub fn extract_turn_receipt_id(text: &str) -> Option<Uuid> {
    let lower = text.to_ascii_lowercase();
    let start = lower.rfind(TURN_TAG_OPEN)?;
    let content_start = start + TURN_TAG_OPEN.len();
    let after = &text[content_start..];
    let end_rel = after.to_ascii_lowercase().find(TURN_TAG_CLOSE)?;
    let inner = &after[..end_rel];
    inner.split_whitespace().find_map(|part| {
        let value = part.strip_prefix(TURN_RECEIPT_KEY)?;
        Uuid::parse_str(value.trim()).ok()
    })
}

fn cut_skill_tail(mut text: String) -> String {
    for marker in [
        "\n\nResearch context for this turn.",
        "\n\nPlaza entries referenced with @ (not yet in the Vault):",
        "\n\n以下是通过 @ 引用的广场条目（尚未入库）：",
        "\n\n## Active local skills",
        "\n\n## Skill:",
        "\n\n# Skill:",
        "\n\n### Skill:",
        "\n\n<skill",
        "\n\nActive skills use the $ trigger",
        "\n\nActive skills use the / trigger",
        "\n\nAgentero injects skill instructions",
    ] {
        if let Some(cut) = text.find(marker) {
            text = text[..cut].trim().to_string();
        }
    }
    text
}

/// Recover the human-visible user text from a stored Agentero / Codex turn body.
/// Codex transcripts store environment_context turns and Host `build_prompt` envelopes;
/// the chat UI must show only the human request (or empty → skip the line).
pub fn strip_prompt_envelope_for_display(text: &str) -> String {
    let stripped_env = strip_environment_context_blocks(text.trim());
    let stripped_ctx = strip_agentero_context_blocks(&stripped_env);
    let stripped_turn = strip_agentero_turn_blocks(&stripped_ctx);
    let mut text = strip_agentero_skill_blocks(&stripped_turn)
        .trim()
        .to_string();
    if text.is_empty() || looks_like_machine_only_user_turn(&text) {
        return String::new();
    }
    if let Some(idx) = text.rfind(USER_REQUEST_MARKER) {
        text = text[idx + USER_REQUEST_MARKER.len()..].trim().to_string();
        return cut_skill_tail(text);
    }
    if text == "User request:" || text.ends_with("\nUser request:") {
        return String::new();
    }
    // Older / partial envelopes without the exact marker.
    for prefix in [
        "You are an assistant working inside a Agentero research Vault",
        "You are an assistant working inside a Motif research Vault",
        "You are running the Agentero paper-reader workflow",
        "You are helping with a research vault",
        "You are answering questions about a local research vault",
        "Draft a Related Work section from local papers",
    ] {
        if text.starts_with(prefix) {
            if let Some(rest) = text.rsplit("\n\n").next() {
                let rest = rest.trim();
                if !rest.is_empty() && rest != text && !looks_like_machine_only_user_turn(rest) {
                    return cut_skill_tail(rest.to_string());
                }
            }
            // Preamble only — nothing human to show.
            return String::new();
        }
    }
    if looks_like_machine_only_user_turn(&text) {
        return String::new();
    }
    cut_skill_tail(text)
}

/// A trailing system instruction forcing the response/notes language.
/// Empty for unknown / `None` codes so `auto` keeps current behavior.
fn language_directive(code: Option<&str>) -> String {
    let name = match code {
        Some("zh-CN") => "Simplified Chinese (简体中文)",
        Some("en") => "English",
        _ => return String::new(),
    };
    format!(
        " Always write your entire response, including any notes saved to files, in {name}, \
         regardless of the language of the source material or this prompt."
    )
}

/// Optional free-form user preference block (Settings → Agent → personal prompt).
/// Empty / whitespace-only is omitted so the feature stays off by default.
fn personal_preference_directive(personal: Option<&str>) -> String {
    let Some(text) = personal.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    // Cap length so a hand-edited client cannot bloat every turn unboundedly.
    let text = if text.len() > 8000 {
        &text[..text.floor_char_boundary(8000)]
    } else {
        text
    };
    format!("\n\nUser preference instructions (always honor when relevant):\n{text}")
}

fn paper_reader_skill_line(style: SkillMentionStyle, skill_ids: &[String]) -> String {
    let id = skill_ids
        .first()
        .map(|s| s.as_str())
        .unwrap_or("paper-reader");
    let mention = format_skill_mention(id, style);
    match style {
        SkillMentionStyle::Dollar => format!(
            "Activate the skill with `{mention}` (this agent uses the **$skill-id** syntax). \
             Follow that skill strictly; Agentero also injects the full SKILL.md below if the runtime does not resolve it natively."
        ),
        SkillMentionStyle::Slash => format!(
            "Activate the skill with `{mention}` (this agent uses the **/skill-id** syntax). \
             Follow that skill strictly; Agentero also injects the full SKILL.md below if the runtime does not resolve it natively."
        ),
        SkillMentionStyle::InjectedOnly => format!(
            "Follow the **paper-reader** skill instructions Agentero injects in this prompt (label `{mention}`). \
             This agent does not use Agentero Composer `$` as a runtime skill trigger — do not wait for a separate $ or / command."
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prompt::skills::SkillMentionStyle;

    #[test]
    fn build_prompt_includes_user() {
        let p = build_prompt(
            Some("qa"),
            "What is attention?",
            Some("papers/x/NOTES.md"),
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        assert!(p.contains("What is attention?"));
        assert!(p.contains("papers/x/NOTES.md"));
    }

    #[test]
    fn envelope_defers_cli_and_citation_policy_to_agents_md() {
        // CLI / citation / reading-order details belong in vault AGENTS.md (+ skills),
        // not the per-turn Host envelope.
        let p = build_prompt(
            Some("free"),
            "Add this paper and download its PDF",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        assert!(p.contains("Follow vault AGENTS.md"));
        assert!(p.contains("Add this paper and download its PDF"));
        assert!(!p.contains("Agentero CLI policy"));
        assert!(!p.contains("agentero … --json"));
        assert!(!p.contains("Cite sources inline"));
        assert!(!p.contains("[Section 2.3](papers/<id>/<id>.pdf#section=2.3)"));
        assert!(!p.contains("progressive disclosure: AGENTS.md →"));
    }

    #[test]
    fn every_interactive_workflow_keeps_reads_inside_the_vault() {
        // #1119: agents that resolved their workspace from `$HOME` made macOS
        // attribute folder / media-library prompts to Agentero even though the
        // task only asked to read one paper. The boundary is a Host invariant,
        // not CLI policy, so it ships with the turn envelope for old vaults too.
        for workflow in ["free", "qa", "summary", "related_work", "paper_reader"] {
            let p = build_prompt(
                Some(workflow),
                "Read this paper and summarize it",
                Some("papers/x"),
                SkillMentionStyle::InjectedOnly,
                &[],
                None,
                None,
            );
            assert!(
                p.contains(VAULT_BOUNDARY),
                "{workflow} must state the boundary"
            );
        }
        let translate = build_prompt(
            Some("translate"),
            "Translate this",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        assert!(!translate.contains(VAULT_BOUNDARY));
    }

    #[test]
    fn free_and_qa_omit_skill_follow_hint_when_skills_selected() {
        let skills = ["paper-reader".into()];
        for workflow in ["free", "qa", "summary", "related_work"] {
            let p = build_prompt(
                Some(workflow),
                "hello",
                None,
                SkillMentionStyle::Dollar,
                &skills,
                None,
                None,
            );
            assert!(
                !p.contains("Active skills use the $ trigger"),
                "{workflow} should not duplicate skill_follow_hint"
            );
            assert!(
                !p.contains("Agentero injects skill instructions for"),
                "{workflow} should not duplicate skill_follow_hint"
            );
        }
    }

    #[test]
    fn translate_workflow_adds_no_conflicting_envelope() {
        let p = build_prompt(
            Some("translate"),
            "Translate the text below into English. Return only the translation, without commentary.",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            // A global response language must not override the requested target.
            Some("zh-CN"),
            Some("Prefer concise bullet points."),
        );
        assert!(p.contains("Return only the translation"));
        assert!(!p.contains("User request:"));
        assert!(!p.contains("## Sources"));
        assert!(!p.contains("Agentero CLI policy"));
        assert!(!p.contains("Simplified Chinese"));
        assert!(!p.contains("User preference instructions"));
        assert!(!p.contains("Structured UI blocks"));
        assert!(!p.contains("openui-blocks"));
        assert!(!p.contains("openui-lang"));
    }

    #[test]
    fn paper_reader_prompt_uses_dollar_for_codex_style() {
        let p = build_prompt(
            Some("paper_reader"),
            "Read this paper",
            Some("papers/1706.03762"),
            SkillMentionStyle::Dollar,
            &["paper-reader".into()],
            None,
            None,
        );
        assert!(p.contains("$paper-reader"));
        assert!(p.contains("$skill-id"));
        assert!(!p.contains("/paper-reader"));
    }

    #[test]
    fn paper_reader_prompt_uses_slash_for_claude_style() {
        let p = build_prompt(
            Some("paper_reader"),
            "Read this paper",
            Some("papers/1706.03762"),
            SkillMentionStyle::Slash,
            &["paper-reader".into()],
            None,
            None,
        );
        assert!(p.contains("/paper-reader"));
        assert!(p.contains("**/skill-id**") || p.contains("/skill-id"));
    }

    #[test]
    fn paper_reader_prompt_injected_only_avoids_false_dollar() {
        let p = build_prompt(
            Some("paper_reader"),
            "Read this paper",
            Some("papers/1706.03762"),
            SkillMentionStyle::InjectedOnly,
            &["paper-reader".into()],
            None,
            None,
        );
        assert!(p.contains("Agentero injects") || p.contains("does not use Agentero Composer `$`"));
        // Should not tell the agent to activate with $paper-reader as a runtime command
        assert!(!p.contains("Activate the skill with `$paper-reader`"));
    }

    #[test]
    fn response_language_injects_directive() {
        let p = build_prompt(
            Some("paper_reader"),
            "Read this paper",
            Some("papers/1706.03762"),
            SkillMentionStyle::InjectedOnly,
            &["paper-reader".into()],
            Some("zh-CN"),
            None,
        );
        assert!(p.contains("Simplified Chinese"));
        assert!(p.contains("Always write your entire response"));
    }

    #[test]
    fn response_language_none_adds_no_directive() {
        let p = build_prompt(
            Some("free"),
            "Hello",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        assert!(!p.contains("Always write your entire response"));
    }

    #[test]
    fn personal_prompt_injects_block() {
        let p = build_prompt(
            Some("free"),
            "Hello",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            Some("Prefer concise bullet points."),
        );
        assert!(p.contains("User preference instructions"));
        assert!(p.contains("Prefer concise bullet points."));
        // Still only human text after the marker for chat display.
        assert_eq!(strip_prompt_envelope_for_display(&p), "Hello");
    }

    #[test]
    fn personal_prompt_empty_adds_nothing() {
        let p = build_prompt(
            Some("free"),
            "Hello",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            Some("   "),
        );
        assert!(!p.contains("User preference instructions"));
    }

    #[test]
    fn strip_prompt_envelope_keeps_user_text_only() {
        let p = build_prompt(
            Some("free"),
            "123 check rendering",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        assert!(p.contains("You are an assistant"));
        assert_eq!(strip_prompt_envelope_for_display(&p), "123 check rendering");
    }

    #[test]
    fn ui_blocks_guidance_is_injected_for_non_translate_workflows() {
        for workflow in ["free", "qa", "summary", "related_work", "paper_reader"] {
            let p = build_prompt(
                Some(workflow),
                "hello",
                None,
                SkillMentionStyle::InjectedOnly,
                &[],
                None,
                None,
            );
            assert!(
                p.contains(UI_BLOCKS_GUIDANCE.trim()),
                "{workflow} should include the read-only UI guidance"
            );
            assert!(
                p.matches("Structured UI blocks").count() == 1,
                "{workflow} should include the guidance exactly once"
            );
        }
    }

    #[test]
    fn free_prompt_with_ui_guidance_snapshot() {
        let p = build_prompt(
            Some("free"),
            "Hello",
            None,
            SkillMentionStyle::InjectedOnly,
            &[],
            None,
            None,
        );
        let expected = format!(
            "You are an assistant working inside a Agentero research Vault (cwd is the vault root). \
             Follow vault AGENTS.md. {}\n\n{}\n\nUser request:\nHello",
            VAULT_BOUNDARY,
            UI_BLOCKS_GUIDANCE.trim()
        );
        assert_eq!(p, expected);
    }

    #[test]
    fn ui_blocks_guidance_snapshot_is_compact_and_read_only() {
        assert!(UI_BLOCKS_GUIDANCE.contains(".agents/skills/openui-blocks/SKILL.md"));
        assert!(UI_BLOCKS_GUIDANCE.contains("openui-lang"));
        assert!(UI_BLOCKS_GUIDANCE.contains("prefer Markdown"));
        assert!(UI_BLOCKS_GUIDANCE.contains("Components: Stack, Row, Card"));
        // The per-turn pointer stays flat as the skill grows.
        assert!(UI_BLOCKS_GUIDANCE.len() < 700);
    }

    #[test]
    fn strip_prompt_envelope_passthrough_plain() {
        assert_eq!(
            strip_prompt_envelope_for_display("just a normal message"),
            "just a normal message"
        );
    }

    #[test]
    fn strip_drops_codex_environment_context_only_turn() {
        let env = r#"<environment_context>
  <cwd>/Users/philfan/Downloads/paper</cwd>
  <shell>zsh</shell>
</environment_context>"#;
        assert_eq!(strip_prompt_envelope_for_display(env), "");
    }

    #[test]
    fn strip_removes_env_block_before_user_request() {
        let mixed = r#"<environment_context>
  <cwd>/tmp</cwd>
</environment_context>

You are an assistant working inside a Agentero research Vault.

User request:
hello world"#;
        assert_eq!(strip_prompt_envelope_for_display(mixed), "hello world");
    }

    #[test]
    fn static_system_prompt_contains_all_static_sections_and_append_mode() {
        let cli_exe = Path::new("/opt/agentero-cli");
        let vault_path = Path::new("/vault");
        let static_text = build_static_system_prompt(
            Some("free"),
            SkillMentionStyle::Dollar,
            &[],
            Some("zh-CN"),
            Some("Prefer concise bullet points."),
            Some(StaticCliContext {
                cli_exe,
                vault_path,
            }),
        )
        .expect("interactive workflow should produce static system prompt");

        assert!(
            static_text.contains("You are an assistant working inside a Agentero research Vault")
        );
        assert!(static_text.contains(VAULT_BOUNDARY));
        assert!(static_text.contains("Simplified Chinese"));
        assert!(static_text.contains("Prefer concise bullet points."));
        assert!(static_text.contains(UI_BLOCKS_GUIDANCE.trim()));
        assert!(static_text.contains("<agentero_context>"));
        assert!(static_text.contains("agentero-cli --hosted"));
        assert!(static_text.contains("AGENTERO_VAULT"));
        assert!(static_text.contains("/vault"));
        assert!(static_text.contains("read_ref"));
        assert!(static_text.contains("Prefer default text for reading."));

        let sp = acp_system_prompt(Some(&static_text)).expect("SystemPrompt");
        assert_eq!(sp.mode, SystemPromptMode::Append);
        assert_eq!(sp.content, vec![ContentBlock::from(static_text.as_str())]);
        assert!(sp.meta.is_none());
    }

    #[test]
    fn static_system_prompt_returns_none_for_translate_workflow() {
        let cli_exe = Path::new("/opt/agentero-cli");
        let vault_path = Path::new("/vault");
        let static_text = build_static_system_prompt(
            Some("translate"),
            SkillMentionStyle::InjectedOnly,
            &[],
            Some("zh-CN"),
            Some("Prefer bullets."),
            Some(StaticCliContext {
                cli_exe,
                vault_path,
            }),
        );
        assert!(static_text.is_none());
        assert!(acp_system_prompt(static_text.as_deref()).is_none());
        assert!(system_prompt_fingerprint(static_text.as_deref()).is_none());
    }

    #[test]
    fn static_system_prompt_fingerprint_changes_with_workflow_language_and_personal_prompt() {
        let base = build_static_system_prompt(
            Some("free"),
            SkillMentionStyle::Dollar,
            &[],
            None,
            None,
            None,
        );
        let zh = build_static_system_prompt(
            Some("free"),
            SkillMentionStyle::Dollar,
            &[],
            Some("zh-CN"),
            None,
            None,
        );
        let personal = build_static_system_prompt(
            Some("free"),
            SkillMentionStyle::Dollar,
            &[],
            None,
            Some("Use formal tone."),
            None,
        );
        let qa = build_static_system_prompt(
            Some("qa"),
            SkillMentionStyle::Dollar,
            &[],
            None,
            None,
            None,
        );

        let h_base = system_prompt_fingerprint(base.as_deref());
        let h_zh = system_prompt_fingerprint(zh.as_deref());
        let h_personal = system_prompt_fingerprint(personal.as_deref());
        let h_qa = system_prompt_fingerprint(qa.as_deref());

        assert!(h_base.is_some());
        assert_ne!(h_base, h_zh);
        assert_ne!(h_base, h_personal);
        assert_ne!(h_base, h_qa);
        assert_ne!(h_zh, h_personal);
    }

    #[test]
    fn slim_user_prompt_is_prefix_free_for_plain_turns_and_strips_cleanly() {
        let receipt = Uuid::new_v4();
        let footer = format_turn_footer(&receipt.to_string(), "agentero-cli --hosted");
        let slim =
            build_slim_user_prompt("Summarize this paper", None, "", None, "", Some(&footer));

        assert!(slim.starts_with("Summarize this paper"));
        assert!(!slim.contains("You are an assistant"));
        assert!(!slim.contains(VAULT_BOUNDARY));
        assert!(!slim.contains("User request:"));
        assert!(slim.ends_with(&footer));
        assert_eq!(extract_turn_receipt_id(&slim), Some(receipt));
        assert_eq!(
            strip_prompt_envelope_for_display(&slim),
            "Summarize this paper"
        );
    }

    #[test]
    fn slim_user_prompt_places_user_text_first_and_wraps_context_in_trailing_tag() {
        let receipt = Uuid::new_v4();
        let footer = format_compact_turn_footer(&receipt.to_string());
        let slim = build_slim_user_prompt(
            "Explain [Annotation 1]",
            Some("papers/1706.03762"),
            "Annotation 1\nQuoted text:\n> attention",
            None,
            "\n\n## Active local skills\n### $paper-reader\nbody",
            Some(&footer),
        );

        assert!(slim.starts_with("Explain [Annotation 1]"));
        assert!(!slim.contains("You are an assistant"));
        assert!(!slim.contains("User request:\n"));
        assert!(slim.contains(
            "<agentero_context>\nTarget path (Vault-relative): `papers/1706.03762`\nAnnotation 1\nQuoted text:\n> attention\n</agentero_context>"
        ));
        assert!(slim.ends_with(&format!("<agentero_turn>receipt={receipt}</agentero_turn>")));
        assert_eq!(extract_turn_receipt_id(&slim), Some(receipt));
        assert_eq!(
            strip_prompt_envelope_for_display(&slim),
            "Explain [Annotation 1]"
        );
    }

    #[test]
    fn strip_removes_trailing_agentero_context_even_with_embedded_user_request_marker() {
        let receipt = Uuid::new_v4();
        let footer = format_compact_turn_footer(&receipt.to_string());
        let slim = build_slim_user_prompt(
            "Summarize [Source 1]",
            None,
            "Sources:\n- [Source 1] file `notes/a.md`\nQuoted text:\n> User request:\n> nested",
            None,
            "",
            Some(&footer),
        );
        assert_eq!(
            strip_prompt_envelope_for_display(&slim),
            "Summarize [Source 1]"
        );
    }

    #[test]
    fn slim_user_prompt_handles_footer_only_and_skill_tail_without_marker() {
        let receipt = Uuid::new_v4();
        let footer = format_turn_footer(&receipt.to_string(), "agentero-cli --hosted");
        let footer_only = build_slim_user_prompt("", None, "", None, "", Some(&footer));
        assert_eq!(footer_only, footer);
        assert_eq!(strip_prompt_envelope_for_display(&footer_only), "");
        assert_eq!(extract_turn_receipt_id(&footer_only), Some(receipt));

        let with_skill = build_slim_user_prompt(
            "$paper-reader\n\nRead this",
            None,
            "",
            None,
            "\n\n## Active local skills\n### $paper-reader\nfull body",
            Some(&footer),
        );
        assert_eq!(
            strip_prompt_envelope_for_display(&with_skill),
            "$paper-reader\n\nRead this"
        );
    }

    #[test]
    fn strip_removes_structured_agentero_skill_blocks_and_preserves_user_request() {
        let receipt = Uuid::new_v4();
        let footer = format_turn_footer(&receipt.to_string(), "agentero-cli --hosted");
        let skill_blocks = "\n\n\
<agentero_skill id=\"paper-reader\" path=\".agents/skills/paper-reader/SKILL.md\" base_dir=\".agents/skills/paper-reader\">\n\
If these instructions reference relative files (such as `references/`, `scripts/`, or `assets/`), read them on demand relative to `.agents/skills/paper-reader`.\n\n\
# Paper Reader\n\
Example heading:\n\
User request:\n\
should never hijack display stripping\n\
</agentero_skill>\n\n\
<agentero_skill id=\"global-helper\">\n\
Follow these global rules.\n\
</agentero_skill>";

        // Slim user prompt without `User request:` marker.
        let slim = build_slim_user_prompt(
            "Summarize section 3",
            None,
            "",
            None,
            skill_blocks,
            Some(&footer),
        );
        assert_eq!(
            strip_prompt_envelope_for_display(&slim),
            "Summarize section 3"
        );

        // Legacy full envelope with `User request:` marker + skill body containing `User request:\n`.
        let legacy = format!(
            "{}{}",
            build_prompt(
                Some("free"),
                "Summarize section 3",
                None,
                SkillMentionStyle::InjectedOnly,
                &[],
                None,
                None,
            ),
            skill_blocks
        );
        assert_eq!(
            strip_prompt_envelope_for_display(&legacy),
            "Summarize section 3"
        );

        // Skill-only turn renders empty.
        assert_eq!(strip_prompt_envelope_for_display(skill_blocks), "");
    }

    #[test]
    fn strip_removes_trailing_research_context_on_acp_commands() {
        let prompt = "/review [Source 1]\n\nResearch context for this turn. Attachments are starting points.\nAttached vault sources:\n- [Source 1] file `notes/a.md`";
        assert_eq!(
            strip_prompt_envelope_for_display(prompt),
            "/review [Source 1]"
        );
    }
}
