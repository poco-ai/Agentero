//! Desktop IPC dispatch for CLI `workflow` and `job` commands.
//!
//! Only tokenless user-shell endpoint calls reach this module; hosted agent
//! turns are rejected before dispatch in `workspace_cli::dispatch`.

use crate::core::vault_session::VaultHolders;
use crate::features::jobs::{emit_job_changed, JobCenter, JobKind, JobSnapshot, JobState};
use agentero_core::error::AppError;
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Manager};

pub(crate) fn workflow_name(kind: JobKind) -> Option<&'static str> {
    match kind {
        JobKind::LayoutAnalyze => Some("analyze"),
        JobKind::LayoutTranslate => Some("translate"),
        JobKind::PaperRead => Some("deep-read"),
        JobKind::PaperReview => Some("review"),
        JobKind::CitationCheck => Some("check-citations"),
        JobKind::CitingScan => Some("scan-citing"),
        JobKind::MetadataRefresh => Some("refresh"),
        _ => None,
    }
}

pub(crate) fn workflow_kind(name: &str) -> Option<JobKind> {
    match name {
        "analyze" => Some(JobKind::LayoutAnalyze),
        "translate" => Some(JobKind::LayoutTranslate),
        "deep-read" => Some(JobKind::PaperRead),
        "review" => Some(JobKind::PaperReview),
        "check-citations" => Some(JobKind::CitationCheck),
        "scan-citing" => Some(JobKind::CitingScan),
        "refresh" => Some(JobKind::MetadataRefresh),
        _ => None,
    }
}

fn state_name(state: JobState) -> &'static str {
    match state {
        JobState::Queued => "queued",
        JobState::Running => "running",
        JobState::Succeeded => "succeeded",
        JobState::Failed => "failed",
        JobState::Cancelled => "cancelled",
        JobState::Skipped => "skipped",
    }
}

fn parse_state(raw: &str) -> Option<JobState> {
    match raw {
        "queued" => Some(JobState::Queued),
        "running" => Some(JobState::Running),
        "succeeded" => Some(JobState::Succeeded),
        "failed" => Some(JobState::Failed),
        "cancelled" => Some(JobState::Cancelled),
        "skipped" => Some(JobState::Skipped),
        _ => None,
    }
}

fn structured_error(job: &JobSnapshot) -> Value {
    if job.state == JobState::Skipped && job.phase.as_deref() == Some("dependency failed") {
        if let (JobKind::PaperRead, Some(id)) = (job.kind, job.depends_on.first()) {
            return json!({
                "code": "dependency_failed",
                "message": format!("PDF layout analysis failed or was cancelled. Deep reading did not start. Run `agentero job status {id}` for details."),
            });
        }
        return json!({
            "code": "dependency_failed",
            "message": job
                .error
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("workflow skipped because a prerequisite job failed or was cancelled"),
        });
    }
    let Some(message) = job.error.as_deref().filter(|s| !s.is_empty()) else {
        return Value::Null;
    };
    let code = if job.state == JobState::Cancelled {
        "job_cancelled"
    } else if job.phase.as_deref() == Some("dependency failed") {
        "dependency_failed"
    } else {
        match job.kind {
            JobKind::LayoutAnalyze => "layout_analysis_failed",
            JobKind::LayoutTranslate => "layout_translate_failed",
            JobKind::PaperRead => "paper_read_failed",
            JobKind::PaperReview => "paper_review_failed",
            JobKind::CitationCheck => "citation_check_failed",
            JobKind::CitingScan => "citing_scan_failed",
            JobKind::MetadataRefresh => "metadata_refresh_failed",
            _ => "job_failed",
        }
    };
    json!({
        "code": code,
        "message": message,
    })
}

// Renderer phases are display text and may contain agent tool inputs or local paths.
fn public_phase(job: &JobSnapshot) -> &'static str {
    match (job.state, job.phase.as_deref()) {
        (JobState::Skipped, Some("dependency failed")) => "dependency failed",
        (JobState::Skipped, Some("complete cache" | "cached")) => "cached",
        (JobState::Running, Some("cancelling")) => "cancelling",
        (JobState::Running, _) => match job.kind {
            JobKind::LayoutAnalyze => "analyzing",
            JobKind::LayoutTranslate => "translating",
            JobKind::PaperRead => "reading",
            JobKind::PaperReview => "reviewing",
            JobKind::CitationCheck => "checking",
            JobKind::CitingScan => "scanning",
            JobKind::MetadataRefresh => "refreshing",
            _ => "running",
        },
        (state, _) => state_name(state),
    }
}

