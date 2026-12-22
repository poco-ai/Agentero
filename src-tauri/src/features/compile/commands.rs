//! LaTeX compilation Tauri command wrappers over `agentero_core::features::compile`.

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use crate::features::jobs::{parse_lane, JobCenter, JobLane, JobSnapshot};
use agentero_core::features::compile::{
    self,
    project::LatexProjectInfo,
    root::LatexRoot,
    tools::{SyncTexLocation, SyncTexSource},
    types::{LatexArtifacts, LatexBuildOptions},
    LatexEngine, LatexLintDiagnostic,
};
use serde::Deserialize;
use std::path::Path;
use tauri::State;

#[tauri::command]
pub async fn detect_latex_engines() -> Result<Vec<LatexEngine>, CommandError> {
    compile::detect_latex_engines().await
}

#[tauri::command]
pub async fn clean_latex_aux_files(tex_path: String) -> Result<(), CommandError> {
    compile::clean_latex_aux_files(tex_path).await
}

#[tauri::command]
pub async fn chktex_lint(
    tex_path: String,
    content: String,
) -> Result<Vec<LatexLintDiagnostic>, CommandError> {
    compile::chktex_lint(tex_path, content).await
}

#[tauri::command]
pub async fn resolve_latex_root(
    tex_path: String,
    vault_path: String,
) -> Result<LatexRoot, CommandError> {
    compile::root::resolve_latex_root(tex_path, vault_path).await
}

#[tauri::command]
pub async fn latex_build_artifacts(
    root_path: String,
    build: Option<LatexBuildOptions>,
) -> Result<LatexArtifacts, CommandError> {
    compile::types::latex_build_artifacts(root_path, build).await
}

#[tauri::command]
pub async fn latex_project_inspect(
    tex_path: String,
    vault_path: String,
    root_path: Option<String>,
    build: Option<LatexBuildOptions>,
) -> Result<LatexProjectInfo, CommandError> {
    compile::project::latex_project_inspect(tex_path, vault_path, root_path, build).await
}

#[tauri::command]
pub async fn latex_synctex_forward(
    pdf_path: String,
    tex_path: String,
    line: u32,
    column: u32,
) -> Result<Vec<SyncTexLocation>, CommandError> {
    compile::tools::latex_synctex_forward(pdf_path, tex_path, line, column).await
}

#[tauri::command]
pub async fn latex_synctex_backward(
    pdf_path: String,
    page: u32,
    x: f64,
    y: f64,
) -> Result<Option<SyncTexSource>, CommandError> {
    compile::tools::latex_synctex_backward(pdf_path, page, x, y).await
}

#[tauri::command]
pub async fn latex_clean(
    root_path: String,
    build: Option<LatexBuildOptions>,
) -> Result<(), CommandError> {
    compile::tools::latex_clean(root_path, build).await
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
    pub build: Option<LatexBuildOptions>,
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
    let root = vault.clone();
    let (tex_path, resource) = tokio::task::spawn_blocking(move || {
        if !tex_path.is_file() {
            return Err(AppError::message(format!(
                "tex file not found: {}",
                tex_path.display()
            )));
        }
        let absolute = crate::core::fs::canonicalize_best_effort(&tex_path)
            .to_string_lossy()
            .into_owned();
        let resource =
            crate::core::fs::vault_relative(&root, &absolute).unwrap_or_else(|| absolute.clone());
        Ok((absolute, resource))
    })
    .await
    .map_err(|e| AppError::message(e.to_string()))??;
    let params =
        serde_json::json!({ "texPath": tex_path, "engine": args.engine, "build": args.build });
    let lane = parse_lane(args.lane);
    Ok(center
        .submit_and_spawn(&app, || {
            center.enqueue_latex_compile(&vault, &resource, lane, args.force, Some(params))
        })
        .await)
}
