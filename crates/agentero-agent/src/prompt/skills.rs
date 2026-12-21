use crate::models::{AgentSkill, AgentTemplate};
use agentero_core::error::AppError;
use agentero_core::frontmatter::{frontmatter_block, scalar_field, strip_frontmatter};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_SKILL_BYTES: u64 = 64 * 1024;
const MAX_SELECTED_SKILLS: usize = 5;

/// Delimiters for host-injected `<agentero_skill ...>...</agentero_skill>` blocks.
pub const SKILL_TAG_OPEN: &str = "<agentero_skill";
pub const SKILL_TAG_CLOSE: &str = "</agentero_skill>";

/// How a given Agent CLI expects skills to be activated in the **user-visible prompt**.
///
/// When an ACP agent advertises a selected skill in `available_commands` and supports
/// native triggering (`Dollar` / `Slash`), Agentero emits only the native trigger word
/// without duplicating `SKILL.md` in the prompt. Otherwise, Agentero strips YAML
/// frontmatter and injects a structured `<agentero_skill>` block without emitting an
/// invalid trigger prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillMentionStyle {
    /// Codex (and similar): `$paper-reader`
    Dollar,
    /// Claude Code style slash skills / commands: `/paper-reader`
    Slash,
    /// No native trigger — Agentero injects body only; do not pretend `$`/`/` activate anything.
    InjectedOnly,
}

/// Map Agentero agent template → native skill mention style.
pub fn skill_mention_style(template: &AgentTemplate) -> SkillMentionStyle {
    match template {
        AgentTemplate::CodexAcp => SkillMentionStyle::Dollar,
        // pi-acp exposes skills as `/skill:<name>`, so a bare `/<name>` would name a
        // command that does not exist; built-in Zhihu has no skill mechanism at all.
        // The Agentero harness indexes Vault skills itself and reads them on demand.
        AgentTemplate::Pi | AgentTemplate::Zhihu | AgentTemplate::Agentero => {
            SkillMentionStyle::InjectedOnly
        }
        // All other agents use slash-style skill mentions when advertised natively.
        AgentTemplate::ClaudeAcp
        | AgentTemplate::AntigravityAcp
        | AgentTemplate::Opencode
        | AgentTemplate::Hermes
        | AgentTemplate::CursorAgent
        | AgentTemplate::QoderCli
        | AgentTemplate::QoderCn
        | AgentTemplate::GrokBuild
        | AgentTemplate::Dsh
        | AgentTemplate::KimiCode
        | AgentTemplate::Zcode
        | AgentTemplate::MinimaxCode
        | AgentTemplate::MimoCode
        | AgentTemplate::Codebuddy
        | AgentTemplate::Custom => SkillMentionStyle::Slash,
    }
}

/// Normalize an ACP command or skill name for identity matching.
///
/// Mirrors frontend `normalizeAcpCommandName`: trim surrounding whitespace,
/// strip any leading `/` or `$` trigger prefixes, and fold ASCII case.
pub fn normalize_acp_command_name(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['/', '$'])
        .to_ascii_lowercase()
}

/// Result of splitting explicitly selected `skill_ids` into skills natively
/// supported by the active ACP agent versus skills requiring host fallback
/// injection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillDispatchPlan {
    /// Skills advertised in the agent's `available_commands` for a native-trigger style.
    pub native_ids: Vec<String>,
    /// Skills not advertised natively (or on `InjectedOnly` / cold-start turns).
    pub injected_ids: Vec<String>,
}

