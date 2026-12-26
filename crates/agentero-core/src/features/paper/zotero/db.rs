//! Read a local Zotero library (`zotero.sqlite` + `storage/`) and migrate it
//! into the Motif catalog.
//!
//! Strategy: reconstruct each regular item as a **Zotero API JSON item** and
//! reuse the existing `map_zotero_item_to_record` + paper-shell/catalog pipeline, so the
//! id/citekey and field mapping match the magic-wand / file import exactly.
//! Everything is local: no Translator is contacted.

pub(crate) mod pdf_attachments;
use super::ZOTERO_INTERNAL_TAG_PREFIX;
use crate::error::AppError;
use crate::features::paper::catalog::papers;
use crate::features::paper::import::{
    create_paper_folder, map_zotero_item_to_record, normalize_parent_dir, write_paper_shell,
    NoteShellMode,
};
use pdf_attachments::{apply_pdfs, read_pdf_attachments, PdfAttachment, PdfOptions};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroScanArgs {
    /// Absolute path to the Zotero data directory (contains zotero.sqlite + storage/).
    pub zotero_dir: String,
}

/// A Zotero collection surfaced in the scan preview (for the folder picker).
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroCollectionInfo {
    /// Zotero collectionID, or 0 for the pseudo "unfiled" bucket.
    pub id: i64,
    /// Full folder path label (empty for unfiled).
    pub path: String,
    pub item_count: usize,
}

/// One migratable item surfaced in the scan (for the per-paper picker).
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItemInfo {
    /// Zotero itemID (stable within a library); used by `include_items`.
    pub id: i64,
    pub title: String,
    /// Zotero item type (journalArticle, webpage, …) for the picker badge.
    pub item_type: String,
    pub year: Option<i64>,
    pub has_pdf: bool,
    pub notes: usize,
    /// collectionIDs this item belongs to (for client-side collection filtering).
    pub collections: Vec<i64>,
}

#[derive(Debug, Default, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroScan {
    pub valid: bool,
    pub item_count: usize,
    pub with_pdf_count: usize,
    pub note_count: usize,
    pub collections: Vec<ZoteroCollectionInfo>,
    pub items: Vec<ZoteroItemInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// Progress event streamed to the UI while a migration runs.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MigrateProgress {
    pub current: usize,
    pub total: usize,
    pub phase: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroMigrateArgs {
    pub vault_path: String,
    pub zotero_dir: String,
    /// Vault-relative parent, e.g. `papers` (default) or `papers/zotero`.
    #[serde(default)]
    pub parent_dir: Option<String>,
    /// Copy each item's local PDF into the paper folder.
    #[serde(default)]
    pub copy_pdfs: bool,
    /// Recreate Zotero collections as nested subfolders under `parent_dir`.
    #[serde(default)]
    pub preserve_collections: bool,
    /// If set, only import items in these collection IDs (0 = unfiled). None = all.
    #[serde(default)]
    pub include_collections: Option<Vec<i64>>,
    /// If set, only import these Zotero itemIDs (per-paper selection). None = all.
    #[serde(default)]
    pub include_items: Option<Vec<i64>>,
    /// When set (a Zotero collectionID), placement prefers the item's own
    /// collection inside this collection's subtree over a deeper path in
    /// another branch — so importing a selected folder puts its papers where
    /// the user expects even when they also live in other collections.
    #[serde(default)]
    pub prefer_collection: Option<i64>,
    /// Migrate Zotero notes: child notes into each paper's NOTES.md, and
    /// standalone notes (no parent item) into `notes/` as Markdown files.
    #[serde(default)]
    pub migrate_notes: bool,
    /// Migrate each item's PDF highlights and underlines into `marks/annotations.json`.
    /// Comments stay on the highlight. Child notes still go to NOTES.md.
    #[serde(default)]
    pub migrate_annotations: bool,
}

/// One item the migration could not import, with enough context to find it in
/// Zotero again and to explain the failure.
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroMigrateFailure {
    /// Zotero itemID (the item's own id, or the note's itemID for standalone notes).
    pub item_id: i64,
    pub title: String,
    /// DOI as stored in Zotero (`DOI` field), when the item has one.
    pub doi: Option<String>,
    pub message: String,
}

#[derive(Debug, Default, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroMigrateResult {
    pub imported: usize,
    pub skipped: usize,
    pub unprocessed: usize,
    /// Zotero item types intentionally outside Agentero's paper model (currently
    /// `computerProgram`). Kept separate from duplicate skips for an auditable
    /// source-item total.
    pub ignored_unsupported: usize,
    pub copied_pdfs: usize,
    /// Zotero notes backfilled into existing papers' NOTES.md (already-present papers).
    pub notes_added: usize,
    /// Standalone Zotero notes (no parent item) written as Markdown files under `notes/`.
    pub standalone_notes: usize,
    /// Already-imported papers moved into their collection folder on re-migration.
    pub relocated: usize,
    /// Duplicate Zotero items merged into an already-imported paper (one
    /// vault copy per real paper; notes/annotations backfilled into it).
    pub merged_duplicates: usize,
    /// Orphan catalog rows removed before import (paper folder gone from disk).
    pub pruned: usize,
    pub paths: Vec<String>,
    /// Per-item failures. `message` is the Host error text; `title` / `doi` let
    /// the UI (and the log) point at the exact Zotero entry instead of a bare
    /// count.
    pub failures: Vec<ZoteroMigrateFailure>,
}

/// One regular Zotero item, reconstructed as a Zotero API JSON object plus the
/// ranked PDF attachments, with local paths when available.
struct ReadItem {
    /// Zotero itemID (per-paper include filter + scan preview).
    item_id: i64,
    json: Value,
    pdfs: Vec<PdfAttachment>,
    /// Sanitized folder segments of the item's chosen Zotero collection (empty = unfiled).
    collection_path: Vec<String>,
    /// Raw Zotero collectionIDs this item belongs to (for the include filter).
    collection_ids: Vec<i64>,
    /// Raw HTML of the item's child notes (converted to Markdown at import time).
    note_html: Vec<String>,
    /// PDF highlights / underlines / area notes, not child notes.
    annotations: Vec<ZoteroPdfMark>,
}

/// Read-only preview: how many regular items, and how many have a local PDF.
pub fn scan_zotero(args: ZoteroScanArgs) -> Result<ZoteroScan, AppError> {
    let dir = PathBuf::from(args.zotero_dir.trim());
    if !dir.is_dir() {
        return Err(AppError::message("selected path is not a folder"));
    }
    let ZoteroRead {
        items: read_items,
        standalone_notes,
        collections,
    } = read_all_items(&dir)?;
    let with_pdf = read_items
        .iter()
        .filter(|i| i.pdfs.iter().any(|p| p.source.is_some()))
        .count();
    let child_notes: usize = read_items.iter().map(|i| i.note_html.len()).sum();
    let mut items: Vec<ZoteroItemInfo> = read_items.iter().map(item_info).collect();
    for note in &standalone_notes {
        items.push(standalone_item_info(note));
    }
    Ok(ZoteroScan {
        valid: true,
        item_count: items.len(),
        with_pdf_count: with_pdf,
        note_count: child_notes + standalone_notes.len(),
        collections,
        items,
        warning: None,
    })
}

fn item_info(it: &ReadItem) -> ZoteroItemInfo {
    ZoteroItemInfo {
        id: it.item_id,
        title: it.json["title"].as_str().unwrap_or_default().to_string(),
        item_type: it.json["itemType"].as_str().unwrap_or_default().to_string(),
        year: parse_year(it.json.get("date").and_then(|v| v.as_str())),
        has_pdf: it.pdfs.iter().any(|p| p.source.is_some()),
        notes: it.note_html.len(),
        collections: it.collection_ids.clone(),
    }
}

/// First 4-digit run in a Zotero date string (e.g. "2017-06-12" → 2017).
fn parse_year(date: Option<&str>) -> Option<i64> {
    let d = date?;
    for w in d.as_bytes().windows(4) {
        if w.iter().all(u8::is_ascii_digit) {
            if let Ok(y) = std::str::from_utf8(w).unwrap_or_default().parse::<i64>() {
                if (1000..=9999).contains(&y) {
                    return Some(y);
                }
            }
        }
    }
    None
}

/// Optional post-import callback invoked for each migrated paper `(vault_root, rel_path)`.
pub type OnImportedHook<'a> = &'a (dyn Fn(&Path, &str) + Sync);

/// Migrate every regular item into `papers/…` + catalog. Optionally copy PDFs.
pub async fn migrate_zotero(
    args: ZoteroMigrateArgs,
    progress: impl Fn(usize, usize, &str),
    on_imported: Option<OnImportedHook<'_>>,
    note_mode: NoteShellMode,
) -> Result<ZoteroMigrateResult, AppError> {
    migrate_zotero_cancellable(args, progress, on_imported, note_mode, || false).await
}

pub async fn migrate_zotero_cancellable(
    args: ZoteroMigrateArgs,
    progress: impl Fn(usize, usize, &str),
    on_imported: Option<OnImportedHook<'_>>,
    note_mode: NoteShellMode,
    cancelled: impl Fn() -> bool,
) -> Result<ZoteroMigrateResult, AppError> {
    let vault = crate::fs::resolve_vault(&args.vault_path)?;
    let zotero_dir = PathBuf::from(args.zotero_dir.trim());
    if !zotero_dir.is_dir() {
        return Err(AppError::message(
            "selected Zotero folder is not a directory",
        ));
    }
    let parent_rel = normalize_parent_dir(args.parent_dir.as_deref().unwrap_or("papers"))?;

    let ZoteroRead {
        items,
        standalone_notes,
        collections,
    } = read_all_items(&zotero_dir)?;

    // Deleting paper folders outside the app leaves orphan catalog rows; drop them
    // first so dedup does not block re-import and the Library shows no ghosts.
    let pruned = papers::prune_missing(&vault).unwrap_or(0);

    // Dedup against the existing catalog (and within this run) by strong ids +
    // normalized title, so re-runs and pre-existing papers are skipped without
    // losing distinct papers that happen to share a citekey.
    let mut dedup = Dedup::from_catalog(&vault);

    let mut out = ZoteroMigrateResult {
        pruned,
        ignored_unsupported: count_ignored_unsupported_items(&zotero_dir).unwrap_or(0),
        ..Default::default()
    };

    // Per-paper selection takes precedence; otherwise an optional collection
    // filter (0 = unfiled). Neither set → import everything.
    let include_items: Option<HashSet<i64>> = args
        .include_items
        .as_ref()
        .map(|v| v.iter().copied().collect());
    let include_colls: Option<HashSet<i64>> = args
        .include_collections
        .as_ref()
        .map(|v| v.iter().copied().collect());

    let flags = MigrateFlags {
        copy_pdfs: args.copy_pdfs,
        preserve_collections: args.preserve_collections,
        migrate_notes: args.migrate_notes,
        migrate_annotations: args.migrate_annotations,
        prefer_collection: args.prefer_collection,
    };

    // Materialize the collection tree up front so the vault structure matches
    // the library even when no paper lands in some folders (previously folders
    // only existed as a side effect of placement, which made sub-collections
    // "disappear"). Scoped to the selection: importing one Zotero folder must
    // not materialize the rest of the library's tree as empty folders.
    if flags.preserve_collections {
        let prefer_path = flags.prefer_collection.and_then(|pid| {
            collections
                .iter()
                .find(|c| c.id == pid)
                .map(|c| c.path.clone())
                .filter(|p| !p.is_empty())
        });
        if let Some(pref) = &prefer_path {
            // A folder was selected: keep only that folder and its descendants,
            // including empty ones, so the imported subtree is complete.
            let prefix = format!("{pref}/");
            for c in &collections {
                if c.path == *pref || c.path.starts_with(&prefix) {
                    let _ = fs::create_dir_all(vault.join(&parent_rel).join(&c.path));
                }
            }
        } else if include_items.is_none() {
            // Whole-library import: the full tree, including empty collections
            // and ones whose items were deduped against the catalog.
            for c in &collections {
                if c.path.is_empty() {
                    continue; // pseudo "unfiled" bucket
                }
                let _ = fs::create_dir_all(vault.join(&parent_rel).join(&c.path));
            }
        }
        // Item-scoped import without a folder selection: no up-front tree;
        // folders appear where papers actually land.
    }

    // Apply per-paper / collection selection up front so the progress total
    // reflects only the items that will actually be processed (previously the
    // bar counted the whole library even when only a subset was selected).
    let selected_items: Vec<ReadItem> = items
        .into_iter()
        .filter(|item| {
            item_included(
                item.item_id,
                &item.collection_ids,
                &include_items,
                &include_colls,
            )
        })
        .collect();
    let selected_notes: Vec<StandaloneNote> = if flags.migrate_notes {
        standalone_notes
            .into_iter()
            .filter(|note| {
                item_included(
                    note.item_id,
                    &note.collection_ids,
                    &include_items,
                    &include_colls,
                )
            })
            .collect()
    } else {
        Vec::new()
    };

    // Placement lookup: collectionID -> sanitized path segments. Used to
    // honor the selected-collection preference for multi-folder items.
    let id_to_path: HashMap<i64, Vec<String>> = collections
        .iter()
        .map(|c| {
            (
                c.id,
                c.path
                    .split('/')
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect(),
            )
        })
        .collect();

    let paper_total = selected_items.len();
    let total = paper_total + selected_notes.len();
    for (idx, item) in selected_items.into_iter().enumerate() {
        if cancelled() {
            out.unprocessed = total - idx;
            return Ok(out);
        }
        progress(idx, total, "migrate");
        // Placement path honors the selected-collection preference.
        let coll_path = if flags.prefer_collection.is_some() {
            collection_path_prefer(&id_to_path, &item.collection_ids, flags.prefer_collection)
        } else {
            item.collection_path.clone()
        };
        let (outcome, duplicate, copied) = match migrate_one(
            &vault,
            &parent_rel,
            &item,
            &coll_path,
            flags,
            &mut dedup,
            note_mode,
        )
        .await
        {
            Ok(result) => result,
            Err(e) => {
                out.failures.push(failure_for_item(&item, e.to_string()));
                continue;
            }
        };
        out.merged_duplicates += usize::from(duplicate);
        out.copied_pdfs += copied;
        match outcome {
            MigrateOutcome::Imported { path } => {
                out.imported += 1;
                out.paths.push(path);
            }
            MigrateOutcome::NotesBackfilled { path } => {
                out.notes_added += 1;
                out.paths.push(path);
            }
            MigrateOutcome::Relocated { path, backfilled } => {
                out.relocated += 1;
                out.notes_added += usize::from(backfilled);
                out.paths.push(path);
            }
            MigrateOutcome::Skipped => out.skipped += 1,
        }
    }

    if !selected_notes.is_empty() {
        let mut known = index_zotero_notes(&vault.join("notes"));
        for (idx, note) in selected_notes.into_iter().enumerate() {
            if cancelled() {
                out.unprocessed = total - (paper_total + idx);
                return Ok(out);
            }
            progress(paper_total + idx, total, "migrate");
            let coll_path = if flags.prefer_collection.is_some() {
                collection_path_prefer(&id_to_path, &note.collection_ids, flags.prefer_collection)
            } else {
                note.collection_path.clone()
            };
            match import_standalone_note(
                &vault,
                &note,
                &coll_path,
                flags.preserve_collections,
                &known,
            ) {
                Ok(StandaloneNoteWrite::Created(path)) => {
                    known.insert(note_identity(&note.key, note.item_id), path);
                    out.standalone_notes += 1;
                }
                Ok(StandaloneNoteWrite::Skipped) => {}
                Err(e) => {
                    let title = note.title.clone().unwrap_or_else(|| "Untitled note".into());
                    log::warn!(
                        target: "agentero::op",
                        "zotero migrate note failed item_id={} title={title:?} error={e}",
                        note.item_id
                    );
                    out.failures.push(ZoteroMigrateFailure {
                        item_id: note.item_id,
                        title,
                        doi: None,
                        message: e.to_string(),
                    });
                }
            }
        }
    }

    progress(total, total, "migrate");
    for path in &out.paths {
        if cancelled() {
            break;
        }
        if let Some(cb) = on_imported {
            cb(&vault, path);
        }
    }
    Ok(out)
}

