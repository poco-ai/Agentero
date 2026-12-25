//! Citation audit for a writing project or standalone `.bib` — Tauri shell
//! over `agentero_core::features::writing::audit`: job runners, enqueue
//! commands, and the read / apply / attach commands the audit panel invokes.

use std::path::PathBuf;
use std::sync::Arc;

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use crate::core::log_util::{trunc, OpTimer};
use crate::features::jobs::{JobCenter, JobKind, JobLane, JobSnapshot, RunOutcome, StartedJob};
use agentero_core::features::writing::audit::{self, AuditProject, CheckHooks, WritingAudit};
use serde::Deserialize;
use tauri::State;

/// Register the writing citation-audit job runners with the JobCenter at app
/// startup. Dependency inversion: the scheduler dispatches, writing owns the
/// execution.
pub fn register_job_runners(center: &JobCenter) {
    center.register_runner(JobKind::CitationCheck, Arc::new(citation_check_runner));
    center.register_runner(JobKind::ClaimCheck, Arc::new(claim_check_runner));
}

/// Tier 1: verify every bibliography entry against Semantic Scholar / Crossref /
/// OpenAlex / arXiv / web URL checks. Verdicts persist under
/// `{vault}/.agentero/writing-audit/<key>/citation-audit.json`.
fn citation_check_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let job_id = started.snapshot.id.clone();
        // An unforced run retries unsettled entries and entries whose `.bib`
        // fields changed since the last check.
        let retry_failed_only = !started.force;
        let vault_path = started.vault_path;
        let Some(tex_path) = started.paper_path else {
            return RunOutcome::Failed(Some(
                "citation check job is missing writing target path".into(),
            ));
        };
        let cancel_token = started.cancel_token;

        let cancelled = {
            let token = cancel_token.clone();
            Arc::new(move || token.is_cancelled())
        };
        let (progress_tx, progress_handle) = center.progress_reporter(app.clone(), job_id);
        let on_progress = Arc::new(move |current: usize, total: usize| {
            let progress = if total == 0 {
                100.0
            } else {
                (current as f32 / total as f32) * 100.0
            };
            progress_tx.report(progress, "checking");
        });

        let run = audit::check_citations(
            &vault_path,
            &tex_path,
            CheckHooks {
                cancelled: Some(cancelled),
                progress: Some(on_progress),
            },
            retry_failed_only,
        )
        .await;
        progress_handle.finish().await;

        match run {
            Ok(sidecar) => {
                log::info!(
                    target: "agentero::writing",
                    "op=citation_check status=ok path={tex_path} verified={} minor={} major={} failed={}",
                    sidecar.summary.verified,
                    sidecar.summary.minor,
                    sidecar.summary.major,
                    sidecar.summary.failed
                );
                RunOutcome::Succeeded
            }
            Err(e) => {
                let message = e.to_string();
                if cancel_token.is_cancelled() || message.contains("cancelled") {
                    RunOutcome::Cancelled
                } else {
                    RunOutcome::Failed(Some(message))
                }
            }
        }
    })
}

/// Tier 2: verify each in-text claim the manuscript attributes to a reference
/// against the cited work's full text through the shared System One provider.
fn claim_check_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    use crate::core::decision::SystemOneProvider;
    use tauri::Manager;

    center.run_job(app.clone(), started, |center, app, started| async move {
        let job_id = started.snapshot.id.clone();
        let force = started.force;
        let vault_path = started.vault_path;
        let Some(tex_path) = started.paper_path else {
            return RunOutcome::Failed(Some(
                "claim check job is missing writing target path".into(),
            ));
        };
        let cancel_token = started.cancel_token;

        let provider: Arc<SystemOneProvider> = app.state::<Arc<SystemOneProvider>>().inner().clone();

        let (progress_tx, progress_handle) = center.progress_reporter(app.clone(), job_id);
        let run = audit::check_claims(
            provider,
            &vault_path,
            &tex_path,
            force,
            &cancel_token,
            move |current, total| {
                let progress = if total == 0 {
                    100.0
                } else {
                    (current as f32 / total as f32) * 100.0
                };
                progress_tx.report(progress, "verifying");
            },
        )
        .await;
        progress_handle.finish().await;

        match run {
            Ok(summary) => {
                log::info!(
                    target: "agentero::writing",
                    "op=claim_check status=ok path={tex_path} supported={} contradicted={} inconclusive={} noText={} paywalled={} failed={}",
                    summary.supported,
                    summary.contradicted,
                    summary.inconclusive,
                    summary.no_text,
                    summary.paywalled,
                    summary.failed
                );
                RunOutcome::Succeeded
            }
            Err(e) => {
                let message = e.to_string();
                if cancel_token.is_cancelled() || message.contains("cancelled") {
                    RunOutcome::Cancelled
                } else {
                    RunOutcome::Failed(Some(message))
                }
            }
        }
    })
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WritingAuditArgs {
    pub vault_path: String,
    /// Vault-relative `.tex` file (root or chapter) or standalone `.bib` file.
    pub tex_path: String,
}