/// Partition selected skills by whether the active ACP agent natively supports
/// each skill via `available_commands` (entries normalized via
/// [`normalize_acp_command_name`]).
pub fn plan_skill_dispatch(
    skill_ids: &[String],
    style: SkillMentionStyle,
    available_commands: &HashSet<String>,
) -> Result<SkillDispatchPlan, AppError> {
    if skill_ids.len() > MAX_SELECTED_SKILLS {
        return Err(AppError::message(format!(
            "at most {MAX_SELECTED_SKILLS} skills can be used in one prompt"
        )));
    }
    let supports_native = matches!(style, SkillMentionStyle::Dollar | SkillMentionStyle::Slash);
    let mut seen = HashSet::new();
    let mut native_ids = Vec::new();
    let mut injected_ids = Vec::new();
    for id in skill_ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        let normalized = normalize_acp_command_name(id);
        if supports_native && !normalized.is_empty() && available_commands.contains(&normalized) {
            native_ids.push(id.clone());
        } else {
            injected_ids.push(id.clone());
        }
    }
    Ok(SkillDispatchPlan {
        native_ids,
        injected_ids,
    })
}

/// Format a single skill id the way this agent expects (or a neutral label).
pub fn format_skill_mention(skill_id: &str, style: SkillMentionStyle) -> String {
    match style {
        SkillMentionStyle::Dollar => format!("${skill_id}"),
        SkillMentionStyle::Slash => format!("/{skill_id}"),
        SkillMentionStyle::InjectedOnly => format!("skill:{skill_id}"),
    }
}