/// Public workflow job snapshot exposed over Desktop IPC and CLI.
/// Omits internal fields (`vault_path`, `vault_id`, `fingerprint`, `params`,
/// host-absolute paths, and credentials).
pub(crate) fn public_snapshot(job: &JobSnapshot) -> Value {
    let progress = job.progress.map(|p| p.clamp(0.0, 100.0).round() as u32);
    json!({
        "id": job.id,
        "workflow": workflow_name(job.kind).unwrap_or("unknown"),
        "state": state_name(job.state),
        "target": job.paper_path,
        "seq": job.seq,
        "progress": progress,
        "phase": public_phase(job),
        "depends_on": job.depends_on,
        "result": job.result.clone().unwrap_or(Value::Null),
        "error": structured_error(job),
    })
}

pub(crate) fn is_route(route: &str) -> bool {
    route.starts_with("job ") || route.starts_with("workflow ")
}

async fn ensure_vault_open(app: &AppHandle, vault: &Path) -> Result<String, AppError> {
    let canonical = agentero_core::fs::canonicalize_best_effort(vault)
        .to_string_lossy()
        .into_owned();
    let holders = app.state::<VaultHolders>();
    if holders.ready_workspace_holders(&canonical).await.is_empty() {
        return Err(AppError::domain(
            "vault_not_open",
            "open this vault in Agentero desktop first; run `agentero app open` and retry",
        ));
    }
    Ok(canonical)
}

async fn owned_workflow_job(
    center: &JobCenter,
    canonical_vault: &str,
    job_id: &str,
) -> Result<JobSnapshot, AppError> {
    let Some(job) = center.snapshot(job_id).await else {
        return Err(AppError::domain(
            "job_not_found",
            format!("job '{job_id}' not found or already evicted"),
        ));
    };
    if workflow_name(job.kind).is_none() {
        return Err(AppError::domain(
            "scope_denied",
            "job is not a public workflow job",
        ));
    }
    let job_vault = agentero_core::fs::canonicalize_best_effort(Path::new(&job.vault_path))
        .to_string_lossy()
        .into_owned();
    if job_vault != canonical_vault {
        return Err(AppError::domain(
            "scope_denied",
            "job belongs to a different vault",
        ));
    }
    Ok(job)
}

