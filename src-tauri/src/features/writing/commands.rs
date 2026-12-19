//! Writing-project Tauri command wrappers over `agentero_core::features::writing`.

use crate::core::error::{AppError, CommandError};
use agentero_core::features::writing::cloud::cloud_state;
use agentero_core::features::writing::sync::{
    read_git_diff, read_git_log, restore_tree, sync_project, WritingGitDiff, WritingGitLog,
    WritingSyncReport,
};
use std::path::Path;

#[tauri::command]
pub async fn writing_cloud_state(
    vault_path: String,
    project_id: String,
    checkpoint: Option<String>,
) -> Result<Option<String>, CommandError> {
    match tokio::task::spawn_blocking(move || cloud_state(&vault_path, &project_id, checkpoint))
        .await
    {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(CommandError::from(error)),
        Err(error) => Err(CommandError::from(AppError::message(error.to_string()))),
    }
}

#[tauri::command]
pub async fn writing_sync_project(
    project_dir: String,
    remote: String,
    branch: String,
) -> Result<WritingSyncReport, CommandError> {
    match sync_project(Path::new(&project_dir), &remote, &branch).await {
        Ok(value) => Ok(value),
        Err(err) => Err(CommandError::from(err)),
    }
}

#[tauri::command]
pub async fn writing_git_log(project_dir: String) -> Result<WritingGitLog, CommandError> {
    match read_git_log(Path::new(&project_dir)).await {
        Ok(value) => Ok(value),
        Err(err) => Err(CommandError::from(err)),
    }
}

#[tauri::command]
pub async fn writing_git_diff(
    project_dir: String,
    commit: String,
) -> Result<WritingGitDiff, CommandError> {
    match read_git_diff(Path::new(&project_dir), &commit).await {
        Ok(value) => Ok(value),
        Err(err) => Err(CommandError::from(err)),
    }
}

#[tauri::command]
pub async fn writing_git_restore(
    project_dir: String,
    commit: String,
) -> Result<WritingSyncReport, CommandError> {
    match restore_tree(Path::new(&project_dir), &commit).await {
        Ok(value) => Ok(value),
        Err(err) => Err(CommandError::from(err)),
    }
}
