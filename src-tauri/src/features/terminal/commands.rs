use crate::features::terminal;
use crate::features::terminal::presets::TerminalAppStatus;
use crate::core::blocking::run_blocking;
use crate::core::error::{AppError, CommandError};
use crate::features::system::settings::AppSettingsStore;
use serde::Serialize;
use std::path::PathBuf;
use tauri::State;

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenInTerminalResult {
    /// Absolute directory opened as the terminal cwd.
    pub cwd: String,
}

/// List known external terminals for the "Open in Terminal" preference.
#[tauri::command]
pub async fn terminal_apps_probe() -> Result<Vec<TerminalAppStatus>, CommandError> {
    run_blocking(|| Ok(terminal::presets::probe())).await
}

/// Open the preferred terminal (or the system default when unset/unavailable)
/// at `path`. Directories open as themselves; files open their parent directory.
#[tauri::command]
pub fn path_open_in_terminal(
    path: String,
    store: State<'_, AppSettingsStore>,
) -> Result<OpenInTerminalResult, CommandError> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err(CommandError::from(AppError::message("path is required")));
    }
    // A poisoned lock or redacted-settings failure must not block the action:
    // an empty preference simply means the system default.
    let preferred = store
        .get()
        .map(|result| result.settings.terminal_app)
        .unwrap_or_default();
    match terminal::open_in_terminal(&p, &preferred) {
        Ok(cwd) => Ok(OpenInTerminalResult {
            cwd: cwd.to_string_lossy().into_owned(),
        }),
        Err(e) => Err(CommandError::from(e)),
    }
}
