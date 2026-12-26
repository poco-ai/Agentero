//! JobCenter runners for the import domain (`ParseBody` / `DownloadAssets` /
//! `RecognizeMetadata`).
//!
//! Registered at app startup (see `app::run`) so the JobCenter stays a pure
//! scheduler with no edges into import. The `DownloadAssets` runner owns the
//! post-download follow-up orchestration (PAPER.md backfill + layout pass);
//! the `RecognizeMetadata` runner owns the deferred-recognition pipeline
//! (probe → metadata/rename/merge → PAPER.md + refs + layout).

use crate::core::vault_session::VaultHolders;
use crate::features::jobs::{
    emit_job_changed, start_enqueued_job, JobCenter, JobKind, JobLane, RunOutcome, StartedJob,
};
use crate::features::paper::catalog::CapsCache;
use std::path::Path;
use std::sync::Arc;
use tauri::Manager;

/// Register the import job runners with the JobCenter.
pub fn register_job_runners(center: &JobCenter) {
    center.register_runner(JobKind::ParseBody, Arc::new(parse_body_runner));
    center.register_runner(JobKind::DownloadAssets, Arc::new(download_assets_runner));
    center.register_runner(
        JobKind::RecognizeMetadata,
        Arc::new(recognize_metadata_runner),
    );
}

/// Runner for [`JobKind::ParseBody`]: generate `PAPER.md` from PDF/TeX.
fn parse_body_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |_center, app, started| async move {
        let StartedJob {
            snapshot,
            vault_path: vault,
            paper_path,
            force,
            task_id,
            cancel_token,
            ..
        } = started;
        let Some(path) = paper_path else {
            return RunOutcome::Failed(Some("parse body job is missing paper path".into()));
        };
        let task_id = task_id.unwrap_or_else(|| snapshot.id.clone());
        let cache = app.state::<CapsCache>();
        let result = crate::features::paper::import::pdf_parse::parse_paper_body(
            crate::features::paper::import::pdf_parse::PaperParseBodyArgs {
                vault_path: vault.to_string_lossy().to_string(),
                path: path.clone(),
                force,
                task_id: Some(task_id),
            },
            Some(&cache),
        )
        .await;
        if cancel_token.is_cancelled() {
            return RunOutcome::Cancelled;
        }
        // A skipped or successful parse returns Ok with no error; a real
        // liteparse failure also returns Ok, carrying the reason.
        match result {
            Ok(parsed) => match parsed.error {
                Some(message) => RunOutcome::Failed(Some(message)),
                None => {
                    // Source preparation can add .bbl/.bib after an older refs pass.
                    crate::features::paper::analyze::refs::spawn_parse_after_import(
                        Some(&app),
                        &vault,
                        &path,
                    );
                    RunOutcome::Succeeded
                }
            },
            Err(e) => RunOutcome::Failed(Some(e.to_string())),
        }
    })
}

/// Runner for [`JobKind::DownloadAssets`]: download PDF/TeX for a paper, then
/// backfill `PAPER.md` + layout for the freshly-downloaded assets. Byte-level
/// progress flows via `job:progress` (task_id defaults to the job
/// id) to the projected "download" row.
fn download_assets_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let epoch = app.state::<VaultHolders>().epoch();
        let StartedJob {
            snapshot,
            vault_path: vault,
            paper_path,
            task_id,
            cancel_token,
            ..
        } = started;
        let Some(path) = paper_path else {
            return RunOutcome::Failed(Some("download assets job is missing paper path".into()));
        };
        let task_id = task_id.unwrap_or_else(|| snapshot.id.clone());
        let cache = app.state::<CapsCache>();
        let args = crate::features::paper::import::PaperDownloadAssetsArgs {
            vault_path: vault.to_string_lossy().to_string(),
            path: path.clone(),
            task_id: Some(task_id),
        };
        let host_app = crate::features::host_hooks::wrap(&app);
        let result = crate::features::paper::import::download_paper_assets_with_progress(
            args,
            Some(&host_app),
            Some(&cache),
        )
        .await;
        // Assets changed on disk: drop the stale capability bits.
        cache.invalidate(&vault, &path);
        if cancel_token.is_cancelled() {
            return RunOutcome::Cancelled;
        }

        match result {
            Ok(downloaded) => {
                // Commit/download no longer spawns through HostHooks. Enqueue
                // the returned plan (ParseBody when the asset flags ask for it,
                // plus ParseRefs) with the same jobs as before.
                crate::features::host_hooks::enqueue_preparation_plan(
                    &app,
                    &vault,
                    &downloaded.preparation,
                );
                // arXiv e-print template → `#submitted:` catalog tag. Best-effort:
                // never fail the download.
                if let Err(e) = crate::features::paper::venue::sync_venue_tag(&vault, &path) {
                    log::warn!(target: "agentero::import",
                        "venue tag refresh failed for {path}: {e}");
                }
                // Follow-ups only when a local PDF actually exists. TeX-only
                // downloads (or a failed PDF attempt) must not enqueue layout /
                // ParseBody — those jobs fail with "No local PDF".
                // ParseBody from the plan is already queued; don't enqueue it twice.
                let caps = cache.caps_for(&vault, &path);
                if caps.needs_paper_md() && !downloaded.preparation.has_parse_body() {
                    center
                        .submit_if_held_and_spawn(&app, &vault, epoch, || {
                            center.enqueue_parse_body(&vault, &path, JobLane::Normal, false, None)
                        })
                        .await;
                }
                if caps.has_pdf() {
                    // Shared import entry: layout plus the optional dependent
                    // background translation (settings gate inside).
                    spawn_layout_after_import(Some(&app), &vault, &path);
                }
                if let Some(issue) = downloaded.openreview_pdf_issue {
                    return RunOutcome::FailedWithPhase {
                        phase: issue.phase(),
                        error: issue.message().into(),
                    };
                }
                RunOutcome::Succeeded
            }
            Err(e) => RunOutcome::Failed(Some(e.to_string())),
        }
    })
}

