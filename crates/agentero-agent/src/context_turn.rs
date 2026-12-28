//! Attach one turn's context plan to the ACP prompt and bind its local evidence CLI.

use agentero_core::features::context::{
    facts_from_anchors, plan_from_facts, render_prompt_block, resolve_in_vault, resume_allowed,
    session_fingerprint, ContextExpansion, ContextGrant, ContextMode, ContextRequest,
    GRANT_SCHEMA_VERSION,
};
use std::path::{Path, PathBuf};

/// What `run_once` needs from the context layer. Absent when the turn has no anchors.
pub(crate) struct PreparedContext {
    pub block: String,
    pub grant: Option<ContextGrant>,
    pub whole_paper: bool,
    pub prefetched_sources: Vec<String>,
    pub fingerprint: Option<String>,
    pub prompt_only: bool,
    pub vault: Option<PathBuf>,
    /// A warm ACP process cannot acquire a new environment. Do not reuse it.
    pub skip_warm_pool: bool,
    pub resume_session_id: Option<String>,
}

pub(crate) fn first_read(exe: &Path, vault: &str, token: &str, paper: &str) -> String {
    use agentero_core::features::context::{CLI_GRANT_ENV, VAULT_ENV};
    #[cfg(not(windows))]
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    #[cfg(windows)]
    let quote = |s: &str| format!("'{}'", s.replace('\'', "''"));
    let short_cmd = exe
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("agentero-cli");
    #[cfg(not(windows))]
    let isolated = format!(
        "{CLI_GRANT_ENV}={} {VAULT_ENV}={} {}",
        quote(token),
        quote(vault),
        quote(&exe.to_string_lossy()),
    );
    #[cfg(windows)]
    let isolated = format!(
        "$env:{CLI_GRANT_ENV}={}; $env:{VAULT_ENV}={}; & {}",
        quote(token),
        quote(vault),
        quote(&exe.to_string_lossy()),
    );
    format!(
        "{short_cmd} read {} --json\n(Env and CLI are pre-loaded; only if your shell isolates env/PATH, prefix: {isolated})",
        quote(paper)
    )
}

pub(crate) fn prepare_context(
    runtime_session_id: &str,
    vault_path: Option<&str>,
    cli: Option<&Path>,
    request: Option<&ContextRequest>,
    resume_session_id: Option<String>,
) -> PreparedContext {
    let Some(request) = request.filter(|request| !request.anchors.is_empty()) else {
        return PreparedContext {
            block: String::new(),
            grant: None,
            whole_paper: false,
            prefetched_sources: Vec::new(),
            fingerprint: None,
            prompt_only: false,
            vault: None,
            skip_warm_pool: false,
            resume_session_id,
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
                request,
                &facts_from_anchors(&request.anchors),
                ContextExpansion::PromptOnly,
            )
        }),
        None => plan_from_facts(
            request,
            &facts_from_anchors(&request.anchors),
            ContextExpansion::PromptOnly,
        ),
    };
    let strict_readonly = plan.mode == ContextMode::ReadOnly;
    let authority = vault
        .as_ref()
        .filter(|_| !plan.allowed.is_empty())
        .map(|vault| ContextGrant {
            schema_version: GRANT_SCHEMA_VERSION,
            session_id: runtime_session_id.to_owned(),
            vault_path: vault.display().to_string(),
            fingerprint: plan.fingerprint.clone(),
            allowed: plan.allowed.clone(),
            budget: plan.budget.clone(),
            mode: plan.mode,
        });
    let fingerprint = strict_readonly.then(|| plan.fingerprint.clone());
    let resume_session_id = match vault.as_deref() {
        Some(vault) => gate_resume(vault, resume_session_id, fingerprint.as_deref()),
        None => resume_session_id,
    };
    let mut block = render_prompt_block(&plan);
    let mut prefetched_sources = Vec::new();
    let prompt_only = plan.expansion == ContextExpansion::PromptOnly;
    let grant = if prompt_only {
        if let Some(authority) = &authority {
            prefetched_sources = prefetch(authority, &plan, &request.question, &mut block);
        }
        None
    } else if strict_readonly {
        authority
    } else {
        None
    };
    if let Some(vault_dir) = vault.as_deref().filter(|_| !prompt_only) {
        let papers: Vec<_> = plan
            .allowed
            .iter()
            .filter(|source| {
                source.kind == agentero_core::features::context::AllowedSourceKind::Paper
            })
            .collect();
        for source in &papers {
            let dir = vault_dir.join(&source.path);
            if dir.is_dir() {
                let caps = agentero_core::features::paper::capabilities::probe_paper_caps(&dir);
                let layout = dir.join("source/layout.json").is_file();
                let label = if papers.len() == 1 {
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
            }
        }
    }
    PreparedContext {
        block,
        whole_paper: grant.is_some()
            && plan.allowed.len() == 1
            && !plan.immediate.is_empty()
            && plan.immediate.iter().all(|item| item.is_whole_paper()),
        skip_warm_pool: grant.is_some(),
        grant,
        prefetched_sources,
        fingerprint,
        prompt_only,
        vault,
        resume_session_id,
    }
}

