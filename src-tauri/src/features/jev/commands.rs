//! Tauri commands for TypeSafe jEV smart highlighting.

use crate::core::decision::SystemOneProvider;
use crate::core::error::CommandError;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn jev_probe_health(
    provider: State<'_, Arc<SystemOneProvider>>,
) -> Result<(), CommandError> {
    match crate::features::jev::service::jev_probe_health(&provider).await {
        Ok(()) => Ok(()),
        Err(err) => Err(CommandError::from(err)),
    }
}
