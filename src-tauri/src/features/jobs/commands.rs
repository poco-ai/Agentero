//! Generic scheduler IPC commands and enqueue wrappers.

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

use super::{
    emit_job_changed, parse_lane, start_enqueued_job, validate_job_paper, JobCenter, JobKind,
    JobLane, JobSnapshot, JobState,
};

/// Shared enqueue args for kinds that take no extra parameters
/// (ParseRefs / LayoutAnalyze / DownloadAssets).
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
}

/// `layoutAnalyze` enqueue args. `auto_translate` asks the Host to queue a
/// dependent `layoutTranslate` when Settings → Translate → auto-translate after
/// layout analysis is on. Import, download, and manual reparse set it. Opening
/// a paper leaves it false.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobLayoutAnalyzeEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub auto_translate: bool,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobParseBodyEnqueueArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobFocusPaperArgs {
    pub vault_path: String,
    pub path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobListArgs {
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default)]
    pub active_only: bool,
    #[serde(default)]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobReportArgs {
    pub instance: String,
    pub job_id: String,
    #[serde(default)]
    pub progress: Option<f32>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub state: Option<JobState>,
    #[serde(default)]
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
}

pub(crate) async fn is_paper_scope_async(vault: &Path, path: &str) -> bool {
    let vault = vault.to_path_buf();
    let path = path.to_string();
    tokio::task::spawn_blocking(move || {
        agentero_core::features::paper::analyze::refs::is_paper_scope(&vault, &path)
    })
    .await
    .unwrap_or(false)
}

/// While metadata recognition is queued or running for a paper, non-forced
/// parse / layout enqueues are deferred: recognition may rename the paper
/// folder, and the recognize runner re-orchestrates those jobs against the
/// final path once it lands. Returns the skipped snapshot to surface, or None
/// when the enqueue may proceed.
pub(crate) async fn deferred_if_recognizing(
    center: &JobCenter,
    vault: &Path,
    path: &str,
    kind: JobKind,
    lane: JobLane,
    force: bool,
) -> Option<JobSnapshot> {
    if force
        || !center
            .has_active_job_of_kind(vault, path, JobKind::RecognizeMetadata)
            .await
    {
        return None;
    }
    log::info!(
        target: "agentero::jobs",
        "{kind:?} enqueue deferred on paper {path}: RecognizeMetadata is active"
    );
    Some(JobSnapshot::skipped(
        kind,
        vault.to_string_lossy().to_string(),
        Some(path.to_string()),
        lane,
        "deferred: recognition active",
    ))
}

#[tauri::command]
pub async fn job_parse_refs_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if !is_paper_scope_async(&vault, &path).await {
        return Ok(JobSnapshot::skipped(
            JobKind::ParseRefs,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        ));
    }
    if let Some(snapshot) =
        deferred_if_recognizing(&center, &vault, &path, JobKind::ParseRefs, lane, args.force).await
    {
        return Ok(snapshot);
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_parse_refs(&vault, &path, lane, args.force)
        })
        .await)
}

/// Enqueue a tier-2 claim entailment check: every in-text claim is verified
/// against the cited paper's full text through the configured decision
/// provider; verdicts merge into the citation-check sidecar.
#[tauri::command]
pub async fn job_claim_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if !is_paper_scope_async(&vault, &path).await {
        return Ok(JobSnapshot::skipped(
            JobKind::ClaimCheck,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        ));
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_claim_check(&vault, &path, lane, args.force)
        })
        .await)
}

/// Enqueue a citation existence check: every parsed reference is resolved
/// against Semantic Scholar / Crossref / OpenAlex and the verdicts persist
/// to `source/agentero-citation-check.json`.
#[tauri::command]
pub async fn job_citation_check_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if !is_paper_scope_async(&vault, &path).await {
        return Ok(JobSnapshot::skipped(
            JobKind::CitationCheck,
            vault.to_string_lossy().to_string(),
            Some(path),
            lane,
            "not a paper folder",
        ));
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_citation_check(&vault, &path, lane, args.force)
        })
        .await)
}

#[tauri::command]
pub async fn job_parse_body_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobParseBodyEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    if let Some(snapshot) =
        deferred_if_recognizing(&center, &vault, &path, JobKind::ParseBody, lane, args.force).await
    {
        return Ok(snapshot);
    }
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_parse_body(&vault, &path, lane, args.force, args.task_id)
        })
        .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobRendererClaimArgs {
    pub instance: String,
    pub job_id: String,
}

#[derive(serde::Serialize, specta::Type)]
pub struct JobRendererClaim {
    #[specta(type = Option<crate::core::json::Json>)]
    pub params: Option<serde_json::Value>,
}