/// Include a small amount of real text for prompt-only providers with a local vault.
fn prefetch(
    grant: &ContextGrant,
    plan: &agentero_core::features::context::ContextPlan,
    question: &str,
    block: &mut String,
) -> Vec<String> {
    use agentero_core::features::evidence::execute_scoped;
    use serde_json::json;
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
        let (name, args, cards) = if is_directory {
            if question.trim().is_empty() {
                continue;
            }
            (
                "evidence_search",
                json!({"query":question,"in":[path],"limit":1}),
                "items",
            )
        } else {
            let mut args = json!({"source":path,"max_chars":grant.budget.card_chars});
            if let Some(line) = item.line_from {
                args["lines"] = json!(format!("{line}-{}", item.line_to.unwrap_or(line)));
            } else if let Some(page) = item.page {
                args["pages"] = json!([page]);
            } else if let Some(section) = &item.section {
                args["section"] = json!(section);
            }
            ("evidence_read", args, "evidence")
        };
        let Ok((value, _)) = execute_scoped(grant, name, args) else {
            continue;
        };
        if let Some(card) = value[cards].as_array().and_then(|rows| rows.first()) {
            if let (Some(excerpt), Some(cite)) = (card["excerpt"].as_str(), card["cite"].as_str()) {
                if excerpt.is_empty() || sources.iter().any(|s| s == cite) {
                    continue;
                }
                let excerpt = excerpt
                    .chars()
                    .take(grant.budget.card_chars as usize)
                    .collect::<String>();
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

fn gate_resume(
    vault: &Path,
    resume_session_id: Option<String>,
    fingerprint: Option<&str>,
) -> Option<String> {
    let resume = resume_session_id?;
    let stored = session_fingerprint(vault, &resume);
    match fingerprint {
        Some(fp) => {
            if resume_allowed(stored.as_deref(), fp) {
                Some(resume)
            } else {
                log::info!(
                    target: "agentero::agent",
                    "context fingerprint changed; starting a new ACP session"
                );
                None
            }
        }
        None => {
            // Unrestricted workspace turn: preserve conversation continuity across
            // normal sessions, but refuse to inherit a previously read-only scoped session.
            if stored.is_some() {
                log::info!(
                    target: "agentero::agent",
                    "leaving read-only scoped context; starting a new ACP session"
                );
                None
            } else {
                Some(resume)
            }
        }
    }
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
        None => format!("{block}\n\n{prompt}"),
    }
}

/// Prior turns for a session the fingerprint refused to resume. They sit inside
/// the user request, after the evidence block, so the new session still has the
/// conversation.
pub(crate) fn insert_resume_transcript(prompt: &str, transcript: &str) -> String {
    let transcript = transcript.trim();
    if transcript.is_empty() {
        return prompt.to_string();
    }
    const MARKER: &str = crate::prompt::envelope::USER_REQUEST_MARKER;
    match prompt.rfind(MARKER) {
        Some(index) => {
            let at = index + MARKER.len();
            let mut out = String::with_capacity(prompt.len() + transcript.len() + 2);
            out.push_str(&prompt[..at]);
            out.push_str(transcript);
            out.push_str("\n\n");
            out.push_str(&prompt[at..]);
            out
        }
        None => format!("{transcript}\n\n{prompt}"),
    }
}

#[cfg(test)]
mod tests {
    use super::{insert_context_block, insert_resume_transcript, prepare_context};
    use agentero_core::features::context::{
        remember_session_fingerprint, ContextAnchor, ContextAnchorKind, ContextMode,
        ContextRequest, ContextSurface,
    };
    use agentero_core::features::paper::catalog::papers::{self, PaperRecord};
    use std::path::Path;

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
    fn rejected_resume_keeps_earlier_turns_inside_the_request() {
        let prompt = insert_context_block(
            "You are an assistant.\n\nUser request:\nwhat next?",
            "Paper ref: attention",
        );
        let out = insert_resume_transcript(
            &prompt,
            "Earlier turns in this conversation:\n\nUser: hello",
        );
        let request = out.find("User request:\n").unwrap();
        let earlier = out.find("Earlier turns").unwrap();
        let question = out.find("what next?").unwrap();
        assert!(out.find("Paper ref: attention").unwrap() < request);
        assert!(request < earlier && earlier < question);
    }

    #[test]
    fn workspace_mode_skips_readonly_grant_and_keeps_warm_pool_and_resume() {
        let vault = tempfile::tempdir().unwrap();
        let paper_dir = vault.path().join("papers/demo");
        std::fs::create_dir_all(&paper_dir).unwrap();
        std::fs::write(paper_dir.join("PAPER.md"), "# Demo\nBody").unwrap();
        let row = PaperRecord::local_pdf("demo".into(), "Demo Paper".into()).at_path("papers/demo");
        papers::upsert_paper(vault.path(), &row).unwrap();

        let request = ContextRequest {
            surface: ContextSurface::Sidebar,
            question: "update reading state".into(),
            mode: ContextMode::Workspace,
            anchors: vec![ContextAnchor {
                kind: ContextAnchorKind::Mention,
                file_path: Some("papers/demo".into()),
                ..ContextAnchor::default()
            }],
        };

        let prepared = prepare_context(
            "sess-1",
            Some(vault.path().to_str().unwrap()),
            Some(Path::new("/usr/local/bin/agentero-cli")),
            Some(&request),
            Some("prev-normal-session".into()),
        );
        assert!(prepared.grant.is_none());
        assert!(prepared.fingerprint.is_none());
        assert!(!prepared.prompt_only);
        assert!(!prepared.skip_warm_pool);
        assert_eq!(
            prepared.resume_session_id.as_deref(),
            Some("prev-normal-session")
        );
        assert!(prepared.block.contains("papers/demo"));
        assert!(prepared.block.contains("PAPER.md=true"));

        // Leaving a previously read-only scoped session must still start a fresh session.
        remember_session_fingerprint(vault.path(), "prev-scoped-session", "old-fp").unwrap();
        let leaving_scoped = prepare_context(
            "sess-2",
            Some(vault.path().to_str().unwrap()),
            Some(Path::new("/usr/local/bin/agentero-cli")),
            Some(&request),
            Some("prev-scoped-session".into()),
        );
        assert!(leaving_scoped.resume_session_id.is_none());

        // Explicit ReadOnly mode keeps the strict grant and skips warm pool.
        let strict_request = ContextRequest {
            mode: ContextMode::ReadOnly,
            ..request
        };
        let strict = prepare_context(
            "sess-3",
            Some(vault.path().to_str().unwrap()),
            Some(Path::new("/usr/local/bin/agentero-cli")),
            Some(&strict_request),
            None,
        );
        assert!(strict.grant.is_some());
        assert!(strict.fingerprint.is_some());
        assert!(!strict.prompt_only);
        assert!(strict.skip_warm_pool);
    }
}
