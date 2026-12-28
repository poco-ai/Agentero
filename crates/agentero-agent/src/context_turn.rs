//! Attach one turn's context plan to the ACP prompt.

use agentero_core::features::context::{
    facts_from_anchors, plan_from_facts, render_prompt_block, render_slim_context_block,
    resolve_in_vault, ContextExpansion, ContextRequest, ContextSourceKind, SlimContextRender,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// What `run_once` needs from the context layer. Absent when the turn has no anchors.
pub(crate) struct PreparedContext {
    /// Compact context block for trailing `<agentero_context>` when ACP `systemPrompt` is active.
    pub slim_block: String,
    /// Full context block with static prose for fallback / ACP-command paths.
    pub block: String,
    pub prefetched_sources: Vec<String>,
    pub prompt_only: bool,
}

pub(crate) fn prepare_context(
    vault_path: Option<&str>,
    cli: Option<&Path>,
    request: Option<&ContextRequest>,
) -> PreparedContext {
    prepare_context_with_options(vault_path, cli, request, false)
}

pub(crate) fn prepare_context_with_options(
    vault_path: Option<&str>,
    cli: Option<&Path>,
    request: Option<&ContextRequest>,
    passive_changed: bool,
) -> PreparedContext {
    let Some(request) = request.filter(|request| !request.anchors.is_empty()) else {
        return PreparedContext {
            slim_block: String::new(),
            block: String::new(),
            prefetched_sources: Vec::new(),
            prompt_only: false,
        };
    };
    let vault = vault_path.map(PathBuf::from).filter(|path| path.is_dir());
    let expansion = if cli.is_none() || vault.is_none() {
        ContextExpansion::PromptOnly
    } else {
        ContextExpansion::Cli
    };
    let plan = match vault.as_deref() {
        Some(vault) => resolve_in_vault(vault, request, expansion).unwrap_or_else(|error| {
            log::warn!(target: "agentero::agent", "context resolve failed: {error}");
            plan_from_facts(
                &facts_from_anchors(&request.anchors),
                ContextExpansion::PromptOnly,
            )
        }),
        None => plan_from_facts(
            &facts_from_anchors(&request.anchors),
            ContextExpansion::PromptOnly,
        ),
    };
    let mut block = render_prompt_block(&plan);
    let mut paper_assets: HashMap<String, String> = HashMap::new();
    let mut prefetched_excerpt = String::new();
    let mut prefetched_sources = Vec::new();
    if let Some(vault) = vault.as_deref() {
        if plan.expansion == ContextExpansion::PromptOnly {
            prefetched_sources = prefetch(vault, &plan, &request.question, &mut prefetched_excerpt);
            block.push_str(&prefetched_excerpt);
        }
        for source in &plan.sources {
            if source.kind != ContextSourceKind::Paper {
                continue;
            }
            let dir = vault.join(&source.path);
            if dir.is_dir() {
                let caps = agentero_core::features::paper::capabilities::probe_paper_caps(&dir);
                let layout = dir.join("source/layout.json").is_file();
                let label = if plan.sources.len() == 1 {
                    "Assets"
                } else {
                    &source.path
                };
                block.push_str(&format!(
                    "\n{label}: TeX={}, PAPER.md={}, PDF={}, layout={layout}.",
                    caps.has_tex,
                    caps.has_paper_md,
                    caps.has_pdf()
                ));
                if !(caps.has_tex || caps.has_paper_md || caps.has_pdf() || layout) {
                    block.push_str(" Read metadata once and qualify abstract-only conclusions.");
                }
                paper_assets.insert(
                    source.path.clone(),
                    compact_paper_assets(caps.has_tex, caps.has_paper_md, caps.has_pdf(), layout),
                );
            }
        }
    }
    let mut slim_block = render_slim_context_block(
        &plan,
        &SlimContextRender {
            paper_assets: (!paper_assets.is_empty()).then_some(&paper_assets),
            passive_changed,
        },
    );
    if !prefetched_excerpt.is_empty() {
        slim_block.push_str(&prefetched_excerpt);
    }
    PreparedContext {
        slim_block,
        block,
        prefetched_sources,
        prompt_only: plan.expansion == ContextExpansion::PromptOnly,
    }
}

fn compact_paper_assets(has_tex: bool, has_paper_md: bool, has_pdf: bool, layout: bool) -> String {
    let mut present = Vec::new();
    if has_tex {
        present.push("TeX");
    }
    if has_paper_md {
        present.push("PAPER.md");
    }
    if has_pdf {
        present.push("PDF");
    }
    if layout {
        present.push("layout");
    }
    if present.is_empty() {
        "abstract-only; read metadata once and qualify conclusions".to_string()
    } else {
        present.join(", ")
    }
}

/// Include a small amount of real text for prompt-only providers with a local vault.
fn prefetch(
    vault: &Path,
    plan: &agentero_core::features::context::ContextPlan,
    question: &str,
    block: &mut String,
) -> Vec<String> {
    use agentero_core::features::evidence;
    const EXCERPT: usize = 280;
    let mut sources = Vec::new();
    for item in plan.immediate.iter().take(2) {
        let is_directory = item.directory_path.is_some();
        let Some(path) = item
            .file_path
            .as_ref()
            .or(item.paper_path.as_ref())
            .or(item.directory_path.as_ref())
        else {
            continue;
        };
        let (result, cards) = if is_directory {
            if question.trim().is_empty() {
                continue;
            }
            (
                evidence::search(
                    vault,
                    evidence::SearchInput {
                        query: question.into(),
                        scope: vec![path.clone()],
                        limit: Some(1),
                        ..Default::default()
                    },
                ),
                "items",
            )
        } else {
            let mut input = evidence::ReadInput {
                source: path.clone(),
                max_chars: Some(EXCERPT),
                ..Default::default()
            };
            if let Some(line) = item.line_from {
                input.lines = Some(format!("{line}-{}", item.line_to.unwrap_or(line)));
            } else if let Some(page) = item.page {
                input.pages = Some(vec![page]);
            } else {
                input.section = item.section.clone();
            }
            (evidence::read(vault, input, true), "evidence")
        };
        let Ok(value) = result else {
            continue;
        };
        if let Some(card) = value[cards].as_array().and_then(|rows| rows.first()) {
            if let (Some(excerpt), Some(cite)) = (card["excerpt"].as_str(), card["cite"].as_str()) {
                if excerpt.is_empty() || sources.iter().any(|s| s == cite) {
                    continue;
                }
                let excerpt = excerpt.chars().take(EXCERPT).collect::<String>();
                block.push_str(&format!(
                    "\nEvidence from {path} ({cite}):\n> {}\n",
                    excerpt.replace('\n', "\n> ")
                ));
                sources.push(cite.to_owned());
            }
        }
    }
    sources
}

/// Insert the evidence block before the human request so chat history still
/// shows only what the user typed.
pub(crate) fn insert_context_block(prompt: &str, block: &str) -> String {
    let block = block.trim();
    if block.is_empty() {
        return prompt.to_string();
    }
    const MARKER: &str = crate::prompt::envelope::USER_REQUEST_MARKER;
    match prompt.rfind(MARKER) {
        Some(index) => {
            let mut out = String::with_capacity(prompt.len() + block.len() + 2);
            out.push_str(&prompt[..index]);
            out.push_str(block);
            out.push_str("\n\n");
            out.push_str(&prompt[index..]);
            out
        }
        None => format!("{block}\n\n{MARKER}{prompt}"),
    }
}

#[cfg(test)]
mod tests {
    use super::insert_context_block;

    #[test]
    fn evidence_stays_above_the_user_request() {
        let prompt = "You are an assistant.\n\nUser request:\nwhat does this mean?";
        let out = insert_context_block(prompt, "Paper ref: attention\nTitle: Attention");
        let evidence = out.find("Paper ref: attention").unwrap();
        let request = out.find("User request:\n").unwrap();
        assert!(evidence < request);
        assert!(out.ends_with("what does this mean?"));
    }
}
