use crate::core::error::CommandError;

use super::{PendingUiRequest, PendingVaultOpen, UiRequestPayload};

/// Take the pending open path (startup race: frontend ready after Host queued).
#[tauri::command]
pub fn vault_open_take_pending(
    state: tauri::State<'_, PendingVaultOpen>,
) -> Result<Option<String>, CommandError> {
    Ok(state.take())
}

/// Take the pending UI action request (startup race for `ui:request`).
#[tauri::command]
pub fn ui_request_take_pending(
    state: tauri::State<'_, PendingUiRequest>,
) -> Result<Option<UiRequestPayload>, CommandError> {
    Ok(state.take())
}
