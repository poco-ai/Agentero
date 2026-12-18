//! LaTeX compilation Tauri command wrappers over `agentero_core::features::compile`.

use crate::core::error::CommandError;
use agentero_core::features::compile::{
    self,
    project::LatexProjectInfo,
    root::LatexRoot,
    tools::{SyncTexLocation, SyncTexSource},
    types::{LatexArtifacts, LatexBuildOptions},
    LatexEngine, LatexLintDiagnostic,
};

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