pub(crate) async fn dispatch(
    app: &AppHandle,
    route: &str,
    vault_str: Option<&str>,
    args: &Value,
) -> Result<Value, AppError> {
    let vault_raw = vault_str
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::domain("vault_required", "select a vault"))?;
    let vault = Path::new(vault_raw);
    let canonical_vault = ensure_vault_open(app, vault).await?;
    let center = app.state::<JobCenter>();

    match route {
        "job list" => {
            let active_only = args["all"] != true;
            let workflow_filter = match args["workflow"].as_str() {
                Some(name) => Some(workflow_kind(name).ok_or_else(|| {
                    AppError::domain("usage", format!("unknown workflow '{name}'"))
                })?),
                None => None,
            };
            let state_filter = match args["state"].as_str() {
                Some(name) => Some(parse_state(name).ok_or_else(|| {
                    AppError::domain("usage", format!("unknown job state '{name}'"))
                })?),
                None => None,
            };
            let mut jobs = center
                .list_filtered(Some(vault), None, active_only)
                .await
                .into_iter()
                .filter(|job| workflow_name(job.kind).is_some())
                .filter(|job| workflow_filter.is_none_or(|kind| job.kind == kind))
                .filter(|job| state_filter.is_none_or(|state| job.state == state))
                .collect::<Vec<_>>();
            jobs.sort_by_key(|b| std::cmp::Reverse(b.seq));
            Ok(json!({
                "items": jobs.iter().map(public_snapshot).collect::<Vec<_>>(),
            }))
        }
        "job status" => {
            let id = args["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing job id"))?;
            let job = owned_workflow_job(&center, &canonical_vault, id).await?;
            let mut snapshot = public_snapshot(&job);
            if job.kind == JobKind::PaperReview && job.result.is_some() {
                snapshot["result"] = center
                    .review_result(id)
                    .await
                    .ok_or_else(|| AppError::domain("job_not_found", "review expired"))?;
            }
            apply_result_pagination(vault, &job, &mut snapshot, args)?;
            Ok(snapshot)
        }
        "job cancel" => {
            let id = args["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing job id"))?;
            let existing = owned_workflow_job(&center, &canonical_vault, id).await?;
            let Some(updated) = center.request_cancel(&existing.id).await else {
                return Ok(public_snapshot(&existing));
            };
            let settled = updated.state == JobState::Cancelled;
            emit_job_changed(app, updated.clone());
            if settled {
                center.drain_and_spawn(app).await;
            }
            Ok(public_snapshot(&updated))
        }
        "workflow analyze" => {
            let paper_ref = args["paper"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing paper argument"))?;
            let paper = agentero_core::features::catalog::papers::resolve_paper(vault, paper_ref)?;
            if !agentero_core::features::paper::capabilities::has_local_pdf(
                &vault.join(&paper.path),
            ) {
                return Err(AppError::domain(
                    "layout_pdf_missing",
                    format!("{} has no local PDF; import one first", paper.path),
                ));
            }
            let refresh = args["refresh"] == true;
            if refresh {
                let active = center.list(Some(vault), Some(&paper.path)).await;
                for kind in [JobKind::LayoutTranslate, JobKind::LayoutAnalyze] {
                    for job in active.iter().filter(|job| job.kind == kind) {
                        if !matches!(job.state, JobState::Queued | JobState::Running) {
                            continue;
                        }
                        if let Some(snapshot) = center.cancel(&job.id).await {
                            emit_job_changed(app, snapshot);
                        }
                    }
                }
            }
            center.refresh_layout_backend().await;
            let (layout, _) = center
                .enqueue_layout_analysis_with_translate(
                    vault,
                    &paper.path,
                    crate::features::jobs::JobLane::Normal,
                    refresh,
                    false,
                )
                .await;
            let started = center.announce_and_start(app, layout).await;
            Ok(public_snapshot(&started))
        }
        "workflow translate" => {
            let paper_ref = args["paper"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing paper argument"))?;
            let paper = agentero_core::features::catalog::papers::resolve_paper(vault, paper_ref)?;
            if !agentero_core::features::paper::capabilities::has_local_pdf(
                &vault.join(&paper.path),
            ) {
                return Err(AppError::domain(
                    "layout_pdf_missing",
                    format!("{} has no local PDF; import one first", paper.path),
                ));
            }
            let refresh = args["refresh"] == true;
            center.refresh_layout_backend().await;
            let (job, changed) =
                crate::features::paper::import::job_commands::enqueue_layout_translation(
                    &center,
                    vault.to_path_buf(),
                    paper.path,
                    refresh,
                    false,
                    None,
                )
                .await;
            for snapshot in changed {
                emit_job_changed(app, snapshot);
            }
            for snapshot in center.focus_layout_translate(&job.id).await {
                emit_job_changed(app, snapshot);
            }
            center.drain_and_spawn(app).await;
            let current = center.snapshot(&job.id).await.unwrap_or(job);
            Ok(public_snapshot(&current))
        }
        "workflow review" => {
            let target = agentero_core::features::open_request::normalize_vault_rel(
                args["target"].as_str().unwrap_or_default(),
            )?;
            let path = vault.join(&target);
            if !matches!(
                path.extension()
                    .and_then(|s| s.to_str())
                    .map(str::to_ascii_lowercase)
                    .as_deref(),
                Some("pdf" | "tex")
            ) {
                return Err(AppError::domain(
                    "usage",
                    "review requires a vault-relative .tex or .pdf file",
                ));
            }
            let actual = tokio::fs::canonicalize(&path)
                .await
                .map_err(|_| AppError::domain("source_not_found", "review manuscript not found"))?;
            if !actual.starts_with(Path::new(&canonical_vault)) {
                return Err(AppError::domain(
                    "scope_denied",
                    "review manuscript is outside the vault",
                ));
            }
            let label = app
                .state::<VaultHolders>()
                .primary_workspace_for(&canonical_vault)
                .ok_or_else(|| AppError::domain("vault_not_open", "open the review vault first"))?;
            // Always prepare locally, even on confirmation. The CLI cannot substitute its own
            // manuscript, agent configuration or skill and a changed draft needs fresh consent.
            let prepared = super::workspace_cli::ask_window(
                app,
                &label,
                agentero_core::features::open_request::desktop::WorkspaceRequest {
                    id: String::new(),
                    route: route.to_owned(),
                    vault: Some(canonical_vault.clone()),
                    token: None,
                    args: json!({"target":target, "focus":args["focus"], "agent":args["agent"]}),
                },
            )
            .await
            .map_err(|e| AppError::domain("review_prepare_failed", e))?;
            let revision = agentero_core::features::evidence::content_revision(
                &serde_json::to_vec(&(&canonical_vault, &target, &prepared))?,
            );
            if args["preview"] == true {
                return Ok(json!({
                    "workflow":"review","state":"preview","target":target,
                    "result": {
                        "manuscript":prepared["input"],"agent_id":prepared["agentId"],
                        "agent_name":prepared["agentName"],"model_id":prepared["modelId"],
                        "focus":prepared["focus"],"install_skill":prepared["install"],
                        "confirmation":revision,
                        "warning":"Review may send this masked manuscript and focus to a cloud model. Verify the text and agent before confirming."
                    }
                }));
            }
            if args["confirm"].as_str() != Some(revision.as_str()) {
                return Err(AppError::domain("needs_confirmation", "Manuscript or review settings changed. Run --preview and confirm the current draft and agent."));
            }
            let job = center
                .submit_and_spawn(app, || {
                    center.enqueue_core(
                        JobKind::PaperReview,
                        vault,
                        target,
                        crate::features::jobs::JobLane::Normal,
                        false,
                        None,
                        Some(prepared),
                    )
                })
                .await;
            Ok(public_snapshot(&job))
        }
        "workflow deep-read" => {
            let paper_ref = args["paper"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing paper argument"))?;
            let paper = agentero_core::features::catalog::papers::resolve_paper(vault, paper_ref)?;
            let job = crate::features::paper::import::job_commands::submit_paper_read(
                app,
                &center,
                vault,
                &paper.path,
                crate::features::jobs::JobLane::Normal,
                false,
            )
            .await;
            Ok(public_snapshot(&job))
        }
        "workflow scan-citing" => {
            let job = center
                .submit_and_spawn(app, || {
                    center.enqueue_vault_job(
                        JobKind::CitingScan,
                        vault,
                        crate::features::jobs::JobLane::Normal,
                        false,
                        None,
                    )
                })
                .await;
            Ok(public_snapshot(&job))
        }
        "workflow refresh" => {
            let citations_only = args["citations_only"] == true;
            let all = args["all"] == true;
            let records = if all {
                agentero_core::features::catalog::papers::list_all(vault)?
            } else {
                let refs = args["papers"]
                    .as_array()
                    .ok_or_else(|| AppError::domain("usage", "pass paper paths/ids or --all"))?;
                let mut resolved = Vec::with_capacity(refs.len());
                for item in refs {
                    let r = item
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| AppError::domain("usage", "invalid paper reference"))?;
                    resolved.push(agentero_core::features::catalog::papers::resolve_paper(
                        vault, r,
                    )?);
                }
                resolved
            };
            if records.is_empty() {
                return Err(AppError::domain("usage", "no papers matched refresh scope"));
            }
            let sync_paths: Vec<String> = records
                .iter()
                .map(|p| p.path.trim().to_owned())
                .filter(|p| !p.is_empty())
                .collect();
            let params = if citations_only {
                json!({
                    "mode": "citations",
                    "syncPaths": sync_paths,
                })
            } else {
                let papers: Vec<Value> = records
                    .iter()
                    .filter_map(|p| {
                        let query = p
                            .doi
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                p.arxiv_id
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            })
                            .or_else(|| Some(p.title.trim()).filter(|s| !s.is_empty()))?;
                        Some(json!({ "path": p.path, "query": query }))
                    })
                    .collect();
                json!({
                    "papers": papers,
                    "syncPaths": sync_paths,
                })
            };
            let job = center
                .submit_and_spawn(app, || {
                    center.enqueue_vault_job(
                        JobKind::MetadataRefresh,
                        vault,
                        crate::features::jobs::JobLane::Normal,
                        false,
                        Some(params),
                    )
                })
                .await;
            Ok(public_snapshot(&job))
        }
        "workflow check-citations" => {
            let tex_path = args["tex"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::domain("usage", "missing tex target argument"))?;
            let project =
                agentero_core::features::writing::audit::AuditProject::resolve(vault, tex_path)?;
            let target_rel = project.target_rel();
            let refresh = args["refresh"] == true;
            let job = center
                .submit_and_spawn(app, || {
                    center.enqueue_citation_check(
                        vault,
                        &target_rel,
                        crate::features::jobs::JobLane::Normal,
                        refresh,
                    )
                })
                .await;
            Ok(public_snapshot(&job))
        }
        _ => Err(AppError::domain(
            "usage",
            format!("unknown desktop workflow route: {route}"),
        )),
    }
}