#[tauri::command]
pub async fn job_renderer_claim(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    holders: State<'_, crate::core::vault_session::VaultHolders>,
    args: JobRendererClaimArgs,
) -> Result<Option<JobRendererClaim>, CommandError> {
    center
        .reap_stale_renderer_instances(window.app_handle(), window.label(), &args.instance)
        .await;
    Ok(center
        .claim_renderer(
            &args.job_id,
            super::RendererId {
                label: window.label().to_owned(),
                instance: args.instance,
            },
            &holders,
        )
        .await)
}

#[tauri::command]
pub async fn job_read_result(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    holders: State<'_, crate::core::vault_session::VaultHolders>,
    job_id: String,
) -> Result<JobRendererClaim, CommandError> {
    let inner = center.inner.lock().await;
    let job = inner
        .jobs
        .get(&super::JobId(job_id))
        .filter(|job| {
            job.kind == JobKind::JevSmartHighlights
                && job.state == JobState::Succeeded
                && holders.holds(&job.vault_path.to_string_lossy(), window.label())
        })
        .ok_or_else(|| CommandError::message("Job result no longer available"))?;
    Ok(JobRendererClaim {
        params: job.params.clone(),
    })
}

#[tauri::command]
pub async fn job_renderer_release(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    instance: String,
) -> Result<(), CommandError> {
    center
        .release_renderer(window.app_handle(), window.label(), Some(&instance))
        .await;
    Ok(())
}

#[tauri::command]
pub async fn job_layout_analyze_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLayoutAnalyzeEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    if let Some(snapshot) = deferred_if_recognizing(
        &center,
        &vault,
        &path,
        JobKind::LayoutAnalyze,
        parse_lane(args.lane),
        args.force,
    )
    .await
    {
        return Ok(snapshot);
    }
    // A forced reparse replaces this paper's layout. Cancel translation first
    // so it cannot write a sidecar for the layout that is about to be replaced.
    if args.force {
        let active = center.list(Some(&vault), Some(&path)).await;
        for kind in [JobKind::LayoutTranslate, JobKind::LayoutAnalyze] {
            for job in active.iter().filter(|job| job.kind == kind) {
                if !matches!(job.state, JobState::Queued | JobState::Running) {
                    continue;
                }
                if let Some(snapshot) = center.cancel(&job.id).await {
                    emit_job_changed(&app, snapshot);
                }
            }
        }
    }
    // Callers that should follow the setting pass `auto_translate`. The Host
    // still reads the setting, so the renderer does not mirror it.
    let auto_translate = args.auto_translate
        && app
            .state::<crate::features::system::settings::AppSettingsStore>()
            .auto_translate_import();
    center.refresh_layout_backend().await;
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            &vault,
            &path,
            parse_lane(args.lane),
            args.force,
            auto_translate,
        )
        .await;
    if let Some(translate) = translate {
        // Queued behind the layout job; its own `job:changed` carries the row.
        emit_job_changed(&app, translate.clone());
        // Layout may have settled between the two enqueues (dedupe hit on a
        // running job); the finish event would then never wake the dependent.
        start_enqueued_job(&app, &center, &translate).await;
    }
    Ok(center.announce_and_start(&app, layout).await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobLatexCompileEnqueueArgs {
    pub vault_path: String,
    /// Absolute, or vault-relative .tex source path.
    pub tex_path: String,
    /// Engine id from the picker (pdflatex / xelatex / lualatex).
    pub engine: String,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub build: Option<crate::features::compile::types::LatexBuildOptions>,
}

#[tauri::command]
pub async fn job_latex_compile_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobLatexCompileEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let vault = try_vault!(&args.vault_path);
    // The .tex source is addressed by absolute path (it can live anywhere in
    // the vault, including outside papers/); resolve vault-relative input.
    let raw = Path::new(&args.tex_path);
    let tex_path = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        vault.join(raw)
    };
    let check_path = tex_path.clone();
    let exists = tokio::task::spawn_blocking(move || check_path.is_file())
        .await
        .unwrap_or(false);
    if !exists {
        return Err(CommandError::from(AppError::message(format!(
            "tex file not found: {}",
            tex_path.display()
        ))));
    }
    let tex_path = tex_path.to_string_lossy().to_string();
    let params =
        serde_json::json!({ "texPath": tex_path, "engine": args.engine, "build": args.build });
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_latex_compile(&vault, &tex_path, lane, args.force, Some(params))
        })
        .await)
}

#[tauri::command]
pub async fn job_download_assets_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_download_assets(&vault, &path, lane, args.force)
        })
        .await)
}

