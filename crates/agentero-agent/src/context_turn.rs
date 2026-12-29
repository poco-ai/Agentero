//! Attach one turn's context plan to the ACP prompt.

use agentero_core::features::context::{
    facts_from_anchors, plan_from_facts, render_prompt_block, render_slim_context_block,
    resolve_in_vault, ContextAnchor, ContextExpansion, ContextRequest, ContextSourceKind,
    SlimContextRender,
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
    /// Passive background source to remember for this session once the turn is sent.
    pub next_recorded_passive: Option<String>,
}

/// Session-scoped delta decision for passively auto-attached background files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PassiveDeltaPlan {
    pub slim_request: Option<ContextRequest>,
    pub passive_omitted: bool,
    pub passive_changed: bool,
    pub passive_cleared: bool,
    pub next_recorded_passive: Option<String>,
}

fn anchor_identity(anchor: &ContextAnchor) -> Option<String> {
    anchor
        .paper_path
        .as_deref()
        .or(anchor.file_path.as_deref())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// True when an anchor is purely a passively open background file/paper/dir
/// (no explicit `[Source N]`, annotation, quote, page, section, or line range).
fn is_pure_passive_anchor(anchor: &ContextAnchor) -> bool {
    anchor.passive
        && anchor.source.is_none()
        && anchor.annotation.is_none()
        && anchor.page.is_none()
        && anchor.section.is_none()
        && anchor.line_from.is_none()
        && anchor.line_to.is_none()
        && anchor.quote.as_deref().is_none_or(|q| q.trim().is_empty())
        && anchor
            .comment
            .as_deref()
            .is_none_or(|c| c.trim().is_empty())
        && anchor.before.as_deref().is_none_or(|b| b.trim().is_empty())
        && anchor.after.as_deref().is_none_or(|a| a.trim().is_empty())
        && anchor
            .translation
            .as_deref()
            .is_none_or(|t| t.trim().is_empty())
}

/// Compare the current turn's passive background anchor against the last
/// passive source announced on the same session.
///
/// - `prior_passive == None`: no turn recorded yet (new, restarted, forked, or compacted session).
/// - `prior_passive == Some(None)`: prior turn had no active passive file.
/// - `prior_passive == Some(Some(prev))`: prior turn announced `prev`.
pub(crate) fn plan_passive_delta(
    request: Option<&ContextRequest>,
    prior_passive: Option<Option<&str>>,
) -> PassiveDeltaPlan {
    let current_passive = request.and_then(|req| {
        req.anchors
            .iter()
            .find(|anchor| is_pure_passive_anchor(anchor))
            .and_then(anchor_identity)
    });

    match (prior_passive, current_passive) {
        (Some(Some(prev)), Some(curr)) if prev == curr => {
            let slim_request = request.and_then(|req| {
                let anchors: Vec<ContextAnchor> = req
                    .anchors
                    .iter()
                    .filter(|anchor| !is_pure_passive_anchor(anchor))
                    .cloned()
                    .collect();
                if anchors.is_empty() {
                    None
                } else {
                    Some(ContextRequest {
                        surface: req.surface,
                        question: req.question.clone(),
                        anchors,
                    })
                }
            });
            PassiveDeltaPlan {
                slim_request,
                passive_omitted: true,
                passive_changed: false,
                passive_cleared: false,
                next_recorded_passive: Some(curr),
            }
        }
        (Some(Some(_prev)), Some(curr)) => PassiveDeltaPlan {
            slim_request: request.cloned(),
            passive_omitted: false,
            passive_changed: true,
            passive_cleared: false,
            next_recorded_passive: Some(curr),
        },
        (Some(Some(prev)), None) => {
            // When the user explicitly `@`-mentions the same open file, the frontend
            // promotes it out of `passiveFilePath` into explicit sources. Do not emit
            // a spurious `Active file cleared.` notice in that case.
            let still_explicit = request.is_some_and(|req| {
                req.anchors.iter().any(|anchor| {
                    !is_pure_passive_anchor(anchor)
                        && anchor_identity(anchor).as_deref() == Some(prev)
                })
            });
            if still_explicit {
                PassiveDeltaPlan {
                    slim_request: request.cloned(),
                    passive_omitted: false,
                    passive_changed: false,
                    passive_cleared: false,
                    next_recorded_passive: Some(prev.to_string()),
                }
            } else {
                PassiveDeltaPlan {
                    slim_request: request.cloned(),
                    passive_omitted: false,
                    passive_changed: false,
                    passive_cleared: true,
                    next_recorded_passive: None,
                }
            }
        }
        (None | Some(None), Some(curr)) => PassiveDeltaPlan {
            slim_request: request.cloned(),
            passive_omitted: false,
            passive_changed: false,
            passive_cleared: false,
            next_recorded_passive: Some(curr),
        },
        (None | Some(None), None) => PassiveDeltaPlan {
            slim_request: request.cloned(),
            passive_omitted: false,
            passive_changed: false,
            passive_cleared: false,
            next_recorded_passive: None,
        },
    }
}

pub(crate) fn prepare_context_with_delta(
    vault_path: Option<&str>,
    cli: Option<&Path>,
    request: Option<&ContextRequest>,
    prior_passive: Option<Option<&str>>,
) -> PreparedContext {
    let delta = plan_passive_delta(request, prior_passive);
    let request = request.filter(|req| !req.anchors.is_empty());
    let slim_request = delta
        .slim_request
        .as_ref()
        .filter(|req| !req.anchors.is_empty());

    if request.is_none() && !delta.passive_cleared {
        return PreparedContext {
            slim_block: String::new(),
            block: String::new(),
            prefetched_sources: Vec::new(),
            prompt_only: false,
            next_recorded_passive: delta.next_recorded_passive,
        };
    }

    let vault = vault_path.map(PathBuf::from).filter(|path| path.is_dir());
    let expansion = if cli.is_none() || vault.is_none() {
        ContextExpansion::PromptOnly
    } else {
        ContextExpansion::Cli
    };

    let resolve = |req: &ContextRequest| match vault.as_deref() {
        Some(vault) => resolve_in_vault(vault, req, expansion).unwrap_or_else(|error| {
            log::warn!(target: "agentero::agent", "context resolve failed: {error}");
            plan_from_facts(
                &facts_from_anchors(&req.anchors),
                ContextExpansion::PromptOnly,
            )
        }),
        None => plan_from_facts(
            &facts_from_anchors(&req.anchors),
            ContextExpansion::PromptOnly,
        ),
    };

    let mut block = String::new();
    let mut paper_assets: HashMap<String, String> = HashMap::new();
    let mut prefetched_excerpt = String::new();
    let mut prefetched_sources = Vec::new();
    let mut prompt_only = false;
    let mut full_plan = None;

    if let Some(full_req) = request {
        let plan = resolve(full_req);
        prompt_only = plan.expansion == ContextExpansion::PromptOnly;
        block = render_prompt_block(&plan);
        if let Some(vault) = vault.as_deref() {
            if plan.expansion == ContextExpansion::PromptOnly {
                prefetched_sources =
                    prefetch(vault, &plan, &full_req.question, &mut prefetched_excerpt);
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
                    let attachment_pdfs: Vec<String> =
                        agentero_core::features::paper::capabilities::list_attachment_pdfs(&dir)
                            .into_iter()
                            .map(|rel| format!("{}/{rel}", source.path))
                            .collect();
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
                    if !attachment_pdfs.is_empty() {
                        block.push_str(&format!(
                            " Attachment PDFs: {}.",
                            attachment_pdfs.join(", ")
                        ));
                    }
                    if !(caps.has_tex || caps.has_paper_md || caps.has_pdf() || layout) {
                        block
                            .push_str(" Read metadata once and qualify abstract-only conclusions.");
                    }
                    paper_assets.insert(
                        source.path.clone(),
                        compact_paper_assets(
                            caps.has_tex,
                            caps.has_paper_md,
                            caps.has_pdf(),
                            layout,
                            &attachment_pdfs,
                        ),
                    );
                }
            }
        }
        full_plan = Some(plan);
    }

    let mut slim_block = if let Some(slim_req) = slim_request {
        let owned_plan;
        let slim_plan = match (!delta.passive_omitted, full_plan.as_ref()) {
            (true, Some(plan)) => plan,
            _ => {
                owned_plan = resolve(slim_req);
                &owned_plan
            }
        };
        let mut rendered = render_slim_context_block(
            slim_plan,
            &SlimContextRender {
                paper_assets: (!paper_assets.is_empty()).then_some(&paper_assets),
                passive_changed: delta.passive_changed,
            },
        );
        if !prefetched_excerpt.is_empty() && slim_plan.expansion == ContextExpansion::PromptOnly {
            rendered.push_str(&prefetched_excerpt);
        }
        rendered
    } else {
        String::new()
    };

    if delta.passive_cleared {
        if !slim_block.is_empty() {
            slim_block.push('\n');
        }
        slim_block.push_str("Active file cleared.");
    }

    PreparedContext {
        slim_block,
        block,
        prefetched_sources,
        prompt_only,
        next_recorded_passive: delta.next_recorded_passive,
    }
}