/// Leading user-prompt line(s) that activate native skills when applicable.
/// Empty for InjectedOnly (body injection carries the instructions).
pub fn skill_activation_prefix(skill_ids: &[String], style: SkillMentionStyle) -> String {
    if skill_ids.is_empty() {
        return String::new();
    }
    match style {
        SkillMentionStyle::Dollar | SkillMentionStyle::Slash => {
            let mentions: Vec<String> = skill_ids
                .iter()
                .map(|id| format_skill_mention(id, style))
                .collect();
            format!("{}\n\n", mentions.join(" "))
        }
        SkillMentionStyle::InjectedOnly => String::new(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillSource {
    /// Vault-local `.agents/skills/<id>/SKILL.md` (including mirrored remote
    /// `work_root`, whose agent cwd is the remote vault containing the same
    /// `.agents/skills/<id>` tree).
    Vault,
    /// User-global directories under `$HOME` (`~/.agents/skills`,
    /// `$CODEX_HOME/skills`, `~/.claude/skills`). Never expose host paths or
    /// encourage scanning `$HOME` (`VAULT_BOUNDARY` / macOS TCC).
    Global,
}

#[derive(Debug, Clone)]
struct SkillCandidate {
    id: String,
    path: PathBuf,
    source: SkillSource,
}

fn skill_roots(vault_path: Option<&str>) -> Vec<(PathBuf, SkillSource)> {
    let mut roots = Vec::new();
    // Vault-local skills first (highest priority when same id exists later roots are skipped).
    if let Some(vault) = vault_path.map(Path::new).filter(|path| path.is_dir()) {
        roots.push((vault.join(".agents/skills"), SkillSource::Vault));
    }
    if let Some(home) = dirs::home_dir() {
        roots.push((home.join(".agents/skills"), SkillSource::Global));
        roots.push((
            std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"))
                .join("skills"),
            SkillSource::Global,
        ));
        // Claude Code / Claude Desktop user skills (e.g. paper-reader).
        roots.push((home.join(".claude/skills"), SkillSource::Global));
    }
    roots
}

fn parse_skill_metadata(content: &str, fallback_name: &str) -> (String, String) {
    let Some(front_matter) = frontmatter_block(content) else {
        return (fallback_name.to_string(), String::new());
    };
    let name = scalar_field(front_matter, "name").unwrap_or_else(|| fallback_name.to_string());
    let description = scalar_field(front_matter, "description").unwrap_or_default();
    (name, description)
}

fn skill_candidates_from_roots(roots: &[(PathBuf, SkillSource)]) -> Vec<SkillCandidate> {
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for (root, source) in roots {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let path = entry.path().join("SKILL.md");
            if path.is_file() {
                candidates.push(SkillCandidate {
                    id,
                    path,
                    source: *source,
                });
            }
        }
    }
    candidates
}

fn skill_candidates(vault_path: Option<&str>) -> Vec<SkillCandidate> {
    skill_candidates_from_roots(&skill_roots(vault_path))
}

pub fn list_agent_skills(vault_path: Option<&str>) -> Vec<AgentSkill> {
    skill_candidates(vault_path)
        .into_iter()
        .filter_map(|candidate| {
            let content = fs::read_to_string(candidate.path).ok()?;
            let (name, description) = parse_skill_metadata(&content, &candidate.id);
            Some(AgentSkill {
                id: candidate.id,
                name,
                description,
            })
        })
        .collect()
}

fn escape_xml_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn format_skill_block(skill_id: &str, source: SkillSource, raw_content: &str) -> String {
    let body = strip_frontmatter(raw_content).trim();
    let attr_id = escape_xml_attr(skill_id);
    match source {
        SkillSource::Vault => {
            let rel_base = format!(".agents/skills/{skill_id}");
            let rel_path = format!("{rel_base}/SKILL.md");
            let attr_path = escape_xml_attr(&rel_path);
            let attr_base = escape_xml_attr(&rel_base);
            let resource_hint = format!(
                "If these instructions reference relative files (such as `references/`, `scripts/`, or `assets/`), \
                 read them on demand relative to `{rel_base}`."
            );
            if body.is_empty() {
                format!(
                    "{SKILL_TAG_OPEN} id=\"{attr_id}\" path=\"{attr_path}\" base_dir=\"{attr_base}\">\n\
                     {resource_hint}\n\
                     {SKILL_TAG_CLOSE}"
                )
            } else {
                format!(
                    "{SKILL_TAG_OPEN} id=\"{attr_id}\" path=\"{attr_path}\" base_dir=\"{attr_base}\">\n\
                     {resource_hint}\n\n\
                     {body}\n\
                     {SKILL_TAG_CLOSE}"
                )
            }
        }
        SkillSource::Global => {
            if body.is_empty() {
                format!("{SKILL_TAG_OPEN} id=\"{attr_id}\">\n{SKILL_TAG_CLOSE}")
            } else {
                format!("{SKILL_TAG_OPEN} id=\"{attr_id}\">\n{body}\n{SKILL_TAG_CLOSE}")
            }
        }
    }
}

fn load_skill_instructions_from_roots(
    skill_ids: &[String],
    roots: &[(PathBuf, SkillSource)],
) -> Result<String, AppError> {
    if skill_ids.is_empty() {
        return Ok(String::new());
    }
    if skill_ids.len() > MAX_SELECTED_SKILLS {
        return Err(AppError::message(format!(
            "at most {MAX_SELECTED_SKILLS} skills can be used in one prompt"
        )));
    }
    let candidates = skill_candidates_from_roots(roots);
    let mut blocks = Vec::with_capacity(skill_ids.len());
    for skill_id in skill_ids {
        let Some(candidate) = candidates.iter().find(|c| c.id == *skill_id) else {
            return Err(AppError::message(format!(
                "local skill `{skill_id}` was not found"
            )));
        };
        let metadata = fs::metadata(&candidate.path).map_err(AppError::Io)?;
        if metadata.len() > MAX_SKILL_BYTES {
            return Err(AppError::message(format!(
                "local skill `{skill_id}` exceeds {MAX_SKILL_BYTES} bytes"
            )));
        }
        let content = fs::read_to_string(&candidate.path).map_err(AppError::Io)?;
        blocks.push(format_skill_block(skill_id, candidate.source, &content));
    }
    Ok(format!("\n\n{}", blocks.join("\n\n")))
}

/// Load `SKILL.md` bodies for skills requiring host fallback injection,
/// stripping YAML frontmatter and wrapping each in `<agentero_skill ...>`.
pub fn load_skill_instructions(
    skill_ids: &[String],
    vault_path: Option<&str>,
) -> Result<String, AppError> {
    if skill_ids.is_empty() {
        return Ok(String::new());
    }
    load_skill_instructions_from_roots(skill_ids, &skill_roots(vault_path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentTemplate;

    #[test]
    fn parses_skill_front_matter() {
        let (name, description) = parse_skill_metadata(
            "---\nname: example\ndescription: Useful instructions\n---\n# Body",
            "fallback",
        );
        assert_eq!(name, "example");
        assert_eq!(description, "Useful instructions");
    }

    #[test]
    fn paper_reader_description_distinguishes_saved_notes_from_chat() {
        let bundled =
            include_str!("../../../../templates/vault/.agents/skills/paper-reader/SKILL.md");
        let (name, description) = parse_skill_metadata(bundled, "paper-reader");
        assert_eq!(name, "paper-reader");
        assert!(description.contains("明确要求保存"));
        assert!(description.contains("仅聊天讲解时无需加载"));
        assert!(description.contains("NOTES.md"));
    }

    #[test]
    fn parses_bundled_paper_html_explainer_skill() {
        let bundled = include_str!(
            "../../../../templates/vault/.agents/skills/paper-html-explainer/SKILL.md"
        );
        assert!(
            (bundled.len() as u64) <= MAX_SKILL_BYTES,
            "paper-html-explainer SKILL.md exceeds MAX_SKILL_BYTES"
        );
        let (name, description) = parse_skill_metadata(bundled, "paper-html-explainer");
        assert_eq!(name, "paper-html-explainer");
        assert!(description.contains("HTML"));
        // The folded YAML description spans several lines.
        assert!(description.contains("research paper in Agentero"));
        assert!(description.ends_with("sandboxed HTML preview."));
    }

    #[test]
    fn codex_uses_dollar_mentions() {
        assert_eq!(
            skill_mention_style(&AgentTemplate::CodexAcp),
            SkillMentionStyle::Dollar
        );
        assert_eq!(
            format_skill_mention("paper-reader", SkillMentionStyle::Dollar),
            "$paper-reader"
        );
    }

    #[test]
    fn claude_uses_slash_mentions() {
        assert_eq!(
            skill_mention_style(&AgentTemplate::ClaudeAcp),
            SkillMentionStyle::Slash
        );
        assert_eq!(
            format_skill_mention("paper-reader", SkillMentionStyle::Slash),
            "/paper-reader"
        );
    }

    #[test]
    fn generic_agents_use_slash_mentions() {
        assert_eq!(
            skill_mention_style(&AgentTemplate::Opencode),
            SkillMentionStyle::Slash
        );
        assert!(
            skill_activation_prefix(&["paper-reader".into()], SkillMentionStyle::Slash)
                .contains("/paper-reader")
        );
    }

    #[test]
    fn pi_and_zhihu_are_injected_only() {
        assert_eq!(
            skill_mention_style(&AgentTemplate::Pi),
            SkillMentionStyle::InjectedOnly
        );
        assert_eq!(
            skill_mention_style(&AgentTemplate::Zhihu),
            SkillMentionStyle::InjectedOnly
        );
    }

    #[test]
    fn normalize_acp_command_name_strips_prefixes_and_folds_case() {
        assert_eq!(normalize_acp_command_name("$paper-reader"), "paper-reader");
        assert_eq!(normalize_acp_command_name("/$Paper-Reader"), "paper-reader");
        assert_eq!(normalize_acp_command_name("  /summary  "), "summary");
        assert_eq!(
            normalize_acp_command_name("$$deep-research"),
            "deep-research"
        );
        assert_eq!(normalize_acp_command_name("/$"), "");
    }

    #[test]
    fn plan_skill_dispatch_splits_native_and_injected_per_skill() {
        let available: HashSet<String> = ["paper-reader", "deep-research"]
            .into_iter()
            .map(String::from)
            .collect();
        let selected = vec![
            "paper-reader".to_string(),
            "global-helper".to_string(),
            "Paper-Reader".to_string(),
        ];

        // Dollar / Slash agents use native trigger only for advertised skills.
        let plan = plan_skill_dispatch(&selected, SkillMentionStyle::Dollar, &available)
            .expect("valid plan");
        assert_eq!(plan.native_ids, vec!["paper-reader", "Paper-Reader"]);
        assert_eq!(plan.injected_ids, vec!["global-helper"]);

        // Cold start (empty available_commands) falls back to host injection without trigger.
        let cold = plan_skill_dispatch(&selected, SkillMentionStyle::Slash, &HashSet::new())
            .expect("cold start plan");
        assert!(cold.native_ids.is_empty());
        assert_eq!(
            cold.injected_ids,
            vec!["paper-reader", "global-helper", "Paper-Reader"]
        );

        // InjectedOnly agents (Pi / Zhihu) never emit native triggers even if advertised.
        let injected_only =
            plan_skill_dispatch(&selected, SkillMentionStyle::InjectedOnly, &available)
                .expect("injected-only plan");
        assert!(injected_only.native_ids.is_empty());
        assert_eq!(injected_only.injected_ids.len(), 3);
    }

    #[test]
    fn plan_skill_dispatch_enforces_max_selected_skills() {
        let too_many: Vec<String> = (0..=MAX_SELECTED_SKILLS)
            .map(|i| format!("skill-{i}"))
            .collect();
        let err = plan_skill_dispatch(&too_many, SkillMentionStyle::Dollar, &HashSet::new())
            .expect_err("should reject > MAX_SELECTED_SKILLS");
        assert!(err.to_string().contains("at most"));
    }

    #[test]
    fn load_skill_instructions_strips_frontmatter_and_tags_vault_vs_global() {
        let vault_root = tempfile::tempdir().unwrap();
        let global_root = tempfile::tempdir().unwrap();

        let vault_skill_dir = vault_root.path().join("paper-reader");
        fs::create_dir_all(&vault_skill_dir).unwrap();
        fs::write(
            vault_skill_dir.join("SKILL.md"),
            "---\nname: paper-reader\ndescription: >-\n  Read papers.\n---\n\n# Vault Paper Reader\nSee references/guide.md.\n",
        )
        .unwrap();

        // Same id in global should be shadowed by vault.
        let global_shadow_dir = global_root.path().join("paper-reader");
        fs::create_dir_all(&global_shadow_dir).unwrap();
        fs::write(
            global_shadow_dir.join("SKILL.md"),
            "---\nname: paper-reader\n---\n# Global Shadow\n",
        )
        .unwrap();

        let global_only_dir = global_root.path().join("my-global");
        fs::create_dir_all(&global_only_dir).unwrap();
        fs::write(
            global_only_dir.join("SKILL.md"),
            "---\nname: my-global\ndescription: Personal\n---\n# Global Body\nFollow me.\n",
        )
        .unwrap();

        let roots = vec![
            (vault_root.path().to_path_buf(), SkillSource::Vault),
            (global_root.path().to_path_buf(), SkillSource::Global),
        ];

        let rendered = load_skill_instructions_from_roots(
            &["paper-reader".into(), "my-global".into()],
            &roots,
        )
        .expect("loads both skills");

        assert!(rendered.starts_with("\n\n<agentero_skill "));
        assert!(!rendered.contains("## Active local skills"));
        assert!(!rendered.contains("description:"));
        assert!(!rendered.contains("Global Shadow"));

        // Vault skill carries relative path, base_dir, and Tier-3 guidance.
        assert!(rendered.contains(
            "<agentero_skill id=\"paper-reader\" path=\".agents/skills/paper-reader/SKILL.md\" base_dir=\".agents/skills/paper-reader\">"
        ));
        assert!(rendered.contains("references/"));
        assert!(rendered.contains("scripts/"));
        assert!(rendered.contains("assets/"));
        assert!(rendered.contains("# Vault Paper Reader\nSee references/guide.md."));

        // Global skill carries id only, without path/base_dir or host path leakage.
        assert!(rendered.contains(
            "<agentero_skill id=\"my-global\">\n# Global Body\nFollow me.\n</agentero_skill>"
        ));
        assert!(!rendered.contains(&global_root.path().display().to_string()));
    }
}
