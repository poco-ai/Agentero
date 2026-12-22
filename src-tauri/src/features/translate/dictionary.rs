//! Local dictionary: no network, provider credentials, or Vault dependency.
use crate::core::error::{AppError, CommandError};
use agentero_core::features::translate::lexicon::{self, DictionaryEntry};
use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn dictionary_lookup(
    app: AppHandle,
    text: String,
    target_lang: String,
) -> Result<Vec<DictionaryEntry>, CommandError> {
    let path = dictionary_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || lexicon::lookup(&path, &text, &target_lang))
        .await
        .map_err(|e| AppError::message(e.to_string()))?
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn dictionary_lookup_many(
    app: AppHandle,
    terms: Vec<String>,
) -> Result<Vec<Vec<DictionaryEntry>>, CommandError> {
    let path = dictionary_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || lexicon::lookup_many(&path, &terms, "zh-CN"))
        .await
        .map_err(|e| AppError::message(e.to_string()))?
        .map_err(CommandError::from)
}

fn dictionary_path(app: &AppHandle) -> Result<std::path::PathBuf, CommandError> {
    let path = app
        .path()
        .resource_dir()
        .map_err(|e| AppError::message(e.to_string()))?
        .join("dictionary/lexicon.sqlite");
    let path = if cfg!(debug_assertions) && !path.exists() {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("dictionary/lexicon.sqlite")
    } else {
        path
    };
    Ok(path)
}