fn paginate_slice<T: Clone>(
    items: &[T],
    revision: &str,
    limit: Option<u64>,
    cursor: Option<&str>,
) -> Result<(Vec<T>, Option<String>), AppError> {
    let offset = match cursor {
        None => 0,
        Some(raw) => raw
            .strip_prefix(&format!("{revision}:"))
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|n| *n <= items.len())
            .ok_or_else(|| {
                AppError::domain(
                    "stale_cursor",
                    "result list changed; retry without --cursor",
                )
            })?,
    };
    let take = limit.unwrap_or(50).clamp(1, 200) as usize;
    let end = offset.saturating_add(take).min(items.len());
    let next_cursor = (end < items.len()).then(|| format!("{revision}:{end}"));
    Ok((items[offset..end].to_vec(), next_cursor))
}

fn apply_result_pagination(
    vault: &Path,
    job: &JobSnapshot,
    snapshot: &mut Value,
    args: &Value,
) -> Result<(), AppError> {
    let limit = args["limit"].as_u64();
    let cursor = args["cursor"].as_str();
    match job.kind {
        JobKind::CitingScan if job.state == JobState::Succeeded => {
            let report =
                agentero_core::features::paper::analyze::refs::citing::cached_scan_result(vault);
            let expected = snapshot
                .pointer("/result/generated_at")
                .and_then(Value::as_str);
            let Some(report) = report.filter(|r| expected == Some(r.generated_at.as_str())) else {
                if cursor.is_some() {
                    return Err(AppError::domain(
                        "stale_cursor",
                        "scan result is no longer available",
                    ));
                }
                return Ok(());
            };
            let (page, next_cursor) =
                paginate_slice(&report.candidates, &report.generated_at, limit, cursor)?;
            let page = page
                .iter()
                .map(|c| {
                    json!({
                        "title": c.title,
                        "doi": c.doi,
                        "arxiv_id": c.arxiv_id,
                        "identifier": c.identifier,
                        "cited_by_mine": c.cited_by_mine,
                        "weight": c.weight,
                        "similarity": c.similarity,
                        "citation_count": c.citation_count,
                        "date": c.date,
                    })
                })
                .collect();
            if !snapshot["result"].is_object() {
                snapshot["result"] = json!({});
            }
            if let Some(obj) = snapshot["result"].as_object_mut() {
                obj.insert("candidates".into(), Value::Array(page));
                obj.insert("next_cursor".into(), json!(next_cursor));
            }
        }
        JobKind::MetadataRefresh => {
            if let Some(failures) = snapshot
                .pointer("/result/failures")
                .and_then(Value::as_array)
                .cloned()
            {
                let rev = job.seq.to_string();
                let (page, next_cursor) = paginate_slice(&failures, &rev, limit, cursor)?;
                if let Some(obj) = snapshot["result"].as_object_mut() {
                    obj.insert("failures".into(), Value::Array(page));
                    obj.insert("next_cursor".into(), json!(next_cursor));
                }
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paginate_slice_advances_and_rejects_stale_cursor() {
        let items: Vec<Value> = (0..5).map(|i| json!(i)).collect();
        let (first, next) = paginate_slice(&items, "rev1", Some(2), None).unwrap();
        assert_eq!(first, vec![json!(0), json!(1)]);
        assert_eq!(next.as_deref(), Some("rev1:2"));

        let (second, next2) = paginate_slice(&items, "rev1", Some(2), next.as_deref()).unwrap();
        assert_eq!(second, vec![json!(2), json!(3)]);
        assert_eq!(next2.as_deref(), Some("rev1:4"));

        let (last, next3) = paginate_slice(&items, "rev1", Some(2), next2.as_deref()).unwrap();
        assert_eq!(last, vec![json!(4)]);
        assert!(next3.is_none());

        let err = paginate_slice(&items, "rev2", Some(2), Some("rev1:2")).unwrap_err();
        assert_eq!(err.code(), "stale_cursor");
    }

    #[test]
    fn workflow_mapping_matches_commands_and_job_filter() {
        let pairs = [
            ("analyze", JobKind::LayoutAnalyze),
            ("translate", JobKind::LayoutTranslate),
            ("deep-read", JobKind::PaperRead),
            ("review", JobKind::PaperReview),
            ("scan-citing", JobKind::CitingScan),
            ("refresh", JobKind::MetadataRefresh),
            ("check-citations", JobKind::CitationCheck),
        ];
        let catalog: Vec<Value> =
            serde_json::from_str(agentero_core::ops::CLI_INTERFACE_JSON).unwrap();
        let registered: Vec<_> = catalog
            .iter()
            .filter_map(|op| op["path"].as_str()?.strip_prefix("workflow "))
            .collect();
        let list = catalog.iter().find(|op| op["path"] == "job list").unwrap();
        let filter = list["args"]
            .as_array()
            .unwrap()
            .iter()
            .find(|arg| arg["name"] == "workflow")
            .unwrap();
        assert_eq!(filter["choices"], json!(registered));
        assert_eq!(registered.len(), pairs.len());
        for (name, kind) in pairs {
            assert!(registered.contains(&name));
            assert_eq!(workflow_kind(name), Some(kind));
            assert_eq!(workflow_name(kind), Some(name));
        }
        assert_eq!(workflow_name(JobKind::Import), None);
        assert_eq!(workflow_kind("unknown"), None);
    }

    #[test]
    fn public_snapshot_redacts_internal_fields() {
        let snap = JobSnapshot {
            id: "job-1".into(),
            seq: 7,
            kind: JobKind::LayoutTranslate,
            lane: crate::features::jobs::JobLane::Normal,
            state: JobState::Failed,
            vault_id: "/abs/secret/vault".into(),
            vault_path: "/abs/secret/vault".into(),
            paper_path: Some("papers/atlas".into()),
            fingerprint: "internal-fp".into(),
            depends_on: vec!["dep-1".into()],
            dep_policy: crate::features::jobs::DepPolicy::AllSucceeded,
            progress: Some(42.6),
            phase: Some("translating".into()),
            error: Some("provider timeout".into()),
            force: true,
            params: Some(json!({ "secret": "token" })),
            result: Some(json!({ "translated": 5, "total": 10 })),
            host: crate::features::jobs::ExecHost::Renderer,
        };
        let pub_val = public_snapshot(&snap);
        let obj = pub_val.as_object().unwrap();
        assert_eq!(pub_val["workflow"], "translate");
        assert_eq!(pub_val["progress"], 43);
        assert_eq!(pub_val["error"]["code"], "layout_translate_failed");
        assert_eq!(pub_val["result"]["translated"], 5);
        for hidden in ["vault_id", "vault_path", "fingerprint", "params", "host"] {
            assert!(!obj.contains_key(hidden), "leaked internal field {hidden}");
        }
    }
}
