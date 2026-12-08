//! Tauri commands for device-local chrome & workspace layout persistence.

use crate::core::error::{map_err, ApiResult};
use crate::features::system::layout::{
    ChromeLayout, ChromeLayoutGetResult, ChromeLayoutPatch, LayoutStore, WorkspaceLayoutGetResult,
    WorkspaceLayoutPatch, LAYOUT_CHROME_CHANGED_EVENT,
};
use tauri::{AppHandle, Emitter, Manager};

/// Read the device-local chrome layout preferences (`chrome.json`).
#[tauri::command]
#[specta::specta]
pub async fn layout_chrome_get(app: AppHandle) -> ApiResult<ChromeLayoutGetResult> {
    let store = app.state::<LayoutStore>();
    match store.get_chrome() {
        Ok(result) => ApiResult::ok(result),
        Err(error) => map_err(error),
    }
}

/// Apply a field-level patch to `chrome.json` and broadcast `layout:chrome-changed`
/// to all open windows when persisted state changed.
#[tauri::command]
#[specta::specta]
pub async fn layout_chrome_patch(
    app: AppHandle,
    patch: ChromeLayoutPatch,
) -> ApiResult<ChromeLayout> {
    let store = app.state::<LayoutStore>();
    match store.patch_chrome(patch) {
        Ok((layout, changed)) => {
            if changed {
                let _ = app.emit(LAYOUT_CHROME_CHANGED_EVENT, &layout);
            }
            ApiResult::ok(layout)
        }
        Err(error) => map_err(error),
    }
}

/// Read the device-local workspace layout snapshot for a vault.
#[tauri::command]
#[specta::specta]
pub async fn layout_workspace_get(
    app: AppHandle,
    vault_path: String,
) -> ApiResult<WorkspaceLayoutGetResult> {
    let store = app.state::<LayoutStore>();
    match store.get_workspace(&vault_path) {
        Ok(result) => ApiResult::ok(result),
        Err(error) => map_err(error),
    }
}

/// Apply a field-level patch to a vault's workspace layout snapshot.
#[tauri::command]
#[specta::specta]
pub async fn layout_workspace_patch(
    app: AppHandle,
    vault_path: String,
    patch: WorkspaceLayoutPatch,
) -> ApiResult<()> {
    let store = app.state::<LayoutStore>();
    match store.patch_workspace(&vault_path, patch) {
        Ok(()) => ApiResult::ok(()),
        Err(error) => map_err(error),
    }
}
