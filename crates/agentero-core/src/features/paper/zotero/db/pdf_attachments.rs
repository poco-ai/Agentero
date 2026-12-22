//! Preserve physical files when Zotero's preferred attachment changes. A source
//! key stays bound to the same paper-relative file, including its annotations.
use super::{
    paper_pdf_file, persist_zotero_highlights, resolve_attachment, sanitize_segment, ZoteroPdfMark,
};
use crate::error::AppError;
use crate::features::paper::catalog::papers::{PaperRecord, PaperTag};
use crate::features::paper::import::paper_import::unique_attachment_path;
use rusqlite::Connection;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

const BINDING: &str = "@zotero:pdf:";
const PREFERRED: &str = "@zotero:preferred-pdf:";
const MAIN: &str = "main";

pub(crate) fn is_pdf_tag(name: &str) -> bool {
    name.starts_with(BINDING) || name.starts_with(PREFERRED)
}

#[derive(Debug)]
pub(crate) struct PdfAttachment {
    id: i64,
    key: String,
    title: Option<String>,
    pub(super) source: Option<PathBuf>,
}

/// Mirror Zotero.Item.getBestAttachments for PDFs, including SQLite's NULL
/// ordering for missing URLs. itemID only breaks otherwise exact ties.
pub(super) fn read_pdf_attachments(
    conn: &Connection,
    zotero_dir: &Path,
    parent: i64,
    url: &str,
) -> Result<Vec<PdfAttachment>, AppError> {
    let mut stmt = conn.prepare_cached(
        "SELECT ia.itemID, ai.key, ia.linkMode, ia.path, title.value
         FROM itemAttachments ia
         JOIN items ai ON ai.itemID = ia.itemID
         LEFT JOIN itemData u ON u.itemID = ia.itemID
           AND u.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'url')
         LEFT JOIN itemDataValues v ON v.valueID = u.valueID
         LEFT JOIN itemData t ON t.itemID = ia.itemID
           AND t.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'title')
         LEFT JOIN itemDataValues title ON title.valueID = t.valueID
         WHERE ia.parentItemID = ?1 AND ia.contentType = 'application/pdf'
           AND ia.linkMode <> 3 AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY v.value = ?2 DESC, ai.dateAdded ASC, ia.itemID ASC",
    )?;
    let rows = stmt.query_map(rusqlite::params![parent, url], |r| {
        let key = r.get::<_, String>(1)?;
        let mode = r.get(2)?;
        let path: Option<String> = r.get(3)?;
        Ok(PdfAttachment {
            id: r.get(0)?,
            source: path.and_then(|p| resolve_attachment(zotero_dir, &key, mode, &p)),
            key,
            title: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn attachment_path(dir: &Path, slot: &str) -> Option<PathBuf> {
    let name = slot.strip_prefix("attachments/")?;
    if name.contains(['/', '\\', ':']) || !name.to_ascii_lowercase().ends_with(".pdf") {
        return None;
    }
    let path = dir.join(slot);
    (!path.is_symlink() && path.is_file()).then_some(path)
}

fn copy_new(src: &Path, dst: &Path) -> Result<(), AppError> {
    let mut staged = tempfile::NamedTempFile::new_in(dst.parent().expect("paper folder"))?;
    std::io::copy(&mut File::open(src)?, &mut staged)?;
    staged.persist_noclobber(dst).map_err(|e| e.error)?;
    Ok(())
}

// A pre-binding migration may already have copied a different PDF into the
// canonical slot. Only adopt an unambiguous byte-for-byte match.
fn same_file(a: &Path, b: &Path) -> std::io::Result<bool> {
    if fs::metadata(a)?.len() != fs::metadata(b)?.len() {
        return Ok(false);
    }
    use std::io::Read;
    let (mut a, mut b) = (File::open(a)?, File::open(b)?);
    let (mut left, mut right) = ([0u8; 16384], [0u8; 16384]);
    loop {
        let n = a.read(&mut left)?;
        if n == 0 {
            return Ok(b.read(&mut right)? == 0);
        }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct PdfOptions {
    pub copy: bool,
    pub preference: bool,
    pub annotations: bool,
}

#[derive(Default)]
pub(crate) struct PdfResult {
    pub copied: usize,
    pub annotations: usize,
    pub preference_changed: bool,
    pub bindings_changed: bool,
}

/// Shared by migration and pull. Pull only selects among files already in the
/// vault. Never move the body, replace a local edit, or copy on a metadata pull.
pub(crate) fn apply_pdfs(
    dir: &Path,
    record: &mut PaperRecord,
    pdfs: &[PdfAttachment],
    marks: &[ZoteroPdfMark],
    opts: PdfOptions,
) -> Result<PdfResult, AppError> {
    let mut result = PdfResult::default();
    if pdfs.is_empty() || !(opts.copy || opts.preference || (opts.annotations && !marks.is_empty()))
    {
        return Ok(result);
    }
    let bucket = dir.join("attachments");
    if dir.is_symlink() || bucket.is_symlink() || dir.join("marks").is_symlink() {
        return Err(AppError::message("unsafe Zotero PDF destination"));
    }
    let mut main = paper_pdf_file(dir);
    if main.as_ref().is_some_and(|p| p.is_symlink()) {
        return Err(AppError::message("symlinked paper PDF"));
    }
    let mut slots: std::collections::HashMap<String, String> = record
        .tags
        .iter()
        .filter_map(|tag| tag.name.strip_prefix(BINDING)?.split_once(':'))
        .map(|(key, slot)| (key.to_owned(), slot.to_owned()))
        .collect();
    if slots.is_empty() {
        if let Some(path) = &main {
            if pdfs.len() == 1 && !opts.copy {
                // Keep legacy single-PDF pulls cheap and usable offline.
                slots.insert(pdfs[0].key.clone(), MAIN.into());
            } else {
                let mut matches = Vec::new();
                for pdf in pdfs {
                    if let Some(src) = &pdf.source {
                        if same_file(src, path)? {
                            matches.push(&pdf.key);
                        }
                    }
                }
                if matches.len() == 1 {
                    slots.insert(matches[0].clone(), MAIN.into());
                }
            }
        }
    }
    let mut preferred = None;
    for pdf in pdfs {
        let mut slot = slots.get(&pdf.key).cloned();
        let mut local = match slot.as_deref() {
            Some(MAIN) => main.clone(),
            Some(s) => attachment_path(dir, s),
            None => None,
        };
        if local.is_none() && opts.copy {
            if let Some(src) = &pdf.source {
                let use_main = main.is_none()
                    && (slot.as_deref() == Some(MAIN)
                        || (slot.is_none() && !slots.values().any(|s| s == MAIN)));
                let dst = if use_main {
                    dir.join(super::pdf_dest_name(&record.id))
                } else {
                    fs::create_dir_all(&bucket)?;
                    let name = pdf
                        .title
                        .as_deref()
                        .and_then(sanitize_segment)
                        .or_else(|| sanitize_segment(src.file_stem()?.to_str()?))
                        .unwrap_or_else(|| "attachment".into());
                    let stem = if name.to_ascii_lowercase().ends_with(".pdf") {
                        &name[..name.len() - 4]
                    } else {
                        &name
                    };
                    let name = format!("{}.pdf", stem.chars().take(100).collect::<String>());
                    unique_attachment_path(&bucket, Path::new(&name))
                };
                copy_new(src, &dst)?;
                result.copied += 1;
                if use_main {
                    main = Some(dst.clone());
                    slot = Some(MAIN.into());
                } else {
                    slot = Some(format!(
                        "attachments/{}",
                        dst.file_name().unwrap().to_string_lossy()
                    ));
                }
                local = Some(dst);
            } else {
                log::warn!("Zotero PDF {} unavailable locally, skipping", pdf.id);
            }
        }
        let (slot, path) = match (slot, local) {
            (Some(slot), Some(path)) => {
                if opts.copy || (opts.preference && pdfs.len() > 1) {
                    let prefix = format!("{BINDING}{}:", pdf.key);
                    let name = format!("{prefix}{slot}");
                    if !record.tags.iter().any(|t| t.name == name) {
                        record.tags.retain(|t| !t.name.starts_with(&prefix));
                        record.tags.push(PaperTag::new(name));
                        result.bindings_changed = true;
                    }
                }
                preferred.get_or_insert_with(|| slot.clone());
                (slot, path)
            }
            // Preserve annotation-only imports without combining multiple PDFs.
            _ if main.is_none() && pdfs.len() == 1 && pdf.source.is_some() => {
                (MAIN.into(), pdf.source.clone().unwrap())
            }
            _ => continue,
        };
        if opts.annotations {
            let items: Vec<_> = marks
                .iter()
                .filter(|m| m.attachment_id == pdf.id)
                .cloned()
                .collect();
            result.annotations += persist_zotero_highlights(dir, &path, &items, &slot);
        }
    }
    if opts.preference && preferred.is_some() {
        let old = record
            .tags
            .iter()
            .find_map(|t| t.name.strip_prefix(PREFERRED));
        let next = preferred.as_deref().filter(|s| *s != MAIN);
        if old != next {
            record.tags.retain(|t| !t.name.starts_with(PREFERRED));
            if let Some(slot) = next {
                record
                    .tags
                    .push(PaperTag::new(format!("{PREFERRED}{slot}")));
            }
            result.preference_changed = true;
        }
    }
    Ok(result)
}