/// Runner for [`JobKind::RecognizeMetadata`]: recognize a just-committed
/// local PDF import in the background (liteparse probe → Zotero recognizer →
/// identifier resolution or title search), land the result via `recognize::apply` (metadata
/// upsert / canonical-id rename / merge into an existing entry), then
/// orchestrate the PAPER.md + refs + layout follow-ups against the paper's
/// final path.
fn recognize_metadata_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let epoch = app.state::<VaultHolders>().epoch();
        let StartedJob {
            snapshot,
            vault_path: vault,
            paper_path,
            task_id,
            ..
        } = started;
        let Some(path) = paper_path else {
            return RunOutcome::Failed(Some("recognize metadata job is missing paper path".into()));
        };
        let task_id = task_id.unwrap_or_else(|| snapshot.id.clone());
        let cache = app.state::<CapsCache>();
        let index = app
            .state::<crate::features::markdown::wiki::WikiIndexState>()
            .handle();

        // Locate the main PDF (paper_commit convention: `{folder-id}.pdf`).
        let folder_id = path.rsplit(['/', '\\']).next().unwrap_or_default();
        let pdf = vault.join(&path).join(format!("{folder_id}.pdf"));
        if !pdf.is_file() {
            return RunOutcome::Succeeded; // nothing to recognize without a PDF
        }

        let translator_base =
            crate::features::paper::import::DEFAULT_TRANSLATOR_BASE_URL.to_string();

        let known_title = match crate::features::paper::catalog::papers::get_by_path(&vault, &path)
        {
            Ok(paper) => paper
                .filter(|paper| paper.meta_source.as_deref() != Some("manual"))
                .map(|paper| paper.title),
            Err(e) => return RunOutcome::Failed(Some(e.to_string())),
        };
        let probe =
            crate::features::paper::import::recognize::pdf_recognize::recognize_and_resolve(
                &pdf,
                &translator_base,
                Some(&task_id),
                known_title.as_deref(),
            )
            .await;

        // Cancelled mid-probe: land nothing; the paper keeps its placeholder.
        if crate::features::paper::import::is_task_cancelled(&task_id)
            || (probe.status == "error"
                && probe.error.as_deref().is_some_and(|e| {
                    e.contains(crate::features::paper::import::pdf_parse::CANCELLED_MESSAGE)
                }))
        {
            return RunOutcome::Cancelled;
        }

        let host_app = crate::features::host_hooks::wrap(&app);
        let event_vault = std::path::PathBuf::from(&snapshot.vault_id);
        let outcome = crate::features::paper::import::recognize::apply::apply_probe_result(
            Some(&host_app),
            &vault,
            &event_vault,
            Some(&cache),
            index,
            &path,
            &probe,
        )
        .await;

        // Follow-ups run against the paper's final path (post rename/merge).
        let final_path = match &outcome {
            Ok(crate::features::paper::import::recognize::apply::RecognizeApply::Renamed {
                from,
                to,
            }) => {
                log::info!(target: "agentero::import",
                    "recognized paper renamed: {from} -> {to}");
                to.clone()
            }
            Ok(crate::features::paper::import::recognize::apply::RecognizeApply::Merged {
                into,
            }) => {
                log::info!(target: "agentero::import",
                    "recognized paper merged into existing entry: {into}");
                into.clone()
            }
            Ok(crate::features::paper::import::recognize::apply::RecognizeApply::Skipped(
                reason,
            )) => {
                log::info!(target: "agentero::import",
                    "recognition not applied ({reason}): {path}");
                path.clone()
            }
            _ => path.clone(),
        };
        cache.invalidate(&vault, &path);
        cache.invalidate(&vault, &final_path);
        // A recognized PDF just gained an arXiv id (and maybe a venue): let the
        // catalog fill follow-ups run against the final path.
        crate::features::paper::discovery::pwc::spawn_enrich(&vault, &final_path);

        // Only report an unresolved result if it was applied; a removed paper
        // or a manual edit made during the probe must not trigger a warning.
        let applied = outcome.as_ref().is_ok_and(|result| {
            !matches!(
                result,
                crate::features::paper::import::recognize::apply::RecognizeApply::Skipped(_)
            )
        });
        if applied {
            let warning = if probe.warning.as_deref() == Some("arxiv_rate_limited")
                && probe
                    .title
                    .as_deref()
                    .is_none_or(|title| title.trim().is_empty())
            {
                Some("arxiv_rate_limited")
            } else if probe.status == "no-match"
                && crate::features::paper::import::recognize::pdf_recognize::canonical_base_id(
                    &probe,
                )
                .is_none()
            {
                Some("no_match")
            } else {
                None
            };
            if let Some(warning) = warning {
                center
                    .merge_running_job_params(
                        &snapshot.id,
                        serde_json::json!({ "warning": warning, "arxivId": probe.arxiv_id }),
                    )
                    .await;
            }
        }

        let final_caps = cache.caps_for(&vault, &final_path);
        if final_caps.needs_paper_md()
            || crate::features::paper::catalog::papers::get_by_path(&vault, &final_path)
                .ok()
                .flatten()
                .is_some_and(|paper| {
                    agentero_core::features::paper::source::needs_preparation(&vault, &paper)
                })
        {
            center
                .submit_if_held_and_spawn(&app, &vault, epoch, || {
                    center.enqueue_parse_body(&vault, &final_path, JobLane::Normal, false, None)
                })
                .await;
        }
        crate::features::paper::analyze::refs::spawn_parse_after_import(
            Some(&app),
            &vault,
            &final_path,
        );
        if final_caps.has_pdf() {
            spawn_layout_after_import(Some(&app), &vault, &final_path);
        }

        match outcome {
            Ok(_) if applied && probe.status == "error" => RunOutcome::Failed(probe.error),
            Ok(_) => RunOutcome::Succeeded,
            Err(e) => RunOutcome::Failed(Some(e.to_string())),
        }
    })
}

