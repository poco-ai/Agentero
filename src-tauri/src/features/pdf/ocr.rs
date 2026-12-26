use crate::core::{
    blocking::run_blocking,
    error::{AppError, CommandError},
};
use agentero_core::features::pdf::ocr_index::{self, OcrRead};

#[tauri::command]
pub async fn pdf_ocr_read(
    vault_path: String,
    path: String,
    page: Option<u32>,
    query: Option<String>,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<OcrRead, CommandError> {
    run_blocking(move || {
        let read = || -> Result<_, AppError> {
            let vault = agentero_core::fs::resolve_vault(&vault_path)?.canonicalize()?;
            let (paper, _) = agentero_core::fs::resolve_paper_dir(&vault, &path)?;
            let paper = paper.canonicalize()?;
            if !paper.starts_with(&vault) || paper == vault {
                return Ok(OcrRead::default());
            }
            let Some(pdf) = agentero_core::features::paper::capabilities::find_local_pdf(&paper)
            else {
                return Ok(OcrRead::default());
            };
            let pdf = pdf.canonicalize()?;
            if !pdf.starts_with(&paper) {
                return Ok(OcrRead::default());
            }
            ocr_index::read(&pdf, page, query.as_deref(), case_sensitive, whole_word)
        };
        read().map_err(CommandError::from)
    })
    .await
}
