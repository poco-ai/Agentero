//! Catalog reads shared by the desktop, remote mirror and bridge.

use super::{
    papers::{self, PaperRecord},
    CapsCache,
};
use crate::error::AppError;
use serde::Serialize;
use std::path::Path;

/// An explicit path takes precedence, even if it misses. An explicit ID
/// selects the first path. Free-form references use [`papers::resolve_paper`]
/// instead, which reports ambiguous IDs.
pub fn get_by_path_or_id(
    vault: &Path,
    path: Option<&str>,
    id: Option<&str>,
) -> Result<PaperRecord, AppError> {
    match (path, id) {
        (Some(path), _) if !path.trim().is_empty() => papers::get_by_path(vault, path)?,
        (_, Some(id)) if !id.trim().is_empty() => papers::get_by_id(vault, id)?,
        _ => return Err(AppError::message("path or id is required")),
    }
    .ok_or_else(|| AppError::message("paper not found in catalog"))
}

/// One library row: the catalog record plus a local-PDF probe.
#[derive(Debug, Serialize, specta::Type)]
pub struct PaperListRow {
    #[serde(flatten)]
    pub paper: PaperRecord,
    /// List projection only: whether `papers/<id>/` currently holds a PDF.
    pub has_pdf: bool,
}

/// Local library view. Clients needing every path without local filesystem
/// probes (including remote mirrors) use [`papers::list_all`].
pub fn list_library(vault: &Path, cache: &CapsCache) -> Result<Vec<PaperListRow>, AppError> {
    let rows = papers::list_all_unique_by_id(vault)?;
    let vault = crate::fs::canonicalize_best_effort(vault);
    Ok(rows
        .into_iter()
        .map(|paper| {
            let has_pdf = !paper.path.is_empty()
                && cache
                    .caps_for_canonical_vault(&vault, &paper.path)
                    .has_pdf();
            PaperListRow { paper, has_pdf }
        })
        .collect())
}
