use crate::core::error::CommandError;

use super::{PendingDelivery, PendingUiRequest, PendingVaultOpen, UiRequestPayload};

/// Acknowledge the previous delivery and retrieve the pending open path (startup race: frontend ready after Host queued).
#[tauri::command]
pub fn vault_open_take_pending(
    window: tauri::WebviewWindow,
    ack: Option<String>,
    state: tauri::State<'_, PendingVaultOpen>,
) -> Result<Option<PendingDelivery<String>>, CommandError> {
    Ok(state.next(window.label(), ack.as_deref()))
}

/// Acknowledge the previous delivery and retrieve the pending UI action request (startup race for `ui:request`).
#[tauri::command]
pub fn ui_request_take_pending(
    window: tauri::WebviewWindow,
    ack: Option<String>,
    state: tauri::State<'_, PendingUiRequest>,
) -> Result<Option<PendingDelivery<UiRequestPayload>>, CommandError> {
    Ok(state.next(window.label(), ack.as_deref()))
}