/// Complete snapshot for the writing citation-audit panel: bibliography
/// entries, persisted Tier-1/Tier-2 verdicts, local hygiene findings, and
/// `.bib` entry line locations.
#[tauri::command]
pub async fn writing_citation_audit_list(
    args: WritingAuditArgs,
) -> Result<WritingAudit, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "writing_citation_audit_list",
            format!("texPath={}", trunc(&args.tex_path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        op.finish_result(audit::read_audit(&vault, &args.tex_path))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WritingCitationApplyArgs {
    pub vault_path: String,
    pub tex_path: String,
    pub citation_id: String,
    /// Corrected BibTeX entry keeping the original citation key; extra fields
    /// already authored in `.bib` are preserved.
    pub content: String,
}

/// Patch one bibliography entry in its `.bib` file and invalidate its stale
/// Tier-1 verdict so it can be re-checked cleanly.
#[tauri::command]
pub async fn writing_citation_apply(args: WritingCitationApplyArgs) -> Result<(), CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "writing_citation_apply",
            format!(
                "texPath={} citation={}",
                trunc(&args.tex_path, 120),
                trunc(&args.citation_id, 80)
            ),
        );
        let vault = try_vault!(&args.vault_path, op);
        op.finish_result(audit::apply_correction(
            &vault,
            &args.tex_path,
            &args.citation_id,
            &args.content,
        ))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WritingClaimEvidenceAttachArgs {
    pub vault_path: String,
    pub tex_path: String,
    pub citation_id: String,
    /// Local file the user picked (PDF, TXT, or Markdown).
    pub source_path: String,
}

/// Store a user-supplied full text for one cited reference under vault-level
/// audit storage so Tier-2 claim checking can read it.
#[tauri::command]
pub async fn writing_claim_evidence_attach(
    args: WritingClaimEvidenceAttachArgs,
) -> Result<String, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "writing_claim_evidence_attach",
            format!("texPath={}", trunc(&args.tex_path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        op.finish_result(audit::attach_claim_evidence(
            &vault,
            &args.tex_path,
            &args.citation_id,
            std::path::Path::new(args.source_path.trim()),
        ))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobWritingAuditEnqueueArgs {
    pub vault_path: String,
    pub tex_path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
}

async fn resolve_audit_target(
    vault_path: String,
    tex_path: String,
    require_manuscript: bool,
) -> Result<(PathBuf, String), CommandError> {
    crate::core::blocking::run_blocking(move || {
        let vault = crate::core::fs::resolve_vault(&vault_path)?;
        let project = AuditProject::resolve(&vault, &tex_path)?;
        if require_manuscript && project.standalone_bib {
            return Err(CommandError::from(AppError::message(
                "claim checking requires a .tex manuscript, not a standalone .bib file",
            )));
        }
        Ok((vault, project.target_rel()))
    })
    .await
}

/// Enqueue Tier 1 for a writing project or standalone `.bib`: resolve every
/// bibliography entry against Semantic Scholar / Crossref / OpenAlex / arXiv.
#[tauri::command]
pub async fn job_citation_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobWritingAuditEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, target_rel) = resolve_audit_target(args.vault_path, args.tex_path, false).await?;
    let lane = crate::features::jobs::parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_citation_check(&vault, &target_rel, lane, args.force)
        })
        .await)
}

/// Enqueue Tier 2 for a writing project: verify every cited claim in the
/// manuscript against the cited work's full text through the configured
/// decision provider.
#[tauri::command]
pub async fn job_claim_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobWritingAuditEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, target_rel) = resolve_audit_target(args.vault_path, args.tex_path, true).await?;
    let lane = crate::features::jobs::parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_claim_check(&vault, &target_rel, lane, args.force)
        })
        .await)
}
