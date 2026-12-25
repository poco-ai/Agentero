//! Local layout writes share the paper commit guard with rename and trash.
use crate::core::blocking::run_blocking;
use crate::core::error::{AppError, CommandError};
use agentero_core::features::paper::with_paper_target;
use serde::Deserialize;
use std::path::Path;
use tauri_plugin_fs::FsExt;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutWriteTarget {
    identity: String,
    job_id: Option<String>,
}

#[tauri::command]
pub async fn layout_paper_identity(
    app: tauri::AppHandle,
    paper_abs_path: String,
) -> Result<String, CommandError> {
    run_blocking(move || {
        let paper = Path::new(&paper_abs_path);
        if !app.fs_scope().is_allowed(paper) {
            return Err(CommandError::from(AppError::message(
                "paper outside filesystem scope",
            )));
        }
        with_paper_target(paper, None, Ok).map_err(CommandError::from)
    })
    .await
}

pub(crate) async fn write_sidecar(
    app: tauri::AppHandle,
    paper: String,
    target: Option<LayoutWriteTarget>,
    name: &'static str,
    write: impl FnOnce(&Path) -> Result<(), AppError> + Send + 'static,
) -> Result<(), CommandError> {
    run_blocking(move || {
        let paper = Path::new(&paper);
        let source = paper.join("source");
        let path = source.join(name);
        let expected = target.as_ref().map(|t| t.identity.as_str());
        with_paper_target(paper, expected, |_| {
            if let Some(job) = target.as_ref().and_then(|t| t.job_id.as_deref()) {
                if crate::features::jobs::task_cancel_token(job).is_none_or(|t| t.is_cancelled()) {
                    return Err(AppError::message("layout job cancelled"));
                }
            }
            if !app.fs_scope().is_allowed(&path) || source.is_symlink() {
                return Err(AppError::message("invalid paper sidecar path"));
            }
            if !source.is_dir() {
                std::fs::create_dir(&source)?;
            }
            write(&path)
        })
        .map_err(CommandError::from)
    })
    .await
}

#[tauri::command]
pub async fn layout_sidecar_write(
    app: tauri::AppHandle,
    paper_abs_path: String,
    target: Option<LayoutWriteTarget>,
    index: bool,
    content: String,
) -> Result<(), CommandError> {
    let name = if index {
        "layout-index.json"
    } else {
        "layout.json"
    };
    write_sidecar(app, paper_abs_path, target, name, move |path| {
        crate::core::fs::atomic_write(path, content.as_bytes())?;
        if index {
            if let Some(paper_dir) = path.parent().and_then(Path::parent) {
                match agentero_core::features::pdf::layout_images::sync_layout_index_images(
                    paper_dir, true,
                ) {
                    Ok(report) => {
                        for warning in report.warnings {
                            log::warn!(target: "agentero::layout", "{warning}");
                        }
                    }
                    Err(err) => {
                        log::warn!(target: "agentero::layout", "layout image extraction failed: {err}");
                    }
                }
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn layout_ensure_images(
    app: tauri::AppHandle,
    paper_abs_path: String,
    target: Option<LayoutWriteTarget>,
) -> Result<(), CommandError> {
    run_blocking(move || {
        let paper = Path::new(&paper_abs_path);
        let expected = target.as_ref().map(|t| t.identity.as_str());
        with_paper_target(paper, expected, |_| {
            if !app.fs_scope().is_allowed(paper) {
                return Err(AppError::message("paper outside filesystem scope"));
            }
            match agentero_core::features::pdf::layout_images::sync_layout_index_images(
                paper, false,
            ) {
                Ok(report) => {
                    for warning in report.warnings {
                        log::warn!(target: "agentero::layout", "{warning}");
                    }
                }
                Err(err) => {
                    log::warn!(target: "agentero::layout", "layout image backfill failed: {err}");
                }
            }
            Ok(())
        })
        .map_err(CommandError::from)
    })
    .await
}
