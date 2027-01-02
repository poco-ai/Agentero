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

#[derive(Debug, Serialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PaperTranslation {
    Missing,
    Partial,
    Ready,
    Available,
}

#[derive(Debug, Serialize, specta::Type)]
pub struct PaperResources {
    pub path: String,
    pub notes: bool,
    pub translation: PaperTranslation,
    pub layout: crate::features::pdf::layout_region::PaperLayoutStatus,
}

fn translation_status(dir: &Path) -> PaperTranslation {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cache {
        schema_version: u32,
        source: Source,
        items: Vec<Item>,
    }
    #[derive(serde::Deserialize)]
    struct Source {
        partial: Option<bool>,
    }
    #[derive(serde::Deserialize)]
    struct Item {
        translated: String,
    }
    let cache = std::fs::read(dir.join("source/layout-translate.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Cache>(&raw).ok());
    match cache {
        Some(cache)
            if matches!(cache.schema_version, 1 | 2)
                && cache
                    .items
                    .iter()
                    .any(|item| !item.translated.trim().is_empty()) =>
        {
            match cache.source.partial {
                Some(true) => PaperTranslation::Partial,
                Some(false) => PaperTranslation::Ready,
                // Older caches store completed blocks only, without the document total.
                None => PaperTranslation::Available,
            }
        }
        _ => PaperTranslation::Missing,
    }
}

fn has_notes(vault: &Path, dir: &Path, path: &str, template: Option<&str>) -> bool {
    use crate::features::markdown::frontmatter::split_off_frontmatter;
    let Ok(notes) = std::fs::read_to_string(dir.join("NOTES.md")) else {
        return false;
    };
    let (_, body) = split_off_frontmatter(&notes);
    if crate::features::paper::zotero::codec::strip_shell(&body)
        .trim()
        .is_empty()
    {
        return false;
    }
    if let Some(template) = template {
        if let Ok(Some(paper)) = papers::get_by_path(vault, path) {
            let rendered = crate::features::paper::import::render_note_template(template, &paper);
            return body.trim() != split_off_frontmatter(&rendered).1.trim();
        }
    }
    true
}

/// Read only the requested batch off the UI thread. Catalog listing stays independent
/// of PDF size, and changes to a single paper need no full-library refresh.
pub fn paper_resources(vault: &Path, paths: &[String]) -> Vec<PaperResources> {
    let template = std::fs::read_to_string(vault.join(".agentero/templates/NOTES.md")).ok();
    paths
        .iter()
        .filter_map(|path| {
            let (dir, path) = crate::fs::resolve_paper_dir(vault, path).ok()?;
            Some(PaperResources {
                notes: has_notes(vault, &dir, &path, template.as_deref()),
                translation: translation_status(&dir),
                layout: crate::features::pdf::layout_region::inspect_layout_status(vault, &path),
                path,
            })
        })
        .collect()
}
