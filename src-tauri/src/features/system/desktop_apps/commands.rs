use crate::core::blocking::run_blocking;
use crate::core::error::CommandError;
use crate::features::system::desktop_apps::{
    open_desktop_app, probe_desktop_apps, DesktopAppId, DesktopAppStatus,
};

/// List which known desktop apps are installed on this machine.
#[tauri::command]
pub async fn desktop_apps_probe() -> Result<Vec<DesktopAppStatus>, CommandError> {
    run_blocking(|| Ok(probe_desktop_apps())).await
}

/// Launch one installed desktop app (macOS, Windows or Linux).
#[tauri::command]
pub async fn desktop_app_open(id: DesktopAppId) -> Result<(), CommandError> {
    run_blocking(move || match open_desktop_app(id) {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    })
    .await
}
