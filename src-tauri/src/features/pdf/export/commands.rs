use crate::core::blocking::run_blocking;
use crate::core::error::CommandError;

use super::load_system_cjk_font;

/// Read a system font suitable for PDF export and PDFium's local CJK fallback.
///
/// Async + `run_blocking`: reading a multi-megabyte font file must not run on
/// the main thread (Windows UI message pump).
#[tauri::command]
pub async fn export_system_cjk_font() -> Result<tauri::ipc::Response, CommandError> {
    run_blocking(|| load_system_cjk_font().map_err(CommandError::from))
        .await
        .map(tauri::ipc::Response::new)
}
