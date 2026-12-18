//! Tauri command shells for auto-ingest.

use crate::core::command_util::try_vault;
use crate::core::error::CommandError;
use serde::Deserialize;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperIngestReconcileArgs {
    pub vault_path: String,
}

/// Startup reconcile: adopt bare `papers/` child folders and loose PDFs (created while the
/// app was closed) into the library. Fire-and-forget from the frontend's
/// `vault:opened` handler; returns the adopted count.
#[tauri::command]
pub async fn paper_ingest_reconcile(
    app: tauri::AppHandle,
    args: PaperIngestReconcileArgs,
) -> Result<u32, CommandError> {
    let vault = try_vault!(&args.vault_path);
    let adopted = super::reconcile_folders(&app, &vault).await;
    Ok(adopted as u32)
}
