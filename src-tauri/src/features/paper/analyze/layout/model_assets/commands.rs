//! Tauri commands for layout ONNX model status.
//!
//! The download itself runs as a JobCenter `ModelDownload` job (Host runner in
//! the parent module); enqueue via `job_model_download_enqueue`.

use super::{status, LayoutModelStatus};
use crate::core::error::CommandError;

#[tauri::command]
pub fn layout_model_status() -> Result<LayoutModelStatus, CommandError> {
    Ok(status())
}