enum MigrateOutcome {
    Imported { path: String },
    NotesBackfilled { path: String },
    Relocated { path: String, backfilled: bool },
    Skipped,
}

#[derive(Clone, Copy)]
struct MigrateFlags {
    copy_pdfs: bool,
    preserve_collections: bool,
    migrate_notes: bool,
    migrate_annotations: bool,
    /// Placement preference: keep papers inside the selected collection's
    /// subtree when possible (see `chosen_collection_path_prefer`).
    prefer_collection: Option<i64>,
}

async fn migrate_one(
    vault: &Path,
    parent_rel: &str,
    item: &ReadItem,
    coll_path: &[String],
    flags: MigrateFlags,
    dedup: &mut Dedup,
    note_mode: NoteShellMode,
) -> Result<(MigrateOutcome, bool, usize), AppError> {
    let mut meta = map_zotero_item_to_record(&item.json)?; // errors when the item has no title
    if meta.id.is_empty() {
        return Err(AppError::message("mapped item has empty id"));
    }

    let blocks = note_blocks(item, flags.migrate_notes);

    // Recreate the Zotero collection folder under the base parent when requested.
    let base_parent = if flags.preserve_collections && !coll_path.is_empty() {
        format!("{parent_rel}/{}", coll_path.join("/"))
    } else {
        parent_rel.to_string()
    };
    // Let the sidebar locate the physical collection tree even when the user
    // chose a non-default parent directory. Combined with every full
    // `@zotero:collection:` membership, this makes a virtual reference appear
    // inside each *other* real collection folder without copying the paper.
    if flags.preserve_collections && !item.collection_ids.is_empty() {
        let root = parent_rel.trim_matches('/');
        let tag = format!("@zotero:collection-root:{root}");
        if !meta
            .tags
            .iter()
            .any(|existing| existing.name.eq_ignore_ascii_case(&tag))
        {
            meta.tags.push(papers::PaperTag::new(tag));
        }
    }

    let pdf_options = PdfOptions {
        copy: flags.copy_pdfs,
        preference: flags.copy_pdfs,
        annotations: flags.migrate_annotations,
    };
    if let Some(old_path) = dedup.existing_path(&meta) {
        // Paper already in the vault. When it sits outside its collection
        // folder (e.g. a legacy flat import), move it into place so a
        // re-migration converges onto the Zotero tree; then backfill missing
        // notes/annotations into NOTES.md (idempotent by content). Never
        // replace existing files. Only a known source can backfill PDFs.
        let mut path = old_path;
        let mut relocated = false;
        if flags.preserve_collections && !coll_path.is_empty() {
            if let Some(new_rel) = plan_relocation(&path, &base_parent) {
                relocate_paper(vault, &path, &new_rel)?;
                dedup.insert(&meta, &new_rel);
                path = new_rel;
                relocated = true;
            }
        }
        let (dir, _) = crate::fs::resolve_paper_dir(vault, &path)?;
        let notes_md = dir.join("NOTES.md");
        let backfilled =
            !blocks.is_empty() && notes_md.is_file() && append_markdown_blocks(&notes_md, &blocks);
        let mut copied = 0;
        // Backfill the Zotero linkage on legacy rows (imported before the
        // sync columns existed) so later syncs match exactly. A row already
        // linked to a DIFFERENT Zotero item means this item is a duplicate
        // that got merged into the existing paper.
        let mut duplicate = false;
        if let Some(mut rec) = papers::get_by_path(vault, &path)? {
            let mut changed = false;
            // Existing papers may have been imported before full Zotero
            // collection metadata existed. Merge this item's tags instead
            // of replacing user-created tags, so a re-migration rebuilds
            // the in-place virtual collection references.
            for tag in &meta.tags {
                if !rec
                    .tags
                    .iter()
                    .any(|existing| existing.name.eq_ignore_ascii_case(&tag.name))
                {
                    rec.tags.push(tag.clone());
                    changed = true;
                }
            }
            match rec.zotero_item_id {
                None => {
                    rec.zotero_item_id = Some(item.item_id);
                    changed = true;
                }
                Some(zid) if zid != item.item_id => duplicate = true,
                _ => {}
            }
            if !duplicate {
                let pdfs = apply_pdfs(&dir, &mut rec, &item.pdfs, &item.annotations, pdf_options)?;
                copied = pdfs.copied;
                changed |= pdfs.bindings_changed || pdfs.preference_changed;
            }
            if changed {
                save_existing(vault, rec)?;
            }
        }
        if relocated {
            return Ok((
                MigrateOutcome::Relocated { path, backfilled },
                duplicate,
                copied,
            ));
        }
        if backfilled {
            return Ok((MigrateOutcome::NotesBackfilled { path }, duplicate, copied));
        }
        return Ok((MigrateOutcome::Skipped, duplicate, copied));
    }

    let (path_rel, paper_dir) = create_paper_folder(vault, &base_parent, &mut meta)?;
    write_paper_shell(&paper_dir, vault, &meta, note_mode).await?;
    if !blocks.is_empty() {
        append_markdown_blocks(&paper_dir.join("NOTES.md"), &blocks);
    }
    let mut record = meta.clone().at_path(&path_rel);
    // Zotero sync linkage: fresh imports carry their source itemID so later
    // bidirectional syncs match exactly (fallback stays DOI/arXiv/title).
    record.zotero_item_id = Some(item.item_id);
    record.zotero_last_synced = Some(crate::time::now_rfc3339_millis());
    let pdfs = apply_pdfs(
        &paper_dir,
        &mut record,
        &item.pdfs,
        &item.annotations,
        pdf_options,
    )?;
    papers::upsert_paper(vault, &record)?;
    dedup.insert(&meta, &path_rel);
    if pdfs.copied > 0 {
        crate::features::paper::import::code_repo::fill_code_repo_from_pdf(vault, &path_rel).await;
    }
    Ok((
        MigrateOutcome::Imported { path: path_rel },
        false,
        pdfs.copied,
    ))
}

/// Build a per-item failure record and write it to the Host log, so a failed
/// migration can be diagnosed from `agentero.log` instead of a bare count.
fn failure_for_item(item: &ReadItem, message: String) -> ZoteroMigrateFailure {
    let title = item
        .json
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let doi = item
        .json
        .get("DOI")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|doi| !doi.is_empty())
        .map(str::to_string);
    log::warn!(
        target: "agentero::op",
        "zotero migrate item failed item_id={} doi={} title={:?} error={message}",
        item.item_id,
        doi.as_deref().unwrap_or("-"),
        title
    );
    ZoteroMigrateFailure {
        item_id: item.item_id,
        title,
        doi,
        message,
    }
}

/// New vault-relative path when an existing paper sits outside its collection
/// folder; `None` when it already lives where the collection tree would put it.
fn plan_relocation(existing: &str, base_parent: &str) -> Option<String> {
    let existing = existing.trim_matches('/');
    let folder_id = existing.rsplit('/').next()?.trim();
    if folder_id.is_empty() {
        return None;
    }
    let existing_parent = existing.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    if existing_parent == base_parent.trim_matches('/') {
        return None;
    }
    Some(format!("{base_parent}/{folder_id}"))
}

// Zotero snapshots predate the write lock. Keep local custom properties, including clears.
pub(super) fn save_existing(vault: &Path, mut record: papers::PaperRecord) -> Result<(), AppError> {
    let path = record.path.clone();
    papers::mutate_paper(vault, &path, |row| {
        record.custom_props = std::mem::take(&mut row.custom_props);
        *row = record;
        Ok(())
    })?;
    Ok(())
}

/// Move a paper folder to a new vault-relative path and rewrite its catalog
/// row (keyed by path). Refuses to overwrite anything on disk or in the
/// catalog; rolls the folder back when the catalog rewrite fails.
fn relocate_paper(vault: &Path, existing: &str, new_rel: &str) -> Result<(), AppError> {
    if papers::get_by_path(vault, existing)?.is_none() {
        return Err(AppError::message(format!(
            "catalog row missing for {existing}"
        )));
    }
    if papers::get_by_path(vault, new_rel)?.is_some() {
        return Err(AppError::message(format!(
            "target already cataloged: {new_rel}"
        )));
    }
    let src = vault.join(existing);
    let dst = vault.join(new_rel);
    if !src.is_dir() {
        return Err(AppError::message(format!(
            "paper folder missing: {existing}"
        )));
    }
    if dst.exists() {
        return Err(AppError::message(format!(
            "target already exists: {new_rel}"
        )));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&src, &dst)?;
    if let Err(error) = papers::move_under_path(vault, existing, new_rel) {
        // Best-effort rollback so disk and catalog agree again.
        let _ = fs::rename(&dst, &src);
        return Err(error);
    }
    let _ = crate::features::paper::catalog::sidecar::flush_pending(vault);
    Ok(())
}

pub(crate) use crate::features::markdown::append::append_markdown_blocks;

/// Child notes for NOTES.md. PDF highlights stay out of this file.
fn note_blocks(item: &ReadItem, migrate_notes: bool) -> Vec<String> {
    let mut blocks = Vec::new();
    if migrate_notes {
        for html in &item.note_html {
            // Never import Agentero's own sync notes back into the vault
            // (intact, escaped or otherwise damaged marker forms alike).
            if super::codec::looks_like_sync_note(html) {
                continue;
            }
            let md = htmd::convert(html).unwrap_or_else(|_| html.clone());
            let md = md.trim().to_string();
            if !md.is_empty() {
                blocks.push(md);
            }
        }
    }
    blocks
}

/// Skip real duplicates / re-runs by arXiv id, DOI, or normalized title.
struct TitleDedupEntry {
    path: String,
    doi: Option<String>,
    arxiv_id: Option<String>,
    pmid: Option<String>,
}

/// Maps each key to the existing paper's vault-relative path (for note backfill).
#[derive(Default)]
struct Dedup {
    arxiv: HashMap<String, String>,
    doi: HashMap<String, String>,
    title: HashMap<String, Vec<TitleDedupEntry>>,
}

impl Dedup {
    fn from_catalog(vault: &Path) -> Self {
        let mut d = Dedup::default();
        for r in papers::list_all(vault).unwrap_or_default() {
            d.insert(&r, &r.path);
        }
        d
    }

