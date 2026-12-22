use crate::core::error::CommandError;

use super::{collect_status, install, uninstall, FinderServiceStatus};
use tauri::{AppHandle, Runtime};

#[tauri::command]
pub fn finder_service_status<R: Runtime>(
    _app: AppHandle<R>,
) -> Result<FinderServiceStatus, CommandError> {
    Ok(collect_status())
}

#[tauri::command]
pub async fn finder_service_install<R: Runtime>(
    _app: AppHandle<R>,
) -> Result<FinderServiceStatus, CommandError> {
    match install() {
        Ok(status) => Ok(status),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub fn finder_service_uninstall<R: Runtime>(
    _app: AppHandle<R>,
) -> Result<FinderServiceStatus, CommandError> {
    match uninstall() {
        Ok(status) => Ok(status),
        Err(e) => Err(CommandError::from(e)),
    }
}