#[tauri::command]
pub async fn job_jev_smart_highlights_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_jev_smart_highlights(&vault, &path, lane, args.force)
        })
        .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobWindowEnqueueArgs {
    pub kind: JobKind,
    pub instance: String,
    pub vault_path: String,
    /// Only imports have a destination folder before the paper exists.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Dialogs, drafts and completion callbacks belong to the originating WebView.
#[tauri::command]
pub async fn job_window_enqueue(
    window: tauri::WebviewWindow,
    center: State<'_, JobCenter>,
    args: JobWindowEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let path = match args.kind {
        JobKind::Import => args.path.filter(|s| !s.is_empty()),
        JobKind::CitingScan | JobKind::LibraryIo | JobKind::MetadataRefresh
            if args.path.is_none() =>
        {
            None
        }
        _ => {
            return Err(CommandError::from(AppError::message(
                "invalid window job or scope",
            )))
        }
    };
    let vault = if args.kind == JobKind::Import
        && crate::core::remote::parse_remote_handle(&args.vault_path).is_some()
    {
        // The import command resolves the remote session, never a local directory.
        PathBuf::from(args.vault_path.trim())
    } else {
        try_vault!(&args.vault_path)
    };
    center
        .reap_stale_renderer_instances(window.app_handle(), window.label(), &args.instance)
        .await;
    let owner = super::RendererId {
        label: window.label().into(),
        instance: args.instance,
    };
    let snapshot = center
        .enqueue_window_job(
            owner.clone(),
            args.kind,
            vault,
            path,
            parse_lane(args.lane),
            args.force,
            args.params,
        )
        .await;
    // Dedupe can find another window's job. Never wait on a result held in its WebView.
    let id = super::JobId(snapshot.id.clone());
    if center.inner.lock().await.renderer_owners.get(&id) != Some(&owner) {
        return Err(CommandError::from(AppError::domain(
            "job_owner",
            "This operation is already running in another window",
        )));
    }
    Ok(center
        .announce_and_start(window.app_handle(), snapshot)
        .await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JobModelDownloadEnqueueArgs {
    #[serde(default)]
    pub lane: Option<JobLane>,
    #[serde(default)]
    pub force: bool,
}

/// Enqueue the global layout-model download (XDG cache; no vault/paper
/// target). Concurrent triggers dedupe into one active `ModelDownload` job
/// whose Host runner streams byte progress under the job id.
#[tauri::command]
pub async fn job_model_download_enqueue(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobModelDownloadEnqueueArgs,
) -> Result<JobSnapshot, CommandError> {
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || center.enqueue_model_download(lane, args.force))
        .await)
}

#[tauri::command]
pub async fn job_focus_paper(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobFocusPaperArgs,
) -> Result<Vec<JobSnapshot>, CommandError> {
    let (vault, path) = validate_job_paper(&args.vault_path, &args.path)?;
    let promoted = center.promote_paper(&vault, &path).await;
    for snapshot in &promoted {
        emit_job_changed(&app, snapshot.clone());
    }
    Ok(promoted)
}

#[tauri::command]
pub async fn job_cancel(
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    job_id: String,
) -> Result<bool, CommandError> {
    let Some(snapshot) = center.request_cancel(&job_id).await else {
        return Ok(false);
    };
    let settled = snapshot.state == JobState::Cancelled;
    emit_job_changed(&app, snapshot);
    if settled {
        center.drain_and_spawn(&app).await;
    }
    Ok(true)
}

#[tauri::command]
pub async fn job_report(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    center: State<'_, JobCenter>,
    args: JobReportArgs,
) -> Result<JobSnapshot, CommandError> {
    match center.report_renderer(window.label(), args).await {
        Some(snapshot) => {
            emit_job_changed(&app, snapshot.clone());
            // Terminal transitions notify `renderer_offer_runner`'s waiter,
            // and `run_job` runs `wake_and_spawn_dependents` -> `drain_and_spawn`.
            Ok(snapshot)
        }
        None => Err(CommandError::from(crate::core::error::AppError::message(
            "job not running or owned by another renderer",
        ))),
    }
}

#[tauri::command]
pub async fn job_list(
    center: State<'_, JobCenter>,
    args: JobListArgs,
) -> Result<Vec<JobSnapshot>, CommandError> {
    if let Some(id) = args.job_id {
        return Ok(center.snapshot(&id).await.into_iter().collect());
    }
    let vault = args
        .vault_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    Ok(center
        .list_filtered(vault.as_deref(), args.path.as_deref(), args.active_only)
        .await)
}