    /// Vault-relative path of the already-present paper matching `meta`, if any.
    fn existing_path(&self, meta: &papers::PaperRecord) -> Option<String> {
        use crate::features::paper::identity::{
            normalized_arxiv_id, normalized_doi, strong_identifiers_agree,
        };

        if let Some(a) = meta.arxiv_id.as_deref().and_then(normalized_arxiv_id) {
            if let Some(p) = self.arxiv.get(&a) {
                return Some(p.clone());
            }
        }
        if let Some(x) = meta.doi.as_deref().and_then(normalized_doi) {
            if let Some(p) = self.doi.get(&x) {
                return Some(p.clone());
            }
        }
        let t = title_match_key(&meta.title);
        if !t.is_empty() {
            if let Some(entries) = self.title.get(&t) {
                if let Some(entry) = entries.iter().find(|e| {
                    strong_identifiers_agree(
                        e.doi.as_deref(),
                        e.arxiv_id.as_deref(),
                        e.pmid.as_deref(),
                        meta.doi.as_deref(),
                        meta.arxiv_id.as_deref(),
                        meta.pmid.as_deref(),
                    )
                }) {
                    return Some(entry.path.clone());
                }
            }
        }
        None
    }

    fn insert(&mut self, meta: &papers::PaperRecord, path: &str) {
        use crate::features::paper::identity::{normalized_arxiv_id, normalized_doi};

        if let Some(a) = meta.arxiv_id.as_deref().and_then(normalized_arxiv_id) {
            self.arxiv.insert(a, path.to_string());
        }
        if let Some(x) = meta.doi.as_deref().and_then(normalized_doi) {
            self.doi.insert(x, path.to_string());
        }
        let t = title_match_key(&meta.title);
        if !t.is_empty() {
            self.title.entry(t).or_default().push(TitleDedupEntry {
                path: path.to_string(),
                doi: meta.doi.clone(),
                arxiv_id: meta.arxiv_id.clone(),
                pmid: meta.pmid.clone(),
            });
        }
    }
}

/// Comparison key for Zotero → catalog *identity* matching: whitespace folded
/// to single spaces and lowercased, punctuation kept verbatim. Differs from
/// `scholar_api::scoring::title_similarity_key` (drops punctuation, Unicode
/// alphanumerics) and from `analyze::refs::latex::title_compact_key` (ASCII
/// only, all separators removed).
pub(crate) fn title_match_key(title: &str) -> String {
    title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// PDF destination filename inside the paper folder (matches the download path).
fn pdf_dest_name(id: &str) -> String {
    let base = id
        .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_")
        .trim()
        .to_string();
    let base = if base.is_empty() {
        "paper".into()
    } else {
        base
    };
    format!("{base}.pdf")
}

// ---------------------------------------------------------------------------
// Zotero SQLite reading
// ---------------------------------------------------------------------------

struct ZoteroRead {
    items: Vec<ReadItem>,
    standalone_notes: Vec<StandaloneNote>,
    collections: Vec<ZoteroCollectionInfo>,
}

fn read_all_items(zotero_dir: &Path) -> Result<ZoteroRead, AppError> {
    let (conn, tmp_dir) = copy_zotero_sqlite(zotero_dir)?;
    let result = read_items_conn(&conn, zotero_dir);
    let _ = fs::remove_dir_all(&tmp_dir);
    result
}

/// Count Zotero item types that migration deliberately does not treat as
/// papers. Do this separately from `read_items_conn`: those rows are excluded
/// before mapping, but their count belongs in the migration audit trail.
fn count_ignored_unsupported_items(zotero_dir: &Path) -> Result<usize, AppError> {
    let (conn, tmp_dir) = copy_zotero_sqlite(zotero_dir)?;
    let result = conn
        .query_row(
            "SELECT COUNT(*)
             FROM items i
             JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
             WHERE it.typeName = 'computerProgram'
               AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
            [],
            |row| row.get::<_, i64>(0).map(|count| count as usize),
        )
        .map_err(AppError::from);
    let _ = fs::remove_dir_all(tmp_dir);
    result
}

/// Copy `zotero.sqlite` (+WAL/SHM) into a private temp dir and open it, so
/// reads never fight Zotero's own lock. Returns the connection and the temp
/// dir; the caller must remove the dir when done.
pub(crate) fn copy_zotero_sqlite(zotero_dir: &Path) -> Result<(Connection, PathBuf), AppError> {
    let db = zotero_dir.join("zotero.sqlite");
    if !db.is_file() {
        return Err(AppError::message(
            "zotero.sqlite not found in the selected folder",
        ));
    }
    let tmp_dir = std::env::temp_dir().join(format!(
        "motif-zotero-{}-{}",
        std::process::id(),
        now_nanos()
    ));
    fs::create_dir_all(&tmp_dir)?;
    let tmp_db = tmp_dir.join("zotero.sqlite");
    if let Err(e) = fs::copy(&db, &tmp_db) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(AppError::message(format!("copy zotero.sqlite: {e}")));
    }
    for ext in ["-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{ext}", db.display()));
        if src.is_file() {
            let _ = fs::copy(&src, PathBuf::from(format!("{}{ext}", tmp_db.display())));
        }
    }
    match Connection::open(&tmp_db) {
        Ok(conn) => Ok((conn, tmp_dir)),
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            Err(AppError::message(format!("open zotero.sqlite: {e}")))
        }
    }
}

/// One child note with the metadata bidirectional sync needs.
#[derive(Debug)]
pub(crate) struct SyncNote {
    pub html: String,
    /// Zotero `items.dateModified` of the note row itself.
    pub date_modified: Option<String>,
}

/// One regular Zotero item shaped for bidirectional sync (pull direction).
#[derive(Debug)]
pub(crate) struct SyncItem {
    pub pdfs: Vec<PdfAttachment>,
    pub item_id: i64,
    /// Assembled Zotero-API-JSON (feeds `map_zotero_item_to_record`, same as migration).
    pub json: Value,
    pub notes: Vec<SyncNote>,
    /// PDF highlights / underlines to write into `marks/annotations.json`.
    pub annotations: Vec<ZoteroPdfMark>,
}

/// Read regular items with the subset bidirectional sync needs. Reuses the
/// migration field/creator/tag assembly so mapping stays identical.
pub(crate) fn read_sync_items(
    conn: &Connection,
    zotero_dir: &Path,
) -> Result<Vec<SyncItem>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT i.itemID, it.typeName
         FROM items i
         JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
         WHERE it.typeName NOT IN ('attachment', 'note', 'annotation', 'computerProgram')
           AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
    )?;
    let rows = stmt.query_map(params![], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;

    let mut out = Vec::new();
    for row in rows {
        let (item_id, type_name) = row?;
        let fields = read_fields(conn, item_id)?;
        if !fields.contains_key("title") {
            continue;
        }
        let creators = read_creators(conn, item_id)?;
        let tags = read_tags(conn, item_id)?;
        out.push(SyncItem {
            pdfs: read_pdf_attachments(
                conn,
                zotero_dir,
                item_id,
                fields
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )?,
            item_id,
            json: assemble_json(&type_name, fields, creators, &tags),
            notes: read_sync_notes(conn, item_id)?,
            annotations: read_annotations(conn, item_id)?,
        });
    }
    Ok(out)
}

/// Child notes of an item with their own modification timestamps.
fn read_sync_notes(conn: &Connection, parent_item_id: i64) -> Result<Vec<SyncNote>, AppError> {
    let mut stmt = match conn.prepare(
        "SELECT n.note, i.dateModified
         FROM itemNotes n
         JOIN items i ON n.itemID = i.itemID
         WHERE n.parentItemID = ?1
           AND n.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY n.itemID",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt.query_map(params![parent_item_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (html, date_modified) = row?;
        if html.trim().is_empty() {
            continue;
        }
        out.push(SyncNote {
            html,
            date_modified,
        });
    }
    Ok(out)
}

fn read_items_conn(conn: &Connection, zotero_dir: &Path) -> Result<ZoteroRead, AppError> {
    let collections = read_collections(conn)?;
    let mut stmt = conn.prepare(
        "SELECT i.itemID, it.typeName
         FROM items i
         JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
         WHERE it.typeName NOT IN ('attachment', 'note', 'annotation', 'computerProgram')
           AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
    )?;
    let rows = stmt.query_map(params![], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;

    let mut out = Vec::new();
    let mut coll_counts: HashMap<i64, usize> = HashMap::new();
    let mut unfiled = 0usize;
    for row in rows {
        let (item_id, type_name) = row?;
        let fields = read_fields(conn, item_id)?;
        // Items without a title (standalone attachments/notes already excluded)
        // cannot be mapped — skip them quietly.
        if !fields.contains_key("title") {
            continue;
        }
        let creators = read_creators(conn, item_id)?;
        let mut tags = read_tags(conn, item_id)?;
        let coll_ids = read_item_collection_ids(conn, item_id)?;
        // Tally memberships for the folder picker preview.
        if coll_ids.is_empty() {
            unfiled += 1;
        } else {
            for id in &coll_ids {
                *coll_counts.entry(*id).or_insert(0) += 1;
            }
        }
        // Keep collection membership as tags (an item can live in several).
        // Leaf names remain visible for tag filtering. Full paths are hidden
        // provenance tags used for in-place virtual collection references,
        // which restore multi-membership without duplicate folders.
        for name in collection_leaf_names(&collections, &coll_ids) {
            if !tags.iter().any(|t| t.eq_ignore_ascii_case(&name)) {
                tags.push(name);
            }
        }
        for path in collection_full_paths(&collections, &coll_ids) {
            let name = format!("@zotero:collection:{}", path.join("/"));
            if !tags.iter().any(|t| t.eq_ignore_ascii_case(&name)) {
                tags.push(name);
            }
        }
        let collection_path = chosen_collection_path(&collections, &coll_ids);
        tags.retain(|tag| !pdf_attachments::is_pdf_tag(tag));
        let pdfs = read_pdf_attachments(
            conn,
            zotero_dir,
            item_id,
            fields
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
        let note_html = read_notes(conn, item_id)?;
        let annotations = read_annotations(conn, item_id)?;
        out.push(ReadItem {
            item_id,
            json: assemble_json(&type_name, fields, creators, &tags),
            pdfs,
            collection_path,
            collection_ids: coll_ids,
            note_html,
            annotations,
        });
    }

    let standalone_notes = read_standalone_notes(conn, &collections)?;
    for note in &standalone_notes {
        if note.collection_ids.is_empty() {
            unfiled += 1;
        } else {
            for id in &note.collection_ids {
                *coll_counts.entry(*id).or_insert(0) += 1;
            }
        }
    }

    // Every Zotero collection, including empty ones: folder materialization and
    // the scan picker both need the full tree, not only collections that have
    // at least one item in this pass.
    let mut infos: Vec<ZoteroCollectionInfo> = collections
        .keys()
        .map(|&id| ZoteroCollectionInfo {
            id,
            path: collection_full_path(&collections, id).join("/"),
            item_count: coll_counts.get(&id).copied().unwrap_or(0),
        })
        .filter(|c| !c.path.is_empty())
        .collect();
    infos.sort_by(|a, b| a.path.cmp(&b.path));
    if unfiled > 0 {
        infos.push(ZoteroCollectionInfo {
            id: 0,
            path: String::new(),
            item_count: unfiled,
        });
    }
    Ok(ZoteroRead {
        items: out,
        standalone_notes,
        collections: infos,
    })
}

/// A Zotero note with no parent item. These are documents, not paper annotations,
/// so migration writes one Markdown file under `notes/` instead of a paper.
struct StandaloneNote {
    item_id: i64,
    key: String,
    /// Note HTML, then any child-note HTML. Sync echoes are already removed.
    html_parts: Vec<String>,
    title: Option<String>,
    collection_path: Vec<String>,
    collection_ids: Vec<i64>,
}

enum StandaloneNoteWrite {
    Created(PathBuf),
    Skipped,
}

/// Stable identity stored in the file marker. Zotero keys are alphanumeric;
/// anything else falls back to the numeric item id.
fn note_identity(key: &str, item_id: i64) -> String {
    if !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric()) {
        key.to_string()
    } else {
        format!("id{item_id}")
    }
}

fn zotero_note_marker(identity: &str) -> String {
    format!("<!-- zotero-note:{identity} -->")
}

fn parse_zotero_note_marker(line: &str) -> Option<&str> {
    let line = line.trim();
    let rest = line.strip_prefix("<!-- zotero-note:")?;
    let rest = rest.strip_suffix("-->")?.trim();
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric()) {
        None
    } else {
        Some(rest)
    }
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect::<String>().trim().to_string()
    }
}

fn first_markdown_line(markdown: &str) -> Option<String> {
    for line in markdown.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("<!--") {
            continue;
        }
        let t = t.trim_start_matches('#').trim();
        if t.is_empty() {
            continue;
        }
        return Some(collapse_ws(t));
    }
    None
}