/// Import follow-up for entry points that write the PDF outside the
/// `DownloadAssets` runner (plaza, Connector attachments): enqueue and start
/// layout analysis and, when Settings → Translate → auto-translate-after-import
/// is on, its dependent background translation. No-op without an app handle
/// (headless / CLI) or when the vault is no longer held.
pub fn spawn_layout_after_import(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let epoch = app.state::<VaultHolders>().epoch();
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        let holders = app.state::<VaultHolders>();
        let Some(session) = holders.session_at(&vault, epoch).await else {
            return;
        };
        let settings = app.state::<crate::features::system::settings::AppSettingsStore>();
        let backend = settings.layout_backend();
        let remote_concurrency = settings.layout_remote_concurrency();
        let auto_translate = settings.auto_translate_import();
        center
            .apply_layout_backend(&backend, remote_concurrency)
            .await;
        let pair = {
            let Some(_gate) = session.enter().await else {
                return;
            };
            center
                .enqueue_layout_analysis_with_translate(
                    &vault,
                    &path_rel,
                    JobLane::Normal,
                    false,
                    auto_translate,
                )
                .await
        };
        let (layout, translate) = pair;
        emit_job_changed(&app, layout.clone());
        if let Some(translate) = translate {
            emit_job_changed(&app, translate.clone());
            // The layout job may already have settled (dedupe hit); wake the
            // dependent here instead of relying on a finish event.
            start_enqueued_job(&app, &center, &translate).await;
        }
        start_enqueued_job(&app, &center, &layout).await;
    });
}

pub fn spawn_parse_body_after_assets(
    app: Option<&tauri::AppHandle>,
    vault: &Path,
    path_rel: &str,
    force: bool,
) {
    let Some(app) = app else {
        return;
    };
    let epoch = app.state::<VaultHolders>().epoch();
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        center
            .submit_if_held_and_spawn(&app, &vault, epoch, || {
                center.enqueue_parse_body(&vault, &path_rel, JobLane::Normal, force, None)
            })
            .await;
    });
}

/// Enqueue + try-start one deferred-recognition job for a freshly committed
/// local PDF import (see `import_one_local_pdf`).
pub fn spawn_recognize_metadata(app: Option<&tauri::AppHandle>, vault: &Path, path_rel: &str) {
    let Some(app) = app else {
        return;
    };
    let epoch = app.state::<VaultHolders>().epoch();
    let app = app.clone();
    let vault = vault.to_path_buf();
    let path_rel = path_rel.to_string();
    tauri::async_runtime::spawn(async move {
        let center = app.state::<JobCenter>().handle();
        center
            .submit_if_held_and_spawn(&app, &vault, epoch, || {
                center.enqueue_recognize_metadata(&vault, &path_rel, JobLane::Normal, false)
            })
            .await;
    });
}