fn compact_paper_assets(
    has_tex: bool,
    has_paper_md: bool,
    has_pdf: bool,
    layout: bool,
    attachment_pdfs: &[String],
) -> String {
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
    let mut summary = if present.is_empty() {
        "abstract-only; read metadata once and qualify conclusions".to_string()
    } else {
        present.join(", ")
    };
    if !attachment_pdfs.is_empty() {
        summary.push_str(&format!(
            "; attachment PDFs: {}",
            attachment_pdfs.join(", ")
        ));
    }
    summary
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
/// shows only what the user typed. Ignores any `User request:\n` appearing
/// inside trailing `<agentero_context>...</agentero_context>` blocks.
pub(crate) fn insert_context_block(prompt: &str, block: &str) -> String {
    let block = block.trim();
    if block.is_empty() {
        return prompt.to_string();
    }
    const MARKER: &str = crate::prompt::envelope::USER_REQUEST_MARKER;
    let search_end = prompt
        .to_ascii_lowercase()
        .find(crate::prompt::envelope::CONTEXT_TAG_OPEN)
        .unwrap_or(prompt.len());
    match prompt[..search_end].rfind(MARKER) {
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
    use super::{insert_context_block, plan_passive_delta, prepare_context_with_delta};
    use agentero_core::features::context::{
        ContextAnchor, ContextAnchorKind, ContextRequest, ContextSurface,
    };

    fn passive_file_req(path: &str) -> ContextRequest {
        ContextRequest {
            surface: ContextSurface::Sidebar,
            question: String::new(),
            anchors: vec![ContextAnchor {
                kind: ContextAnchorKind::Mention,
                file_path: Some(path.into()),
                passive: true,
                ..ContextAnchor::default()
            }],
        }
    }

    #[test]
    fn evidence_stays_above_the_user_request() {
        let prompt = "You are an assistant.\n\nUser request:\nwhat does this mean?";
        let out = insert_context_block(prompt, "Paper ref: attention\nTitle: Attention");
        let evidence = out.find("Paper ref: attention").unwrap();
        let request = out.find("User request:\n").unwrap();
        assert!(evidence < request);
        assert!(out.ends_with("what does this mean?"));
    }

    #[test]
    fn passive_delta_omits_unchanged_file_and_announces_changes_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/a.md"), "a").unwrap();
        std::fs::write(dir.path().join("notes/b.md"), "b").unwrap();
        let vault = dir.path().to_str().unwrap();
        let fake_cli = std::path::Path::new("/usr/local/bin/agentero-cli");

        // Turn 1 (fresh session): announces active file.
        let req_a = passive_file_req("notes/a.md");
        let turn1 = prepare_context_with_delta(Some(vault), Some(fake_cli), Some(&req_a), None);
        assert_eq!(turn1.slim_block, "Active file (background): `notes/a.md`");
        assert_eq!(turn1.next_recorded_passive.as_deref(), Some("notes/a.md"));

        // Turn 2 (same open file): slim block is completely empty!
        let turn2 = prepare_context_with_delta(
            Some(vault),
            Some(fake_cli),
            Some(&req_a),
            Some(Some("notes/a.md")),
        );
        assert!(turn2.slim_block.is_empty());
        assert_eq!(turn2.next_recorded_passive.as_deref(), Some("notes/a.md"));

        // Turn 3 (switched open file): announces change.
        let req_b = passive_file_req("notes/b.md");
        let turn3 = prepare_context_with_delta(
            Some(vault),
            Some(fake_cli),
            Some(&req_b),
            Some(Some("notes/a.md")),
        );
        assert_eq!(
            turn3.slim_block,
            "Active file changed (background): `notes/b.md`"
        );
        assert_eq!(turn3.next_recorded_passive.as_deref(), Some("notes/b.md"));

        // Turn 4 (file closed / auto-attach turned off): announces cleared once.
        let turn4 =
            prepare_context_with_delta(Some(vault), Some(fake_cli), None, Some(Some("notes/b.md")));
        assert_eq!(turn4.slim_block, "Active file cleared.");
        assert_eq!(turn4.next_recorded_passive, None);

        // Turn 5 (still no open file): silent.
        let turn5 = prepare_context_with_delta(Some(vault), Some(fake_cli), None, Some(None));
        assert!(turn5.slim_block.is_empty());
        assert_eq!(turn5.next_recorded_passive, None);
    }

    #[test]
    fn insert_context_block_ignores_marker_inside_trailing_agentero_context() {
        let slim = "Summarize [Source 1]\n\n<agentero_context>\nQuoted text:\n> User request:\n> nested\n</agentero_context>";
        let out = insert_context_block(slim, "Earlier turns in this conversation:\nUser: hi");
        assert!(out.starts_with(
            "Earlier turns in this conversation:\nUser: hi\n\nUser request:\nSummarize [Source 1]"
        ));
    }

    #[test]
    fn passive_delta_does_not_clear_when_open_file_is_explicitly_mentioned() {
        let explicit_a = ContextRequest {
            surface: ContextSurface::Sidebar,
            question: String::new(),
            anchors: vec![ContextAnchor {
                kind: ContextAnchorKind::Mention,
                file_path: Some("notes/a.md".into()),
                source: Some(1),
                passive: false,
                ..ContextAnchor::default()
            }],
        };
        let delta = plan_passive_delta(Some(&explicit_a), Some(Some("notes/a.md")));
        assert!(!delta.passive_cleared);
        assert!(!delta.passive_changed);
        assert_eq!(delta.next_recorded_passive.as_deref(), Some("notes/a.md"));
    }

    #[test]
    fn paper_context_lists_attachment_pdfs_when_present() {
        let dir = tempfile::tempdir().unwrap();
        let paper_dir = dir.path().join("papers/p1");
        std::fs::create_dir_all(paper_dir.join("attachments")).unwrap();
        std::fs::write(paper_dir.join("p1.pdf"), b"%PDF").unwrap();
        std::fs::write(paper_dir.join("PAPER.md"), "# Demo\n").unwrap();
        std::fs::write(paper_dir.join("attachments/Online Appendix.pdf"), b"%PDF").unwrap();
        let record = agentero_core::features::paper::catalog::papers::PaperRecord::local_pdf(
            "p1".into(),
            "Demo Paper".into(),
        )
        .at_path("papers/p1");
        agentero_core::features::paper::catalog::papers::upsert_paper(dir.path(), &record).unwrap();

        let vault = dir.path().to_str().unwrap();
        let fake_cli = std::path::Path::new("/usr/local/bin/agentero-cli");
        let req = passive_file_req("papers/p1");
        let ctx = prepare_context_with_delta(Some(vault), Some(fake_cli), Some(&req), None);
        assert!(ctx
            .block
            .contains("Attachment PDFs: papers/p1/attachments/Online Appendix.pdf."));
        assert!(ctx
            .slim_block
            .contains("attachment PDFs: papers/p1/attachments/Online Appendix.pdf"));
    }
}