fn html_parts_to_markdown(parts: &[String]) -> String {
    parts
        .iter()
        .filter_map(|html| {
            if super::codec::looks_like_sync_note(html) {
                return None;
            }
            let md = htmd::convert(html).unwrap_or_else(|_| html.clone());
            let md = md.trim().to_string();
            if md.is_empty() {
                None
            } else {
                Some(md)
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

fn standalone_note_label(note: &StandaloneNote, markdown: &str) -> String {
    if let Some(title) = note
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return collapse_ws(title);
    }
    first_markdown_line(markdown).unwrap_or_else(|| note_identity(&note.key, note.item_id))
}

fn standalone_note_stem(label: &str, identity: &str) -> String {
    let truncated = truncate_chars(&collapse_ws(label), 80);
    sanitize_segment(&truncated).unwrap_or_else(|| identity.to_string())
}

fn standalone_item_info(note: &StandaloneNote) -> ZoteroItemInfo {
    let markdown = html_parts_to_markdown(&note.html_parts);
    ZoteroItemInfo {
        id: note.item_id,
        title: standalone_note_label(note, &markdown),
        item_type: "note".into(),
        year: None,
        has_pdf: false,
        notes: 0,
        collections: note.collection_ids.clone(),
    }
}

fn item_included(
    item_id: i64,
    collection_ids: &[i64],
    include_items: &Option<HashSet<i64>>,
    include_colls: &Option<HashSet<i64>>,
) -> bool {
    if let Some(set) = include_items {
        set.contains(&item_id)
    } else if let Some(set) = include_colls {
        if collection_ids.is_empty() {
            set.contains(&0)
        } else {
            collection_ids.iter().any(|c| set.contains(c))
        }
    } else {
        true
    }
}

fn read_standalone_notes(
    conn: &Connection,
    collections: &HashMap<i64, Collection>,
) -> Result<Vec<StandaloneNote>, AppError> {
    let sql = "SELECT i.itemID, i.key, n.note, n.title
         FROM items i
         JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
         JOIN itemNotes n ON n.itemID = i.itemID
         WHERE it.typeName = 'note'
           AND (n.parentItemID IS NULL OR n.parentItemID = 0)
           AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY i.itemID";
    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt.query_map(params![], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (item_id, key, html, title) = row?;
        let mut parts = Vec::new();
        if let Some(html) = html {
            if !html.trim().is_empty() && !super::codec::looks_like_sync_note(&html) {
                parts.push(html);
            }
        }
        for child in read_notes(conn, item_id)? {
            if !super::codec::looks_like_sync_note(&child) {
                parts.push(child);
            }
        }
        if parts.is_empty() {
            continue;
        }
        let coll_ids = read_item_collection_ids(conn, item_id)?;
        let title = title.and_then(|t| {
            let t = t.trim().to_string();
            (!t.is_empty()).then_some(t)
        });
        out.push(StandaloneNote {
            item_id,
            key: key.unwrap_or_default(),
            html_parts: parts,
            title,
            collection_path: chosen_collection_path(collections, &coll_ids),
            collection_ids: coll_ids,
        });
    }
    Ok(out)
}

/// Map `<!-- zotero-note:KEY -->` markers under `notes/` to their files.
fn index_zotero_notes(notes_root: &Path) -> HashMap<String, PathBuf> {
    fn walk(dir: &Path, depth: usize, out: &mut HashMap<String, PathBuf>) {
        if depth > 32 {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                walk(&path, depth + 1, out);
            } else if kind.is_file() {
                let is_md = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"));
                if !is_md {
                    continue;
                }
                if let Some(key) = marker_key_in_file(&path) {
                    out.entry(key).or_insert(path);
                }
            }
        }
    }

    let mut out = HashMap::new();
    if notes_root.is_dir() {
        walk(notes_root, 0, &mut out);
    }
    out
}

fn marker_key_in_file(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; 4096];
    let n = file.read(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf[..n]);
    for line in text.lines().take(40) {
        if let Some(key) = parse_zotero_note_marker(line) {
            return Some(key.to_string());
        }
    }
    None
}

fn standalone_note_dir(vault: &Path, preserve: bool, coll_path: &[String]) -> PathBuf {
    let mut dir = vault.join("notes");
    if preserve {
        for seg in coll_path {
            if !seg.is_empty() {
                dir.push(seg);
            }
        }
    }
    dir
}

fn allocate_note_filename(dir: &Path, stem: &str) -> String {
    let stem = if stem.is_empty() { "note" } else { stem };
    let first = format!("{stem}.md");
    if !dir.join(&first).exists() {
        return first;
    }
    for n in 2..1000 {
        let name = format!("{stem}-{n}.md");
        if !dir.join(&name).exists() {
            return name;
        }
    }
    format!("{stem}-{}.md", now_nanos())
}

fn import_standalone_note(
    vault: &Path,
    note: &StandaloneNote,
    coll_path: &[String],
    preserve_collections: bool,
    known: &HashMap<String, PathBuf>,
) -> Result<StandaloneNoteWrite, AppError> {
    let identity = note_identity(&note.key, note.item_id);
    if known.get(&identity).is_some_and(|path| path.is_file()) {
        return Ok(StandaloneNoteWrite::Skipped);
    }
    let markdown = html_parts_to_markdown(&note.html_parts);
    if markdown.trim().is_empty() {
        return Ok(StandaloneNoteWrite::Skipped);
    }
    let label = standalone_note_label(note, &markdown);
    let stem = standalone_note_stem(&label, &identity);
    let dir = standalone_note_dir(vault, preserve_collections, coll_path);
    fs::create_dir_all(&dir)?;
    let name = allocate_note_filename(&dir, &stem);
    let path = dir.join(&name);
    let body = format!("{}\n\n{markdown}\n", zotero_note_marker(&identity));
    fs::write(&path, body)?;
    Ok(StandaloneNoteWrite::Created(path))
}

fn read_fields(conn: &Connection, item_id: i64) -> Result<Map<String, Value>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT f.fieldName, idv.value
         FROM itemData d
         JOIN fields f ON d.fieldID = f.fieldID
         JOIN itemDataValues idv ON d.valueID = idv.valueID
         WHERE d.itemID = ?1",
    )?;
    let rows = stmt.query_map(params![item_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, rusqlite::types::Value>(1)?,
        ))
    })?;
    let mut map = Map::new();
    for row in rows {
        let (name, value) = row?;
        let text = match value {
            rusqlite::types::Value::Text(t) => t,
            rusqlite::types::Value::Integer(i) => i.to_string(),
            rusqlite::types::Value::Real(f) => f.to_string(),
            _ => continue,
        };
        map.insert(name, Value::String(text));
    }
    Ok(map)
}

fn read_creators(conn: &Connection, item_id: i64) -> Result<Vec<Value>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT ct.creatorType, c.firstName, c.lastName, c.fieldMode
         FROM itemCreators ic
         JOIN creators c ON ic.creatorID = c.creatorID
         JOIN creatorTypes ct ON ic.creatorTypeID = ct.creatorTypeID
         WHERE ic.itemID = ?1
         ORDER BY ic.orderIndex",
    )?;
    let rows = stmt.query_map(params![item_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, Option<i64>>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (creator_type, first, last, field_mode) = row?;
        if field_mode == Some(1) {
            // Single-field name lives in lastName.
            out.push(json!({ "creatorType": creator_type, "name": last.unwrap_or_default() }));
        } else {
            out.push(json!({
                "creatorType": creator_type,
                "firstName": first.unwrap_or_default(),
                "lastName": last.unwrap_or_default(),
            }));
        }
    }
    Ok(out)
}

fn read_tags(conn: &Connection, item_id: i64) -> Result<Vec<String>, AppError> {
    // Zotero marks automatic tags (added by web translators, e.g. source/status
    // tags) with a non-zero `type`; user tags are `type = 0`. Keep automatic
    // tags for provenance, but mark them with the same hidden prefix used by
    // the browser Connector. Older libraries without a `type` column fall back
    // to treating every tag as user-created.
    let sql = "SELECT t.name, it.type FROM itemTags it JOIN tags t ON it.tagID = t.tagID WHERE it.itemID = ?1";
    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => {
            let mut all = conn.prepare(
                "SELECT t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID WHERE it.itemID = ?1",
            )?;
            let rows = all.query_map(params![item_id], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            return Ok(out);
        }
    };
    let rows = stmt.query_map(params![item_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (name, tag_type) = row?;
        if tag_type == 0 {
            out.push(name);
        } else {
            out.push(format!("{ZOTERO_INTERNAL_TAG_PREFIX}{name}"));
        }
    }
    Ok(out)
}

/// A Zotero collection (folder) node.
struct Collection {
    name: String,
    parent: Option<i64>,
}

fn read_collections(conn: &Connection) -> Result<HashMap<i64, Collection>, AppError> {
    // Older/newer Zotero all have the collections table; be lenient if absent.
    let mut stmt = match conn
        .prepare("SELECT collectionID, collectionName, parentCollectionID FROM collections")
    {
        Ok(s) => s,
        Err(_) => return Ok(HashMap::new()),
    };
    let rows = stmt.query_map(params![], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<i64>>(2)?,
        ))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (id, name, parent) = row?;
        map.insert(id, Collection { name, parent });
    }
    Ok(map)
}

