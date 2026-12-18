use crate::core::blocking::run_blocking;
use crate::core::error::CommandError;

use super::{load_system_cjk_font, ExportFontPayload};

/// Read a system font suitable for PDF export and PDFium's local CJK fallback.
///
/// Async + `run_blocking`: reading a multi-megabyte font file must not run on
/// the main thread (Windows UI message pump).
#[tauri::command]
pub async fn export_system_cjk_font() -> Result<ExportFontPayload, CommandError> {
    run_blocking(|| match load_system_cjk_font() {
        Ok(payload) => Ok(payload),
        Err(e) => Err(CommandError::from(e)),
    })
    .await
}
