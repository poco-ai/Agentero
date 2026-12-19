//! Tauri commands for device-local chrome & workspace layout persistence.

use crate::features::events_contract::{emit_global, LayoutChromeChangedEvent};
use crate::core::error::CommandError;
use crate::features::system::layout::{
    ChromeLayout, ChromeLayoutGetResult, ChromeLayoutPatch, LayoutStore, WorkspaceLayoutGetResult,
    WorkspaceLayoutPatch,
};
use tauri::{AppHandle, Manager};

/// Read the device-local chrome layout preferences (`chrome.json`).
#[tauri::command]
pub async fn layout_chrome_get(app: AppHandle) -> Result<ChromeLayoutGetResult, CommandError> {
    let store = app.state::<LayoutStore>();
    match store.get_chrome() {
        Ok(result) => Ok(result),
        Err(error) => Err(CommandError::from(error)),
    }
}

/// Apply a field-level patch to `chrome.json` and broadcast `layout:chrome-changed`
/// to all open windows when persisted state changed.
#[tauri::command]
pub async fn layout_chrome_patch(
    app: AppHandle,
    patch: ChromeLayoutPatch,
) -> Result<ChromeLayout, CommandError> {
    let store = app.state::<LayoutStore>();
    match store.patch_chrome(patch) {
        Ok((layout, changed)) => {
            if changed {
                let _ = emit_global(&app, &LayoutChromeChangedEvent(layout.clone()));
            }
            Ok(layout)
        }
        Err(error) => Err(CommandError::from(error)),
    }
}

/// Read the device-local workspace layout snapshot for a vault.
#[tauri::command]
pub async fn layout_workspace_get(
    app: AppHandle,
    vault_path: String,
) -> Result<WorkspaceLayoutGetResult, CommandError> {
    let store = app.state::<LayoutStore>();
    match store.get_workspace(&vault_path) {
        Ok(result) => Ok(result),
        Err(error) => Err(CommandError::from(error)),
    }
}

/// Apply a field-level patch to a vault's workspace layout snapshot.
#[tauri::command]
pub async fn layout_workspace_patch(
    app: AppHandle,
    vault_path: String,
    patch: WorkspaceLayoutPatch,
) -> Result<(), CommandError> {
    let store = app.state::<LayoutStore>();
    match store.patch_workspace(&vault_path, patch) {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}