fn read_item_collection_ids(conn: &Connection, item_id: i64) -> Result<Vec<i64>, AppError> {
    let mut stmt = match conn.prepare("SELECT collectionID FROM collectionItems WHERE itemID = ?1")
    {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt.query_map(params![item_id], |r| r.get::<_, i64>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Full folder path (root → leaf) of a collection, sanitized for the filesystem.
fn collection_full_path(collections: &HashMap<i64, Collection>, id: i64) -> Vec<String> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = Some(id);
    while let Some(cid) = cur {
        if !seen.insert(cid) || chain.len() >= 16 {
            break; // cycle / depth guard
        }
        let Some(c) = collections.get(&cid) else {
            break;
        };
        if let Some(seg) = sanitize_segment(&c.name) {
            chain.push(seg);
        }
        cur = c.parent;
    }
    chain.reverse();
    chain
}

/// Deterministic single collection folder for an item: the deepest (most
/// specific) full path wins, so an item that also belongs to a parent
/// collection keeps its child folder instead of being absorbed by the parent;
/// equal depths break ties lexicographically for stability.
fn chosen_collection_path(collections: &HashMap<i64, Collection>, ids: &[i64]) -> Vec<String> {
    ids.iter()
        .map(|id| collection_full_path(collections, *id))
        .filter(|p| !p.is_empty())
        .max_by(|a, b| {
            a.len()
                .cmp(&b.len())
                .then_with(|| b.join("/").cmp(&a.join("/")))
        })
        .unwrap_or_default()
}

/// All collection paths an item belongs to, deduplicated in stable order.
fn collection_full_paths(collections: &HashMap<i64, Collection>, ids: &[i64]) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    for id in ids {
        let path = collection_full_path(collections, *id);
        if !path.is_empty() && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

/// Pick an item's placement path from precomputed collection paths. When
/// `prefer` is set and the item belongs to a collection inside that
/// collection's subtree, the deepest such membership wins — even if the item
/// also sits deeper in another branch. Importing a selected folder then
/// places papers where the user expects.
fn collection_path_prefer(
    id_to_path: &HashMap<i64, Vec<String>>,
    ids: &[i64],
    prefer: Option<i64>,
) -> Vec<String> {
    let paths: Vec<&Vec<String>> = ids
        .iter()
        .filter_map(|id| id_to_path.get(id))
        .filter(|p| !p.is_empty())
        .collect();
    if let Some(pid) = prefer {
        if let Some(pref) = id_to_path.get(&pid) {
            if !pref.is_empty() {
                let best = paths
                    .iter()
                    .filter(|p| p.len() >= pref.len() && p[..pref.len()] == pref[..])
                    .max_by(|a, b| {
                        a.len()
                            .cmp(&b.len())
                            .then_with(|| b.join("/").cmp(&a.join("/")))
                    });
                if let Some(p) = best {
                    return (*p).clone();
                }
            }
        }
    }
    paths
        .iter()
        .max_by(|a, b| {
            a.len()
                .cmp(&b.len())
                .then_with(|| b.join("/").cmp(&a.join("/")))
        })
        .copied()
        .cloned()
        .unwrap_or_default()
}

/// Leaf collection names (all memberships) for use as tags.
fn collection_leaf_names(collections: &HashMap<i64, Collection>, ids: &[i64]) -> Vec<String> {
    ids.iter()
        .filter_map(|id| collections.get(id))
        .map(|c| c.name.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Sanitize a collection name into a single safe folder segment (None to skip).
///
/// Windows rejects `: * ? " < > |` and reserved device names with
/// `ERROR_INVALID_NAME`, so a collection folder has to be portable even though
/// the library itself lives on one machine.
fn sanitize_segment(name: &str) -> Option<String> {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if crate::fs::is_windows_illegal(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim_end_matches([' ', '.']).trim();
    if cleaned.is_empty() || cleaned == ".." {
        return None;
    }
    if crate::fs::is_reserved_device_name(cleaned) {
        return Some(format!("_{cleaned}"));
    }
    Some(cleaned.to_string())
}

/// One Zotero PDF annotation. `rects` are PDF user space
/// `[left, bottom, right, top]` when `position` was present.
#[derive(Debug, Clone)]
pub(crate) struct ZoteroPdfMark {
    attachment_id: i64,
    pub id: String,
    pub kind: Option<i64>,
    pub text: String,
    pub comment: String,
    pub color: Option<String>,
    pub page_label: Option<String>,
    /// 0-based page from `position.pageIndex`.
    pub page_index: Option<u32>,
    pub rects: Vec<[f32; 4]>,
}

/// PDF annotations hanging off this item's attachments.
///
/// Zotero 6+ stores `position` (page + rects). Older schemas only have the
/// marked text; those still import when the quote can be found in the PDF.
fn read_annotations(
    conn: &Connection,
    parent_item_id: i64,
) -> Result<Vec<ZoteroPdfMark>, AppError> {
    const WITH_POSITION: &str =
        "SELECT a.itemID, a.text, a.comment, a.pageLabel, a.type, a.color, a.position, ai.key, att.itemID
         FROM itemAnnotations a
         JOIN itemAttachments att ON a.parentItemID = att.itemID
         LEFT JOIN items ai ON a.itemID = ai.itemID
         WHERE att.parentItemID = ?1
           AND a.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY att.itemID, a.sortIndex";
    const WITH_TYPE: &str =
        "SELECT a.itemID, a.text, a.comment, a.pageLabel, a.type, a.color, NULL, ai.key, att.itemID
         FROM itemAnnotations a
         JOIN itemAttachments att ON a.parentItemID = att.itemID
         LEFT JOIN items ai ON a.itemID = ai.itemID
         WHERE att.parentItemID = ?1
           AND a.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY att.itemID, a.sortIndex";
    const TEXT_ONLY: &str =
        "SELECT a.itemID, a.text, a.comment, a.pageLabel, NULL, NULL, NULL, NULL, att.itemID
         FROM itemAnnotations a
         JOIN itemAttachments att ON a.parentItemID = att.itemID
         WHERE att.parentItemID = ?1
           AND a.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY att.itemID, a.sortIndex";
    for sql in [WITH_POSITION, WITH_TYPE, TEXT_ONLY] {
        if let Some(rows) = query_annotation_rows(conn, parent_item_id, sql)? {
            return Ok(rows);
        }
    }
    // Libraries from before PDF annotations have no such table.
    Ok(Vec::new())
}

/// `Ok(None)` when the statement cannot be prepared (missing column or table).
fn query_annotation_rows(
    conn: &Connection,
    parent_item_id: i64,
    sql: &str,
) -> Result<Option<Vec<ZoteroPdfMark>>, AppError> {
    let mut stmt = match conn.prepare(sql) {
        Ok(stmt) => stmt,
        Err(_) => return Ok(None),
    };
    let mapped = stmt.query_map(params![parent_item_id], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<i64>>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, i64>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in mapped {
        let (item_id, text, comment, page_label, kind, color, position, key, attachment_id) = row?;
        let text = text.unwrap_or_default();
        let comment = comment.unwrap_or_default();
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let comment = comment.trim().to_string();
        let (page_index, rects) = position
            .as_deref()
            .map(parse_zotero_position)
            .unwrap_or((None, Vec::new()));
        if text.is_empty() && comment.is_empty() && rects.is_empty() {
            continue;
        }
        let id = key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|key| format!("zotero-{key}"))
            .unwrap_or_else(|| format!("zotero-{item_id}"));
        out.push(ZoteroPdfMark {
            attachment_id,
            id,
            kind,
            text,
            comment,
            color: color
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            page_label: page_label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            page_index,
            rects,
        });
    }
    Ok(Some(out))
}

/// `position` JSON: `{ "pageIndex": N, "rects": [[left, bottom, right, top]] }`.
/// Ink annotations contribute their path bounding box when `rects` is absent.
fn parse_zotero_position(raw: &str) -> (Option<u32>, Vec<[f32; 4]>) {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return (None, Vec::new());
    };
    let page_index = value
        .get("pageIndex")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let mut rects = Vec::new();
    if let Some(list) = value.get("rects").and_then(Value::as_array) {
        for rect in list {
            let Some(nums) = rect.as_array() else {
                continue;
            };
            if nums.len() < 4 {
                continue;
            }
            let Some(coords) = nums
                .iter()
                .take(4)
                .map(|n| n.as_f64().map(|v| v as f32))
                .collect::<Option<Vec<_>>>()
            else {
                continue;
            };
            rects.push([coords[0], coords[1], coords[2], coords[3]]);
        }
    }
    if rects.is_empty() {
        if let Some(bbox) = path_bbox(value.get("paths")) {
            rects.push(bbox);
        }
    }
    (page_index, rects)
}

fn path_bbox(paths: Option<&Value>) -> Option<[f32; 4]> {
    let paths = paths?.as_array()?;
    let mut min_x = f32::MAX;
    let mut min_y = f32::MAX;
    let mut max_x = f32::MIN;
    let mut max_y = f32::MIN;
    let mut any = false;
    for path in paths {
        let Some(points) = path.as_array() else {
            continue;
        };
        for point in points {
            let Some(xy) = point.as_array() else { continue };
            let (Some(x), Some(y)) = (
                xy.first().and_then(Value::as_f64),
                xy.get(1).and_then(Value::as_f64),
            ) else {
                continue;
            };
            let x = x as f32;
            let y = y as f32;
            any = true;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }
    if !any || max_x <= min_x || max_y <= min_y {
        None
    } else {
        Some([min_x, min_y, max_x, max_y])
    }
}

pub(crate) fn paper_pdf_file(paper_dir: &Path) -> Option<PathBuf> {
    let mut name = paper_dir.file_name()?.to_owned();
    name.push(".pdf");
    let named = paper_dir.join(name);
    if named.is_file() {
        return Some(named);
    }
    let entries = fs::read_dir(paper_dir).ok()?;
    let mut found = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
            || !path.is_file()
        {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(path);
    }
    found
}

/// Write highlights the viewer can paint. Re-runs skip ids already present.
/// A missing or unreadable PDF leaves the paper's notes untouched.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) fn persist_zotero_highlights(
    paper_dir: &Path,
    pdf_path: &Path,
    marks: &[ZoteroPdfMark],
    source_pdf_key: &str,
) -> usize {
    if marks.is_empty() {
        return 0;
    }
    let pdf = match fs::read(pdf_path) {
        Ok(bytes) => bytes,
        Err(err) => {
            log::warn!(
                "zotero highlights: cannot read {}: {err}",
                pdf_path.display()
            );
            return 0;
        }
    };
    match zotero_highlight_items(&pdf, marks) {
        Ok(items) => match crate::features::pdf_locate::annotations::append_with_source(
            paper_dir,
            items,
            Some(source_pdf_key),
        ) {
            Ok(changed) => changed,
            Err(err) => {
                log::warn!("zotero highlights: write annotations.json: {err}");
                0
            }
        },
        Err(err) => {
            log::warn!("zotero highlights: {err}");
            0
        }
    }
}

// PDF geometry mapping depends on desktop PDFium. Keep metadata and note
// migration available on mobile without linking the desktop locator.
#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn persist_zotero_highlights(
    _paper_dir: &Path,
    _pdf_path: &Path,
    marks: &[ZoteroPdfMark],
    _source_pdf_key: &str,
) -> usize {
    if !marks.is_empty() {
        log::warn!("zotero highlights: PDF annotation import requires the desktop app");
    }
    0
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn zotero_highlight_items(pdf: &[u8], marks: &[ZoteroPdfMark]) -> Result<Vec<Value>, AppError> {
    use crate::features::pdf_locate::annotations::{now_iso, text_markup_item};
    use crate::features::pdf_locate::{map_pdf_user_rects, PdfUserRects};

    let groups: Vec<PdfUserRects> = marks
        .iter()
        .map(|mark| PdfUserRects {
            page_index: mark.page_index.map(|page| page as i32).unwrap_or(-1),
            rects: mark.rects.clone(),
        })
        .collect();
    let mapped = map_pdf_user_rects(pdf, &groups)?;
    let created = now_iso();
    let mut items = Vec::new();
    for (mark, geometry) in marks.iter().zip(mapped) {
        let underline = mark.kind == Some(5);
        let (stroke, palette) = annotation_paint(mark.color.as_deref());
        let comment = (!mark.comment.is_empty()).then_some(mark.comment.as_str());
        if !geometry.rects.is_empty() && geometry.page_width > 0.0 {
            let page_index = mark.page_index.unwrap_or(0);
            items.push(text_markup_item(
                &mark.id,
                page_index,
                &geometry.rects,
                geometry.page_width,
                geometry.page_height,
                underline,
                &mark.text,
                &stroke,
                palette,
                comment,
                &created,
            ));
            continue;
        }
        let Some(hit) = locate_mark(pdf, mark) else {
            continue;
        };
        items.push(text_markup_item(
            &mark.id,
            hit.page.saturating_sub(1),
            &hit.rects,
            hit.page_width,
            hit.page_height,
            underline,
            &mark.text,
            &stroke,
            palette,
            comment,
            &created,
        ));
    }
    Ok(items)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn locate_mark(
    pdf: &[u8],
    mark: &ZoteroPdfMark,
) -> Option<crate::features::pdf_locate::LocateMatch> {
    use crate::features::pdf_locate::{locate_in_pdf, LocateRequest};
    if mark.text.chars().filter(|c| !c.is_whitespace()).count() < 4 {
        return None;
    }
    let mut request = LocateRequest::new(mark.text.clone());
    request.page = mark
        .page_label
        .as_deref()
        .and_then(|label| label.parse::<u32>().ok())
        .filter(|page| *page >= 1);
    request.max_matches = 1;
    locate_in_pdf(pdf, &request)
        .ok()
        .and_then(|result| result.matches.into_iter().next())
}

/// Desktop swatches. A Zotero hex is kept as the painted color and snapped to
/// the nearest swatch so the picker still has a selection.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn annotation_paint(color: Option<&str>) -> (String, &'static str) {
    const SWATCHES: &[(&str, u8, u8, u8)] = &[
        ("yellow", 0xfc, 0xd3, 0x4d),
        ("green", 0x86, 0xef, 0xac),
        ("blue", 0x7d, 0xd3, 0xfc),
        ("pink", 0xf9, 0xa8, 0xd4),
        ("purple", 0xd8, 0xb4, 0xfe),
    ];
    let Some((r, g, b)) = color.and_then(parse_hex_color) else {
        return ("#fcd34d".to_string(), "yellow");
    };
    let mut best = SWATCHES[0];
    let mut best_dist = i32::MAX;
    for swatch in SWATCHES {
        let dist = (i32::from(r) - i32::from(swatch.1)).pow(2)
            + (i32::from(g) - i32::from(swatch.2)).pow(2)
            + (i32::from(b) - i32::from(swatch.3)).pow(2);
        if dist < best_dist {
            best = *swatch;
            best_dist = dist;
        }
    }
    (format!("#{r:02x}{g:02x}{b:02x}"), best.0)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn parse_hex_color(raw: &str) -> Option<(u8, u8, u8)> {
    let hex = raw.trim().trim_start_matches('#');
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let value = u32::from_str_radix(hex, 16).ok()?;
    Some((
        ((value >> 16) & 0xff) as u8,
        ((value >> 8) & 0xff) as u8,
        (value & 0xff) as u8,
    ))
}

fn read_notes(conn: &Connection, parent_item_id: i64) -> Result<Vec<String>, AppError> {
    // Child notes attached to this item; skip trashed notes. Tolerate old schemas.
    let mut stmt = match conn.prepare(
        "SELECT note FROM itemNotes
         WHERE parentItemID = ?1
           AND itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY itemID",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt.query_map(params![parent_item_id], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        let html = row?;
        if !html.trim().is_empty() {
            out.push(html);
        }
    }
    Ok(out)
}

/// Resolve a Zotero attachment `path` to a real PDF file on disk.
/// - `storage:foo.pdf` → `<zotero_dir>/storage/<attachmentKey>/foo.pdf`
/// - absolute linked file → used as-is when it exists
/// - `attachments:` (linked base dir) is unknown here → skipped
fn resolve_attachment(
    zotero_dir: &Path,
    att_key: &str,
    _link_mode: i64,
    path: &str,
) -> Option<PathBuf> {
    let path = path.trim();
    if let Some(name) = path.strip_prefix("storage:") {
        if !att_key.chars().all(|c| c.is_ascii_alphanumeric())
            || att_key.is_empty()
            || name.contains(['/', '\\', ':'])
            || name.is_empty()
        {
            return None;
        }
        let p = zotero_dir.join("storage").join(att_key).join(name);
        return p.is_file().then_some(p);
    }
    if path.starts_with("attachments:") {
        return None;
    }
    let p = PathBuf::from(path);
    (p.is_absolute() && p.is_file()).then_some(p)
}

fn assemble_json(
    type_name: &str,
    fields: Map<String, Value>,
    creators: Vec<Value>,
    tags: &[String],
) -> Value {
    let mut obj = fields;
    obj.insert("itemType".into(), Value::String(type_name.to_string()));
    obj.insert("creators".into(), Value::Array(creators));
    obj.insert(
        "tags".into(),
        Value::Array(tags.iter().map(|t| json!({ "tag": t })).collect()),
    );
    Value::Object(obj)
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal Zotero schema + rows for read tests.
    const SEED_SQL: &str = "CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT);
             CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
             CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
             CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value);
             CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
             CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
             CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER);
             CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
             CREATE TABLE itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
             CREATE TABLE itemAttachments (itemID INTEGER, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
             CREATE TABLE deletedItems (itemID INTEGER);
             CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER);
             CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER, orderIndex INTEGER);
             CREATE TABLE itemNotes (itemID INTEGER, parentItemID INTEGER, note TEXT, title TEXT);
             CREATE TABLE itemAnnotations (itemID INTEGER, parentItemID INTEGER, type INTEGER, text TEXT, comment TEXT, color TEXT, pageLabel TEXT, sortIndex TEXT, position TEXT);

             INSERT INTO itemTypes VALUES (1,'journalArticle'),(2,'attachment'),(3,'note');
             INSERT INTO creatorTypes VALUES (1,'author');
             INSERT INTO fields VALUES (1,'title'),(2,'date'),(3,'DOI');

             -- regular item 10
             INSERT INTO items(itemID, itemTypeID, key) VALUES (10,1,'AAAA1111');
             INSERT INTO itemDataValues VALUES (100,'Attention Is All You Need'),(101,'2017-06-12'),(102,'10.5555/abc');
             INSERT INTO itemData VALUES (10,1,100),(10,2,101),(10,3,102);
             INSERT INTO creators VALUES (1,'Ashish','Vaswani',0);
             INSERT INTO itemCreators VALUES (10,1,1,0);
             INSERT INTO tags VALUES (1,'nlp'),(2,'_to_read');
             INSERT INTO itemTags VALUES (10,1,0),(10,2,1);
             INSERT INTO collections VALUES (1,'NLP',NULL),(2,'Transformers',1);
             INSERT INTO collectionItems VALUES (2,10,0);
             INSERT INTO itemNotes VALUES (12,10,'<p>Great <strong>paper</strong>.</p>','Great');
             INSERT INTO itemAnnotations VALUES (13,11,1,'Key finding here','my comment','#ffd400','3','00001','{\"pageIndex\":2,\"rects\":[[20,50,80,70]]}');
             INSERT INTO items(itemID, itemTypeID, key) VALUES (13,4,'HLKEY001');
             -- pdf attachment (child item 11) in storage/BBBB2222
             INSERT INTO items(itemID, itemTypeID, key) VALUES (11,2,'BBBB2222');
             INSERT INTO itemAttachments VALUES (11,10,0,'application/pdf','storage:paper.pdf');

             -- standalone note shell without a body (not a paper; nothing to write)
             INSERT INTO items(itemID, itemTypeID, key) VALUES (20,3,'CCCC3333');
             -- trashed regular item (excluded)
             INSERT INTO items(itemID, itemTypeID, key) VALUES (30,1,'DDDD4444');
             INSERT INTO itemDataValues VALUES (300,'Trashed Paper');
             INSERT INTO itemData VALUES (30,1,300);
             INSERT INTO deletedItems VALUES (30);";

    fn seed_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SEED_SQL).unwrap();
        conn
    }

    #[test]
    fn reads_only_regular_non_trashed_items() {
        let conn = seed_db();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        assert_eq!(items.len(), 1, "note + trashed items must be excluded");
        let it = &items[0];
        assert_eq!(it.note_html.len(), 1, "child note attached to the paper");
        assert_eq!(it.json["title"], "Attention Is All You Need");
        assert_eq!(it.json["itemType"], "journalArticle");
        assert_eq!(item_info(it).item_type, "journalArticle");
        assert_eq!(it.json["DOI"], "10.5555/abc");
        assert_eq!(it.json["creators"][0]["lastName"], "Vaswani");
        assert_eq!(it.json["tags"][0]["tag"], "nlp");
        // storage dir does not exist → attachment resolves to nothing
        assert!(it.pdfs.iter().all(|pdf| pdf.source.is_none()));
    }

    #[test]
    fn assembled_item_maps_to_expected_citekey() {
        let conn = seed_db();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let meta = map_zotero_item_to_record(&items[0].json).unwrap();
        assert_eq!(meta.title, "Attention Is All You Need");
        assert_eq!(meta.year, Some(2017));
        assert_eq!(meta.doi.as_deref(), Some("10.5555/abc"));
        // DOI present → id is the doi slug
        assert_eq!(meta.id, "10_5555_abc");
    }

    #[test]
    fn native_citation_key_survives_the_local_database_migration() {
        let conn = seed_db();
        // Zotero 8 keeps its native citation key in itemData next to the
        // bibliographic fields, so the assembled item carries it verbatim.
        conn.execute_batch(
            "INSERT INTO fields VALUES (4,'citationKey');
             INSERT INTO itemDataValues VALUES (103,'示例2099a');
             INSERT INTO itemData VALUES (10,4,103);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let item = items.iter().find(|i| i.item_id == 10).unwrap();
        assert_eq!(item.json["citationKey"], "示例2099a");
        let meta = map_zotero_item_to_record(&item.json).unwrap();
        assert_eq!(meta.bibtex_key.as_deref(), Some("示例2099a"));
        // The folder id keeps following the DOI, not the citation key.
        assert_eq!(meta.id, "10_5555_abc");

        // Persist it the way the migration does and read it back: the catalog
        // row keeps the key, not just the in-memory record.
        let dir = std::env::temp_dir().join(format!("motif-citekey-{}", now_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let rel = "papers/10_5555_abc";
        papers::upsert_paper(&dir, &meta.at_path(rel)).unwrap();
        let stored = papers::get_by_path(&dir, rel)
            .unwrap()
            .expect("catalog row");
        assert_eq!(stored.bibtex_key.as_deref(), Some("示例2099a"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extra_pinned_citation_key_survives_the_local_database_migration() {
        let conn = seed_db();
        // Zotero 7: Better BibTeX pinned the key inside the Extra field.
        conn.execute_batch(
            "INSERT INTO fields VALUES (4,'extra');
             INSERT INTO itemDataValues VALUES (104,'Citation Key: 示例2099a');
             INSERT INTO itemData VALUES (10,4,104);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let item = items.iter().find(|i| i.item_id == 10).unwrap();
        assert_eq!(item.json["extra"], "Citation Key: 示例2099a");
        let meta = map_zotero_item_to_record(&item.json).unwrap();
        assert_eq!(meta.bibtex_key.as_deref(), Some("示例2099a"));
    }

    #[test]
    fn recreates_collection_path_and_tags() {
        let conn = seed_db();
        let ZoteroRead {
            items, collections, ..
        } = read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let it = &items[0];
        assert_eq!(it.collection_path, vec!["NLP", "Transformers"]);
        assert_eq!(it.collection_ids, vec![2]);
        assert!(collections
            .iter()
            .any(|c| c.path == "NLP/Transformers" && c.item_count == 1));
        let tags = it.json["tags"].as_array().unwrap();
        assert!(tags.iter().any(|t| t["tag"] == "Transformers"));
        assert!(tags.iter().any(|t| t["tag"] == "nlp"));
        assert!(tags
            .iter()
            .any(|t| t["tag"] == "@zotero:collection:NLP/Transformers"));
        // Automatic Zotero tags (type != 0) are retained with the hidden prefix.
        assert!(tags.iter().any(|t| t["tag"] == "@zotero:_to_read"));
    }

    #[test]
    fn deepest_collection_wins_for_multi_membership() {
        let conn = seed_db();
        // Item 50 belongs to both the parent (NLP) and the child (Transformers):
        // the child folder must keep the item instead of the parent absorbing it.
        conn.execute_batch(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (50,1,'EEEE5555');
             INSERT INTO itemDataValues VALUES (500,'Multi Collection Paper');
             INSERT INTO itemData VALUES (50,1,500);
             INSERT INTO collectionItems VALUES (1,50,0),(2,50,1);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let it = items.iter().find(|i| i.item_id == 50).unwrap();
        assert_eq!(it.collection_path, vec!["NLP", "Transformers"]);
        // Every membership still surfaces as a tag.
        let tags = it.json["tags"].as_array().unwrap();
        assert!(tags.iter().any(|t| t["tag"] == "NLP"));
        assert!(tags.iter().any(|t| t["tag"] == "Transformers"));
        assert!(tags.iter().any(|t| t["tag"] == "@zotero:collection:NLP"));
        assert!(tags
            .iter()
            .any(|t| t["tag"] == "@zotero:collection:NLP/Transformers"));
    }

    #[test]
    fn multi_collection_placement_is_stable_for_unrelated_branches() {
        let conn = seed_db();
        conn.execute_batch(
            "INSERT INTO collections VALUES (3,'Review',NULL),(4,'Topic',NULL);
             INSERT INTO items(itemID, itemTypeID, key) VALUES (51,1,'FFFF5555');
             INSERT INTO itemDataValues VALUES (510,'Two Branches');
             INSERT INTO itemData VALUES (51,1,510);
             INSERT INTO collectionItems VALUES (3,51,0),(4,51,0);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let it = items.iter().find(|i| i.item_id == 51).unwrap();
        // Both paths are equally deep, so their lexical order is the documented tie-breaker.
        assert_eq!(it.collection_path, vec!["Review"]);
    }

    #[test]
    fn excludes_addon_computer_program_items() {
        let conn = seed_db();
        // Zotero add-ons may create `computerProgram` items (e.g. literally
        // titled "Addon Item") — junk that must never become a paper.
        conn.execute_batch(
            "INSERT INTO itemTypes VALUES (9,'computerProgram');
             INSERT INTO items(itemID, itemTypeID, key) VALUES (40,9,'FFFF6666');
             INSERT INTO itemDataValues VALUES (400,'Addon Item');
             INSERT INTO itemData VALUES (40,1,400);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        assert_eq!(
            items.len(),
            1,
            "computerProgram addon item must be excluded"
        );
        assert_eq!(items[0].item_id, 10);
    }

    #[test]
    fn counts_unsupported_computer_program_items() {
        let conn = seed_db();
        conn.execute_batch(
            "INSERT INTO itemTypes VALUES (9,'computerProgram');
             INSERT INTO items(itemID, itemTypeID, key) VALUES (40,9,'FFFF6666');
             INSERT INTO items(itemID, itemTypeID, key) VALUES (41,9,'GGGG7777');
             INSERT INTO deletedItems VALUES (41);",
        )
        .unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*)
                 FROM items i JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
                 WHERE it.typeName = 'computerProgram'
                   AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn migrate_materializes_full_collection_tree() {
        let base = std::env::temp_dir().join(format!("motif-zmig-{}", now_nanos()));
        let vault = base.join("vault");
        let zdir = base.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
            // Empty sibling collection (no items) — must still appear as a folder.
            conn.execute_batch("INSERT INTO collections VALUES (3,'Empty Sibling',NULL);")
                .unwrap();
        }

        let out = migrate_zotero(
            ZoteroMigrateArgs {
                vault_path: vault.to_string_lossy().to_string(),
                zotero_dir: zdir.to_string_lossy().to_string(),
                parent_dir: Some("papers".into()),
                copy_pdfs: false,
                preserve_collections: true,
                include_collections: None,
                include_items: None,
                prefer_collection: None,
                migrate_notes: false,
                migrate_annotations: false,
            },
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.imported, 1);
        // Paper lands in the full collection path (deepest folder).
        assert!(vault.join("papers/NLP/Transformers").is_dir());
        assert_eq!(out.paths[0], "papers/NLP/Transformers/10_5555_abc");
        // Empty collection still materializes so the tree matches Zotero.
        assert!(vault.join("papers/Empty Sibling").is_dir());
        let record = papers::get_by_path(&vault, &out.paths[0]).unwrap().unwrap();
        assert!(record
            .tags
            .iter()
            .any(|tag| tag.name == "@zotero:collection-root:papers"));

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn migrate_folder_selection_materializes_only_its_subtree() {
        let base = std::env::temp_dir().join(format!("motif-zmig-sub-{}", now_nanos()));
        let vault = base.join("vault");
        let zdir = base.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
            // Out-of-scope collections: an empty root sibling and a sibling
            // subtree with an empty nested folder.
            conn.execute_batch(
                "INSERT INTO collections VALUES (3,'Empty Sibling',NULL);
                 INSERT INTO collections VALUES (4,'Other',NULL),(5,'Other Sub',4);",
            )
            .unwrap();
        }

        // Importing the "NLP" folder (id 1): papers of its subtree land, the
        // folder's own subtree is materialized, nothing outside it is created.
        let out = migrate_zotero(
            ZoteroMigrateArgs {
                vault_path: vault.to_string_lossy().to_string(),
                zotero_dir: zdir.to_string_lossy().to_string(),
                parent_dir: Some("papers".into()),
                copy_pdfs: false,
                preserve_collections: true,
                include_collections: None,
                include_items: Some(vec![10]),
                prefer_collection: Some(1),
                migrate_notes: false,
                migrate_annotations: false,
            },
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.imported, 1);
        assert_eq!(out.paths[0], "papers/NLP/Transformers/10_5555_abc");
        // Selected folder and its (empty) descendants are materialized.
        assert!(vault.join("papers/NLP").is_dir());
        assert!(vault.join("papers/NLP/Transformers").is_dir());
        // Nothing outside the selected folder appears as an empty folder.
        assert!(!vault.join("papers/Empty Sibling").exists());
        assert!(!vault.join("papers/Other").exists());
        assert!(!vault.join("papers/Other/Other Sub").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn relocation_planning() {
        // Legacy flat paper → collection folder.
        assert_eq!(
            plan_relocation("papers/10_5555_abc", "papers/NLP/Transformers").as_deref(),
            Some("papers/NLP/Transformers/10_5555_abc")
        );
        // Old leaf-flat folder → full hierarchy.
        assert_eq!(
            plan_relocation("papers/Agent/2303.11366", "papers/LLM/Agent").as_deref(),
            Some("papers/LLM/Agent/2303.11366")
        );
        // Already in place → nothing to do.
        assert_eq!(
            plan_relocation(
                "papers/NLP/Transformers/10_5555_abc",
                "papers/NLP/Transformers"
            ),
            None
        );
    }

    #[tokio::test]
    async fn remigration_relocates_legacy_flat_papers() {
        let base = std::env::temp_dir().join(format!("motif-zreloc-{}", now_nanos()));
        let vault = base.join("vault");
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
        }

        // Pre-existing flat paper (legacy import) matching the seeded item by DOI.
        let flat_rel = "papers/10_5555_abc";
        fs::create_dir_all(vault.join(flat_rel)).unwrap();
        fs::write(vault.join(flat_rel).join("NOTES.md"), "# user notes\n").unwrap();
        let conn = seed_db();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let record = map_zotero_item_to_record(&items[0].json)
            .unwrap()
            .at_path(flat_rel);
        papers::upsert_paper(&vault, &record).unwrap();

        let prop = crate::features::paper::catalog::properties::create_property(
            &vault,
            "Note",
            "text",
            vec![],
        )
        .unwrap();
        let edited = crate::features::paper::catalog::properties::set_paper_property(
            &vault,
            flat_rel,
            &prop.id,
            Some("local"),
        )
        .unwrap();
        let out = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, false),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();

        assert_eq!(out.imported, 0);
        assert_eq!(out.relocated, 1);
        let new_rel = "papers/NLP/Transformers/10_5555_abc";
        assert_eq!(out.paths[0], new_rel);
        // Folder + user content moved; old location gone.
        assert!(vault.join(new_rel).join("NOTES.md").is_file());
        assert!(!vault.join(flat_rel).exists());
        // Catalog row rewritten to the new path with custom properties intact.
        let moved = papers::get_by_path(&vault, new_rel).unwrap().unwrap();
        assert_eq!(moved.custom_props, edited.custom_props);
        assert!(papers::get_by_path(&vault, flat_rel).unwrap().is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn converts_note_html_to_markdown() {
        let md = htmd::convert("<p>Great <strong>paper</strong>.</p>").unwrap();
        assert!(md.contains("**paper**"), "got: {md}");
    }

    #[test]
    fn reads_pdf_annotations() {
        let conn = seed_db();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let a = &items[0].annotations;
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].id, "zotero-HLKEY001");
        assert_eq!(a[0].kind, Some(1));
        assert_eq!(a[0].text, "Key finding here");
        assert_eq!(a[0].comment, "my comment");
        assert_eq!(a[0].page_label.as_deref(), Some("3"));
        assert_eq!(a[0].page_index, Some(2));
        assert_eq!(a[0].rects, vec![[20.0, 50.0, 80.0, 70.0]]);
        assert_eq!(a[0].color.as_deref(), Some("#ffd400"));
    }

    #[test]
    fn writes_highlights_to_annotations_json_not_notes() {
        let dir = std::env::temp_dir().join(format!("motif-zhl-{}", now_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("paper.pdf");
        fs::write(&pdf, one_page_pdf()).unwrap();
        let marks = vec![ZoteroPdfMark {
            attachment_id: 11,
            id: "zotero-HLKEY001".into(),
            kind: Some(1),
            text: "Key finding here".into(),
            comment: "my comment".into(),
            color: Some("#ffd400".into()),
            page_label: Some("1".into()),
            page_index: Some(0),
            rects: vec![[20.0, 50.0, 80.0, 70.0]],
        }];
        assert_eq!(persist_zotero_highlights(&dir, &pdf, &marks, "main"), 1);
        assert_eq!(persist_zotero_highlights(&dir, &pdf, &marks, "main"), 0);
        let raw = fs::read_to_string(dir.join("marks").join("annotations.json")).unwrap();
        assert!(raw.contains("\"type\": 9"), "{raw}");
        assert!(raw.contains("zotero-HLKEY001"), "{raw}");
        assert!(raw.contains("my comment"), "{raw}");
        assert!(raw.contains("#ffd400"), "{raw}");
        assert!(!dir.join("NOTES.md").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn migrate_puts_highlights_on_the_pdf_and_notes_in_markdown() {
        let base = std::env::temp_dir().join(format!("motif-zmig-hl-{}", now_nanos()));
        let vault = base.join("vault");
        let zdir = base.join("zotero");
        let storage = zdir.join("storage").join("BBBB2222");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&storage).unwrap();
        fs::write(storage.join("paper.pdf"), one_page_pdf()).unwrap();
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
            // The seeded PDF is one page. Point the highlight at that page.
            conn.execute(
                "UPDATE itemAnnotations SET position = ?1 WHERE itemID = 13",
                params![r#"{"pageIndex":0,"rects":[[20,50,80,70]]}"#],
            )
            .unwrap();
        }

        let args = || ZoteroMigrateArgs {
            vault_path: vault.to_string_lossy().to_string(),
            zotero_dir: zdir.to_string_lossy().to_string(),
            parent_dir: Some("papers".into()),
            copy_pdfs: true,
            preserve_collections: true,
            include_collections: None,
            include_items: None,
            prefer_collection: None,
            migrate_notes: true,
            migrate_annotations: true,
        };
        let out = migrate_zotero(args(), |_c, _t, _p| {}, None, NoteShellMode::Standard)
            .await
            .unwrap();
        assert_eq!(out.imported, 1);
        assert_eq!(out.copied_pdfs, 1);
        let paper = vault.join(&out.paths[0]);
        let notes = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert!(
            notes.contains("**paper**"),
            "child note should be markdown, got: {notes}"
        );
        assert!(
            !notes.contains("Key finding here"),
            "highlight quote must not be appended to NOTES.md, got: {notes}"
        );
        assert!(
            !notes.contains("my comment"),
            "highlight comment must stay on the annotation, got: {notes}"
        );

        let raw = fs::read_to_string(paper.join("marks").join("annotations.json")).unwrap();
        let items: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
        assert_eq!(items.len(), 1, "{raw}");
        let anno = &items[0]["annotation"];
        assert_eq!(anno["type"], 9);
        assert_eq!(anno["id"], "zotero-HLKEY001");
        assert_eq!(anno["pageIndex"], 0);
        assert_eq!(anno["contents"], "my comment");
        assert_eq!(anno["strokeColor"], "#ffd400");
        assert_eq!(anno["custom"]["quote"], "Key finding here");
        // [20, 50, 80, 70] on a 200×100 page, top-left origin: y = 100 - 70.
        assert!((anno["rect"]["origin"]["x"].as_f64().unwrap() - 20.0).abs() < 0.5);
        assert!((anno["rect"]["origin"]["y"].as_f64().unwrap() - 30.0).abs() < 0.5);
        assert!((anno["rect"]["size"]["width"].as_f64().unwrap() - 60.0).abs() < 0.5);
        assert!((anno["rect"]["size"]["height"].as_f64().unwrap() - 20.0).abs() < 0.5);

        // A second migration must not duplicate the highlight or the note.
        let again = migrate_zotero(args(), |_c, _t, _p| {}, None, NoteShellMode::Standard)
            .await
            .unwrap();
        assert_eq!(again.imported, 0);
        let raw = fs::read_to_string(paper.join("marks").join("annotations.json")).unwrap();
        let items: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
        assert_eq!(items.len(), 1, "{raw}");
        let notes_again = fs::read_to_string(paper.join("NOTES.md")).unwrap();
        assert_eq!(notes_again.matches("**paper**").count(), 1);

        let _ = fs::remove_dir_all(&base);
    }

    /// MediaBox [0 0 200 100], enough for PDFium to map a user-space rect.
    fn one_page_pdf() -> Vec<u8> {
        let content = "BT /F1 12 Tf 20 60 Td (Hello) Tj ET\n";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R \
              /Resources << /Font << /F1 5 0 R >> >> >>"
                .to_string(),
            format!(
                "<< /Length {} >>\nstream\n{content}endstream",
                content.len()
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
        }
        let xref_at = out.len();
        out.push_str(&format!("xref\n0 {}\n", objects.len() + 1));
        out.push_str("0000000000 65535 f \n");
        for offset in &offsets {
            out.push_str(&format!("{offset:010} 00000 n \n"));
        }
        out.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n",
            objects.len() + 1
        ));
        out.into_bytes()
    }

    #[test]
    fn distinguishes_annotation_shape_and_color() {
        let conn = seed_db();
        conn.execute_batch(
            "INSERT INTO itemAnnotations VALUES (14,11,5,'Underlined passage','','#2ea8e5','7','00002',NULL);
             INSERT INTO itemAnnotations VALUES (15,11,1,'Underlined passage','','#2ea8e5','7','00003',NULL);
             INSERT INTO itemAnnotations VALUES (16,11,5,'Mystery annotation','','','8','00004',NULL);
             INSERT INTO itemAnnotations VALUES (17,11,99,'Unknown type','','#000000','9','00005',NULL);",
        )
        .unwrap();
        let ZoteroRead { items, .. } =
            read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        let a = &items[0].annotations;
        assert_eq!(a.len(), 5);
        assert_eq!(a[1].kind, Some(5));
        assert_eq!(a[1].text, "Underlined passage");
        assert_eq!(a[1].color.as_deref(), Some("#2ea8e5"));
        assert_eq!(a[2].kind, Some(1));
        assert_eq!(a[2].text, "Underlined passage");
        // Same passage with a different shape stays a separate mark.
        assert_ne!(a[1].id, a[2].id);
        assert_eq!(a[3].kind, Some(5));
        assert!(a[3].color.is_none());
        assert_eq!(a[4].kind, Some(99));
        assert_eq!(a[4].color.as_deref(), Some("#000000"));
    }

    #[test]
    fn reads_annotations_from_an_old_schema_without_type_and_color() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE itemAttachments (itemID INTEGER, parentItemID INTEGER);
             CREATE TABLE deletedItems (itemID INTEGER);
             CREATE TABLE itemAnnotations (itemID INTEGER, parentItemID INTEGER, text TEXT, comment TEXT, pageLabel TEXT, sortIndex TEXT);
             INSERT INTO itemAttachments VALUES (11,10);
             INSERT INTO itemAnnotations VALUES (13,11,'Old highlight','old comment','2','00001');",
        )
        .unwrap();

        let out = read_annotations(&conn, 10).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "zotero-13");
        assert_eq!(out[0].text, "Old highlight");
        assert_eq!(out[0].comment, "old comment");
        assert_eq!(out[0].page_label.as_deref(), Some("2"));
        assert!(out[0].kind.is_none());
        assert!(out[0].rects.is_empty());
    }

    #[test]
    fn resolves_storage_attachment_when_file_exists() {
        let dir = std::env::temp_dir().join(format!("motif-ztest-{}", now_nanos()));
        let store = dir.join("storage").join("BBBB2222");
        fs::create_dir_all(&store).unwrap();
        fs::write(store.join("paper.pdf"), b"%PDF-1.4").unwrap();

        let hit = resolve_attachment(&dir, "BBBB2222", 0, "storage:paper.pdf");
        assert!(hit.is_some());
        assert!(hit.unwrap().is_file());

        assert!(resolve_attachment(&dir, "BBBB2222", 0, "storage:missing.pdf").is_none());
        assert!(resolve_attachment(&dir, "BBBB2222", 2, "attachments:x.pdf").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_counts_items_and_pdfs() {
        // Point at a folder that has zotero.sqlite so read_all_items runs end-to-end.
        let dir = std::env::temp_dir().join(format!("motif-zscan-{}", now_nanos()));
        fs::create_dir_all(&dir).unwrap();
        // Seed a file-based db the scanner can copy + open (no backup feature).
        {
            let conn = Connection::open(dir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
        }

        let scan = scan_zotero(ZoteroScanArgs {
            zotero_dir: dir.to_string_lossy().to_string(),
        })
        .unwrap();
        assert_eq!(scan.item_count, 1);
        assert_eq!(scan.with_pdf_count, 0); // no storage/ file present
        assert_eq!(scan.note_count, 1);
        assert_eq!(scan.items.len(), 1);
        assert_eq!(scan.items[0].id, 10);
        assert!(scan.valid);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_dest_name_sanitizes() {
        assert_eq!(pdf_dest_name("1706.03762"), "1706.03762.pdf");
        assert_eq!(pdf_dest_name("10.1000/xyz"), "10.1000_xyz.pdf");
    }

    const STANDALONE_NOTE_SQL: &str = "INSERT INTO itemNotes VALUES (20, NULL, '<p>A root <strong>idea</strong>.</p>', 'Root idea');
             INSERT INTO items(itemID, itemTypeID, key) VALUES (21,3,'DDDDNOTE');
             INSERT INTO itemNotes VALUES (21, NULL, '<p>Margin thoughts</p>', NULL);
             INSERT INTO collectionItems VALUES (2, 21, 0);
             INSERT INTO items(itemID, itemTypeID, key) VALUES (24,3,'GGGG2222');
             INSERT INTO itemNotes VALUES (24, 20, '<p>child of root</p>', NULL);
             INSERT INTO items(itemID, itemTypeID, key) VALUES (23,3,'FFFF1111');
             INSERT INTO itemNotes VALUES (23, NULL, '<p>gone</p>', 'Gone');
             INSERT INTO deletedItems VALUES (23);
             INSERT INTO items(itemID, itemTypeID, key) VALUES (22,3,'EEEE0000');
             INSERT INTO itemNotes VALUES (22, NULL, '   ', 'Empty');";

    fn zotero_migrate_args(
        vault: &Path,
        zdir: &Path,
        preserve_collections: bool,
        migrate_notes: bool,
    ) -> ZoteroMigrateArgs {
        ZoteroMigrateArgs {
            vault_path: vault.to_string_lossy().to_string(),
            zotero_dir: zdir.to_string_lossy().to_string(),
            parent_dir: Some("papers".into()),
            copy_pdfs: false,
            preserve_collections,
            include_collections: None,
            include_items: None,
            prefer_collection: None,
            migrate_notes,
            migrate_annotations: false,
        }
    }

    /// File-backed library: the seeded paper, plus root / collection / empty / trashed notes.
    fn standalone_library() -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("motif-znote-{}", now_nanos()));
        let vault = base.join("vault");
        let zdir = base.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(SEED_SQL).unwrap();
        conn.execute_batch(STANDALONE_NOTE_SQL).unwrap();
        (base, vault, zdir)
    }

    #[test]
    fn standalone_note_names_and_markers() {
        assert_eq!(
            parse_zotero_note_marker("<!-- zotero-note:CCCC3333 -->"),
            Some("CCCC3333")
        );
        assert_eq!(
            parse_zotero_note_marker("<!-- zotero-note:nope --> extra"),
            None
        );
        assert_eq!(standalone_note_stem("Root idea", "CCCC3333"), "Root idea");
        assert_eq!(standalone_note_stem("a/b:c", "CCCC3333"), "a_b_c");
        assert_eq!(standalone_note_stem("...", "DDDDNOTE"), "DDDDNOTE");
        assert_eq!(
            first_markdown_line("# Margin thoughts\n\nbody").as_deref(),
            Some("Margin thoughts")
        );
    }

    #[test]
    fn reads_standalone_notes_apart_from_papers() {
        let conn = seed_db();
        conn.execute_batch(STANDALONE_NOTE_SQL).unwrap();
        let ZoteroRead {
            items,
            standalone_notes: notes,
            collections,
        } = read_items_conn(&conn, Path::new("/nonexistent-zotero")).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].item_id, 10);
        assert_eq!(
            notes.len(),
            2,
            "root + collection note; empty, trashed, and nested notes stay out of the list"
        );
        let root = notes.iter().find(|n| n.item_id == 20).unwrap();
        assert!(root.collection_ids.is_empty());
        assert_eq!(root.title.as_deref(), Some("Root idea"));
        assert_eq!(root.html_parts.len(), 2, "child note rides along");
        let margin = notes.iter().find(|n| n.item_id == 21).unwrap();
        assert_eq!(
            margin.collection_path,
            vec!["NLP".to_string(), "Transformers".to_string()]
        );
        assert!(collections.iter().any(|c| c.id == 0 && c.item_count == 1));
        let transformers = collections
            .iter()
            .find(|c| c.path == "NLP/Transformers")
            .unwrap();
        assert_eq!(transformers.item_count, 2);
    }

    #[tokio::test]
    async fn imports_standalone_notes_under_notes_tree() {
        let (base, vault, zdir) = standalone_library();
        let out = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, true),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.imported, 1);
        assert_eq!(out.standalone_notes, 2);

        let root = fs::read_to_string(vault.join("notes/Root idea.md")).unwrap();
        assert!(root.starts_with("<!-- zotero-note:CCCC3333 -->"));
        assert!(root.contains("**idea**"), "got: {root}");
        assert!(root.contains("child of root"), "got: {root}");

        let margin_path = vault.join("notes/NLP/Transformers/Margin thoughts.md");
        let margin = fs::read_to_string(&margin_path).unwrap();
        assert!(margin.contains("<!-- zotero-note:DDDDNOTE -->"));
        assert!(margin.contains("Margin thoughts"));
        assert!(!vault.join("notes/Gone.md").exists());
        assert!(!vault.join("notes/Empty.md").exists());

        let paper_notes =
            fs::read_to_string(vault.join("papers/NLP/Transformers/10_5555_abc/NOTES.md")).unwrap();
        assert!(paper_notes.contains("**paper**"), "got: {paper_notes}");

        let again = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, true),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(again.standalone_notes, 0);
        assert_eq!(
            fs::read_to_string(vault.join("notes/Root idea.md")).unwrap(),
            root
        );
        assert!(!vault.join("notes/Root idea-2.md").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn standalone_note_does_not_overwrite_user_file() {
        let (base, vault, zdir) = standalone_library();
        fs::create_dir_all(vault.join("notes")).unwrap();
        fs::write(vault.join("notes/Root idea.md"), "keep me\n").unwrap();

        let out = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, true),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.standalone_notes, 2);
        assert_eq!(
            fs::read_to_string(vault.join("notes/Root idea.md")).unwrap(),
            "keep me\n"
        );
        let written = fs::read_to_string(vault.join("notes/Root idea-2.md")).unwrap();
        assert!(written.contains("<!-- zotero-note:CCCC3333 -->"));
        assert!(written.contains("child of root"));

        let again = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, true),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(again.standalone_notes, 0);
        assert!(!vault.join("notes/Root idea-3.md").exists());
        assert_eq!(
            fs::read_to_string(vault.join("notes/Root idea-2.md")).unwrap(),
            written
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn standalone_notes_flatten_when_collections_are_off() {
        let (base, vault, zdir) = standalone_library();
        let out = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, false, true),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.standalone_notes, 2);
        assert!(vault.join("notes/Root idea.md").is_file());
        assert!(vault.join("notes/Margin thoughts.md").is_file());
        assert!(!vault.join("notes/NLP").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn skipping_note_migration_leaves_standalone_notes_out() {
        let (base, vault, zdir) = standalone_library();
        let out = migrate_zotero(
            zotero_migrate_args(&vault, &zdir, true, false),
            |_c, _t, _p| {},
            None,
            NoteShellMode::Standard,
        )
        .await
        .unwrap();
        assert_eq!(out.imported, 1);
        assert_eq!(out.standalone_notes, 0);
        assert!(!vault.join("notes/Root idea.md").exists());
        let paper_notes =
            fs::read_to_string(vault.join("papers/NLP/Transformers/10_5555_abc/NOTES.md")).unwrap();
        assert!(!paper_notes.contains("Great"), "got: {paper_notes}");

        let _ = fs::remove_dir_all(&base);
    }

    /// Zotero fields that may carry an arXiv id, on top of the seeded
    /// title / date / DOI.
    const ARXIV_SOURCE_FIELDS_SQL: &str =
        "INSERT INTO fields VALUES (4,'archiveLocation'),(5,'archiveID'),(6,'url'),(7,'extra');";

    /// Migrate only `item_ids` from the seeded library extended with
    /// `items_sql`, and return the papers that landed in the catalog.
    async fn migrate_items(items_sql: &str, item_ids: Vec<i64>) -> Vec<papers::PaperRecord> {
        // `copy_zotero_sqlite` names its private copy by pid + clock, so two
        // migrations starting in the same tick share it. This lock only keeps
        // the tests below from starting together; the other migration tests
        // in this module do not take it.
        static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _turn = ONE_AT_A_TIME.lock().await;
        let base = tempfile::tempdir().unwrap();
        let vault = base.path().join("vault");
        let zdir = base.path().join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
            conn.execute_batch(ARXIV_SOURCE_FIELDS_SQL).unwrap();
            conn.execute_batch(items_sql).unwrap();
        }
        let mut args = zotero_migrate_args(&vault, &zdir, true, false);
        args.include_items = Some(item_ids);
        migrate_zotero(args, |_c, _t, _p| {}, None, NoteShellMode::Standard)
            .await
            .unwrap();
        papers::list_all(&vault).unwrap()
    }

    #[tokio::test]
    async fn items_sharing_a_citation_count_location_migrate_as_separate_papers() {
        // A citation-count add-on writes `13 citation(s)` into Archive
        // Location; two unrelated articles in one collection share it.
        let papers = migrate_items(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (40,1,'CITE0040'),(41,1,'CITE0041');
             INSERT INTO itemDataValues VALUES (400,'Industrial Policy and Growth'),(401,'10.1111/ip.1'),
               (402,'13 citation(s)'),(410,'Supply Chain Subsidies'),(411,'10.2222/sc.2');
             INSERT INTO itemData VALUES (40,1,400),(40,3,401),(40,4,402),(41,1,410),(41,3,411),(41,4,402);
             INSERT INTO collectionItems VALUES (2,40,1),(2,41,2);",
            vec![40, 41],
        )
        .await;

        assert_eq!(papers.len(), 2);
        let mut dois: Vec<_> = papers.iter().filter_map(|p| p.doi.as_deref()).collect();
        dois.sort_unstable();
        assert_eq!(dois, ["10.1111/ip.1", "10.2222/sc.2"]);
        assert!(
            papers.iter().all(|p| p.arxiv_id.is_none()),
            "{:?}",
            papers.iter().map(|p| &p.arxiv_id).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn a_citation_count_location_does_not_hide_the_arxiv_id_in_the_url() {
        // Another citation-count add-on writes `<count> 📊` instead.
        let papers = migrate_items(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (42,1,'CITE0042');
             INSERT INTO itemDataValues VALUES (420,'Learning Rates in Practice'),(421,'1 📊'),
               (422,'https://arxiv.org/abs/2101.00001v3');
             INSERT INTO itemData VALUES (42,1,420),(42,4,421),(42,6,422);",
            vec![42],
        )
        .await;

        assert_eq!(papers.len(), 1);
        assert_eq!(papers[0].arxiv_id.as_deref(), Some("2101.00001"));
        assert_eq!(papers[0].paper_type, papers::PaperKind::Arxiv);
    }

    #[tokio::test]
    async fn a_numeric_archive_id_is_not_an_arxiv_id() {
        // NBER working papers carry their series number in Archive ID.
        let papers = migrate_items(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (43,1,'NBER0043');
             INSERT INTO itemDataValues VALUES (430,'Trade Wars and Firm Exit'),(431,'10.3386/w31512'),
               (432,'31512');
             INSERT INTO itemData VALUES (43,1,430),(43,3,431),(43,5,432);",
            vec![43],
        )
        .await;

        assert_eq!(papers.len(), 1);
        assert_eq!(papers[0].arxiv_id, None);
        assert_eq!(papers[0].paper_type, papers::PaperKind::Doi);
    }

    #[tokio::test]
    async fn an_invalid_arxiv_line_in_extra_does_not_hide_the_archive_id() {
        let papers = migrate_items(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (44,1,'XTRA0044');
             INSERT INTO itemDataValues VALUES (440,'Place-Based Policies'),(441,'arXiv: forthcoming'),
               (442,'arXiv:2101.00004');
             INSERT INTO itemData VALUES (44,1,440),(44,7,441),(44,5,442);",
            vec![44],
        )
        .await;

        assert_eq!(papers.len(), 1);
        assert_eq!(papers[0].arxiv_id.as_deref(), Some("2101.00004"));
    }

    #[tokio::test]
    async fn valid_arxiv_ids_in_extra_archive_id_and_location_are_recognized() {
        // One source per item, written the way Zotero and users store them.
        let papers = migrate_items(
            "INSERT INTO items(itemID, itemTypeID, key) VALUES (45,1,'ARXV0045'),(46,1,'ARXV0046'),(47,1,'ARXV0047');
             INSERT INTO itemDataValues VALUES (450,'Extra Paper'),(451,'arXiv:2101.00005v2 [econ.GN]'),
               (460,'Archive ID Paper'),(461,'arXiv:2101.00006'),
               (470,'Location Paper'),(471,'hep-th/9901007');
             INSERT INTO itemData VALUES (45,1,450),(45,7,451),(46,1,460),(46,5,461),(47,1,470),(47,4,471);",
            vec![45, 46, 47],
        )
        .await;

        let mut ids: Vec<_> = papers
            .iter()
            .map(|p| (p.title.as_str(), p.arxiv_id.as_deref(), p.paper_type))
            .collect();
        ids.sort_unstable_by_key(|(title, _, _)| *title);
        let arxiv = papers::PaperKind::Arxiv;
        assert_eq!(
            ids,
            [
                ("Archive ID Paper", Some("2101.00006"), arxiv),
                ("Extra Paper", Some("2101.00005"), arxiv),
                ("Location Paper", Some("hep-th/9901007"), arxiv),
            ]
        );
    }
}
