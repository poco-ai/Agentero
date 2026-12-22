//! Zotero commands: library scan/migrate (fully local) and catalog
//! export/import through the Translator Runtime.

use super::{
    export_catalog, import_catalog_with_mode, preview_catalog, scan_zotero, MigrateProgress,
    PaperExportArgs, PaperExportPreviewArgs, PaperExportPreviewResult, PaperExportResult,
    ZoteroMigrateArgs, ZoteroMigrateResult, ZoteroScan, ZoteroScanArgs,
};
use crate::core::blocking::run_blocking;
use crate::core::error::CommandError;
use crate::core::remote::parse_remote_handle;
use crate::features::paper::import::RemoteImportOps;
use crate::features::paper::import::{PaperImportArgs, PaperImportResult};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;

/// Read-only preview of a Zotero data directory (item + local-PDF counts).
#[tauri::command]
pub async fn zotero_scan(args: ZoteroScanArgs) -> Result<ZoteroScan, CommandError> {
    run_blocking(move || {
        use crate::core::log_util::{trunc, OpTimer};

        let op = OpTimer::start_with(
            "zotero_scan",
            format!("path={}", trunc(&args.zotero_dir, 160)),
        );
        op.finish_result(scan_zotero(args))
    })
    .await
}

/// Migrate a Zotero library into `papers/…` + catalog; optionally copy PDFs.
/// Streams `{current,total,phase}` progress to the UI via `on_progress`.
#[tauri::command]
pub async fn zotero_migrate(
    app: tauri::AppHandle,
    args: ZoteroMigrateArgs,
    on_progress: Channel<MigrateProgress>,
) -> Result<ZoteroMigrateResult, CommandError> {
    use crate::features::jobs::{JobCenter, JobKind, RunOutcome};
    JobCenter::run_command(
        app,
        JobKind::ZoteroMigrate,
        args.vault_path.clone(),
        move |center, app, started| async move {
            let result = migrate_with_progress(&app, &center, &started, args, on_progress).await?;
            let outcome = if result.unprocessed > 0 {
                RunOutcome::Cancelled
            } else {
                RunOutcome::Succeeded
            };
            Ok((result, outcome))
        },
    )
    .await
}

async fn migrate_with_progress(
    app: &tauri::AppHandle,
    center: &crate::features::jobs::JobCenter,
    started: &crate::features::jobs::StartedJob,
    args: ZoteroMigrateArgs,
    on_progress: Channel<MigrateProgress>,
) -> Result<ZoteroMigrateResult, CommandError> {
    let (sender, forwarder) = center.progress_reporter(app.clone(), started.snapshot.id.clone());
    use crate::core::log_util::{trunc, OpTimer};

    let op = OpTimer::start_with(
        "zotero_migrate",
        format!("path={}", trunc(&args.zotero_dir, 160)),
    );
    let report = move |current, total, phase: &str| {
        if total > 0 {
            sender.report(current as f32 * 100.0 / total as f32, phase);
        }
        let _ = on_progress.send(MigrateProgress {
            current,
            total,
            phase: phase.to_string(),
        });
    };
    let note_mode = crate::features::paper::import::note_mode_from_app(app);
    let on_imported = |vault: &std::path::Path, path: &str| {
        crate::features::paper::import::job_runners::spawn_parse_body_after_assets(
            Some(app),
            vault,
            path,
            false,
        );
    };
    let result = op.finish_result_ok_extra(
        super::db::migrate_zotero_cancellable(args, report, Some(&on_imported), note_mode, || started.cancel_token.is_cancelled()).await,
        |r| {
            format!(
                "imported={} skipped={} ignored_unsupported={} merged_duplicates={} relocated={} notes_added={} standalone_notes={}",
                r.imported,
                r.skipped,
                r.ignored_unsupported,
                r.merged_duplicates,
                r.relocated,
                r.notes_added,
                r.standalone_notes
            )
        },
    )?;
    forwarder.finish().await;
    Ok(result)
}

/// Export catalog papers: BibTeX / text citations are generated locally,
/// other formats go via Translator `POST /export`. Accepts a selection
/// (folder / explicit papers / whole catalog).
#[tauri::command]
pub async fn paper_export(args: PaperExportArgs) -> Result<PaperExportResult, CommandError> {
    use crate::core::log_util::OpTimer;

    let format = args.format.as_deref().unwrap_or("bibtex");
    let op = OpTimer::start_with("paper_export", format!("format={format}"));
    op.finish_result(export_catalog(args).await)
}

/// Read-only export preview for the export panel: generate BibTeX or text
/// citations locally (offline) with the preflight report. No files, no
/// translator round-trip.
#[tauri::command]
pub async fn paper_export_preview(
    args: PaperExportPreviewArgs,
) -> Result<PaperExportPreviewResult, CommandError> {
    use crate::core::log_util::{trunc, OpTimer};

    run_blocking(move || {
        let op = OpTimer::start_with(
            "paper_export_preview",
            format!("format={}", trunc(&args.format, 160)),
        );
        op.finish_result(preview_catalog(args))
    })
    .await
}

/// Import BibTeX/RIS/… via Translator `POST /import`, write papers into vault + catalog.
#[tauri::command]
pub async fn paper_import(
    app: tauri::AppHandle,
    remote: State<'_, Arc<dyn RemoteImportOps>>,
    args: PaperImportArgs,
) -> Result<PaperImportResult, CommandError> {
    use crate::core::log_util::OpTimer;

    let op = OpTimer::start("paper_import");
    let note_mode = crate::features::paper::import::note_mode_from_app(&app);
    if let Some(session_id) = parse_remote_handle(&args.vault_path).map(str::to_owned) {
        return op.finish_result_ok_extra(
            remote
                .import_catalog_remote(&session_id, args, note_mode)
                .await,
            |r| format!("imported={} skipped={}", r.imported, r.skipped),
        );
    }
    let host_app = crate::features::host_hooks::wrap(&app);
    op.finish_result_ok_extra(
        import_catalog_with_mode(args, Some(&host_app), note_mode).await,
        |r| format!("imported={} skipped={}", r.imported, r.skipped),
    )
}
