//! Apply a deferred PDF-recognition result to an already-committed paper.
//!
//! Local PDF imports commit instantly with filename-derived metadata and a
//! placeholder folder id; the `RecognizeMetadata` job then resolves real
//! metadata and calls into this module to land it:
//!
//! - identifier hit → rename the paper folder to the canonical id through
//!   the link-aware wiki rename transaction (`papers/<slug>` →
//!   `papers/1706.03762`), including the `{id}.pdf` file and catalog paths;
//! - canonical entry already in the library → merge the placeholder into it
//!   (PDF becomes the main/attachment file, placeholder attachments and user
//!   files move into its `attachments/`, placeholder removed);
//! - title-only hit / no match → catalog metadata upsert in place.
//!
//! Every failure degrades to the metadata upsert — a paper is never lost or
//! left half-renamed because recognition could not be applied.

use crate::core::error::AppError;
use crate::features::lifecycle::{emit_paper_renamed, PaperRenamedEvent};
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::features::paper::catalog::CapsCache;
use crate::features::paper::import::recognize::pdf_recognize::{
    apply_probe_fields, canonical_base_id, PdfIdentProbe,
};
use crate::features::paper::import::AppHandle;
use crate::features::vault::rename::{run_local_rename_transaction, WikiIndex};
use std::path::Path;
use std::sync::{Arc, Mutex};

/// Outcome of applying one recognition result.
#[derive(Debug)]
pub(crate) enum RecognizeApply {
    /// Folder renamed to the canonical id (`from` → `to`, vault-relative).
    Renamed { from: String, to: String },
    /// Canonical entry already existed; the placeholder was merged into it.
    Merged { into: String },
    /// Catalog metadata updated in place (no folder rename).
    MetaUpdated,
    /// Result not applied (paper gone, user edited meanwhile, unsafe rename).
    Skipped(&'static str),
}

/// Upsert recognized metadata without touching the folder; a changed title
/// also appends the new title to NOTES.md frontmatter aliases (same
/// convention as the Edit-Metadata flow).
fn meta_update_in_place(
    vault: &Path,
    record: &mut PaperRecord,
    probe: &PdfIdentProbe,
    meta_source: &str,
) -> Result<(), AppError> {
    let old_title = record.title.clone();
    let path = record.path.clone();
    apply_probe_fields(record, probe, meta_source);
    papers::upsert_paper(vault, record)?;
    if record.title != old_title {
        log::info!(
            target: "agentero::import",
            "recognize in-place syncing NOTES.md: path={path}, old_title={:?}, new_title={:?}",
            old_title,
            record.title
        );
        crate::features::markdown::wiki::sync_notes_title_and_alias(
            vault,
            &path,
            &old_title,
            &record.title,
        );
    }
    Ok(())
}

/// Shared handle bundle threaded through the apply paths.
struct ApplyCtx<'a> {
    app: Option<&'a AppHandle>,
    /// Filesystem root. Job runners pass the canonical path.
    vault: &'a Path,
    /// Vault identity for frontend events. Callers pass the same string the
    /// UI used to open the vault, which may differ from `vault` by `\\?\` or
    /// a symlink prefix.
    event_vault: &'a Path,
    cache: Option<&'a CapsCache>,
}

/// Apply one recognition probe to the paper at `path_rel`.
pub(crate) async fn apply_probe_result(
    app: Option<&AppHandle>,
    vault: &Path,
    event_vault: &Path,
    cache: Option<&CapsCache>,
    index: Arc<Mutex<WikiIndex>>,
    path_rel: &str,
    probe: &PdfIdentProbe,
) -> Result<RecognizeApply, AppError> {
    let ctx = ApplyCtx {
        app,
        vault,
        event_vault,
        cache,
    };
    let path_rel = path_rel.replace('\\', "/");
    let Some(mut record) = papers::get_by_path(vault, &path_rel)? else {
        return Ok(RecognizeApply::Skipped("paper-missing"));
    };
    // The user edited metadata (Edit-Metadata marks `manual`) before
    // recognition finished — their values win, skip entirely.
    if record.meta_source.as_deref() == Some("manual") {
        return Ok(RecognizeApply::Skipped("user-edited"));
    }

    let Some(base) = canonical_base_id(probe) else {
        // No identifiers: a `title` hit still counts as recognized metadata;
        // anything else leaves the placeholder marked unresolved.
        let source = if probe.status == "ok" || probe.status == "title" {
            "recognize"
        } else {
            "local-unresolved"
        };
        meta_update_in_place(vault, &mut record, probe, source)?;
        return Ok(RecognizeApply::MetaUpdated);
    };

    let parent = Path::new(&path_rel)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or("papers")
        .replace('\\', "/");
    let new_rel = format!("{parent}/{base}");
    if new_rel == path_rel {
        meta_update_in_place(vault, &mut record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    // The canonical entry may already be in the library (imported earlier by
    // identifier, or the same PDF dropped twice) → merge instead of rename.
    let existing = match papers::get_by_path(vault, &new_rel)? {
        Some(target) if target.path != path_rel => Some(target),
        _ => match papers::get_by_id(vault, &base)? {
            Some(target) if target.path != path_rel => Some(target),
            _ => None,
        },
    };
    if let Some(target) = existing {
        if probe.matches_canonical_identifiers(&target) {
            return merge_placeholder_into(&ctx, &mut record, target, &path_rel, probe);
        }
        // A user folder or another DOI can produce the same canonical slug.
        // Keep both entries and only update the placeholder metadata.
        meta_update_in_place(vault, &mut record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    // A folder exists at the target without a catalog row (orphan) — never
    // clobber it; keep the placeholder and just land the metadata.
    if vault.join(&new_rel).exists() {
        log::warn!(target: "agentero::import",
            "recognize rename target exists without catalog row: {new_rel}");
        meta_update_in_place(vault, &mut record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    rename_to_canonical(&ctx, index, record, &path_rel, &new_rel, base, probe).await
}

/// Rename the paper dir onto the link-aware wiki transaction:
/// `{dir}/{old}.pdf` → `{dir}/{base}.pdf`, then `papers/<old>` →
/// `papers/<base>` with catalog path rewrite inside the transaction and the
/// full metadata upsert after it. Any failure rolls the pdf rename back and
/// degrades to the in-place metadata update.
async fn rename_to_canonical(
    ctx: &ApplyCtx<'_>,
    index: Arc<Mutex<WikiIndex>>,
    mut record: PaperRecord,
    from_rel: &str,
    to_rel: &str,
    base: String,
    probe: &PdfIdentProbe,
) -> Result<RecognizeApply, AppError> {
    let (app, vault, cache) = (ctx.app, ctx.vault, ctx.cache);
    let dir = vault.join(from_rel);
    let old_pdf = dir.join(format!("{}.pdf", record.id));
    let new_pdf = dir.join(format!("{base}.pdf"));
    if !old_pdf.is_file() {
        meta_update_in_place(vault, &mut record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }
    if let Err(e) = std::fs::rename(&old_pdf, &new_pdf) {
        // Typically the viewer holds the file open (Windows); metadata only.
        log::warn!(target: "agentero::import", "recognize pdf rename failed: {e}");
        meta_update_in_place(vault, &mut record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    let vault_owned = vault.to_path_buf();
    let from_owned = from_rel.to_string();
    let to_owned = to_rel.to_string();
    let result = tokio::task::spawn_blocking(move || {
        let mut guard = index.lock().map_err(|e| e.to_string())?;
        run_local_rename_transaction(
            &vault_owned,
            &mut guard,
            &from_owned,
            &to_owned,
            &[],
            || {
                papers::move_under_path(&vault_owned, &from_owned, &to_owned)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            },
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| AppError::message(format!("blocking task failed: {e}")))?;

    match result {
        Ok(rename_result) => {
            record.path = to_rel.to_string();
            record.id = base.clone();
            let old_title = record.title.clone();
            apply_probe_fields(&mut record, probe, "recognize");
            if let Err(e) = papers::upsert_paper(vault, &record) {
                // Paths are already consistent; stale metadata is recoverable
                // (Edit Metadata / re-recognition) — never fail the job.
                log::warn!(target: "agentero::import",
                    "post-rename metadata upsert failed: {e}");
            }
            if record.title != old_title {
                log::info!(
                    target: "agentero::import",
                    "recognize rename syncing NOTES.md: path={to_rel}, old_title={:?}, new_title={:?}",
                    old_title,
                    record.title
                );
                crate::features::markdown::wiki::sync_notes_title_and_alias(
                    vault,
                    to_rel,
                    &old_title,
                    &record.title,
                );
            }
            if let Some(c) = cache {
                c.invalidate(vault, from_rel);
                c.invalidate(vault, to_rel);
            }
            crate::core::usage::rename_path_best_effort(&vault.to_string_lossy(), from_rel, to_rel);
            emit_paper_renamed(
                app,
                ctx.event_vault,
                PaperRenamedEvent {
                    old_paper_id: placeholder_id_from_path(from_rel),
                    new_paper_id: base,
                    old_path: from_rel.to_string(),
                    new_path: to_rel.to_string(),
                    outcome: "renamed".into(),
                    updated_sources: rename_result.updated_sources.clone(),
                },
            );
            Ok(RecognizeApply::Renamed {
                from: from_rel.to_string(),
                to: to_rel.to_string(),
            })
        }
        Err(message) => {
            // Roll the pre-rename pdf back so `{id}.pdf` stays consistent.
            let _ = std::fs::rename(&new_pdf, &old_pdf);
            log::warn!(target: "agentero::import",
                "recognize rename transaction failed, keeping placeholder: {message}");
            meta_update_in_place(vault, &mut record, probe, "recognize")?;
            Ok(RecognizeApply::MetaUpdated)
        }
    }
}

/// Merge the placeholder into an existing canonical entry: the PDF becomes
/// the entry's main `{id}.pdf` (when it has none) or lands in `attachments/`,
/// and the placeholder's attachments and user files follow it into
/// `attachments/`; identifiers are backfilled, the placeholder row + folder
/// are removed (the folder is kept unless only its shell is left).
fn merge_placeholder_into(
    ctx: &ApplyCtx<'_>,
    record: &mut PaperRecord,
    mut target: PaperRecord,
    path_rel: &str,
    probe: &PdfIdentProbe,
) -> Result<RecognizeApply, AppError> {
    let (app, vault, cache) = (ctx.app, ctx.vault, ctx.cache);
    let placeholder_dir = vault.join(path_rel);
    let pdf = placeholder_dir.join(format!("{}.pdf", record.id));
    if !pdf.is_file() {
        meta_update_in_place(vault, record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    let target_dir = vault.join(&target.path);
    let main_pdf = target_dir.join(format!("{}.pdf", target.id));
    let dest = if !main_pdf.is_file() {
        main_pdf
    } else {
        let attachments = target_dir.join("attachments");
        std::fs::create_dir_all(&attachments)?;
        crate::features::paper::import::paper_import::unique_attachment_path(&attachments, &pdf)
    };
    if let Err(e) = std::fs::rename(&pdf, &dest) {
        log::warn!(target: "agentero::import", "merge pdf move failed: {e}");
        meta_update_in_place(vault, record, probe, "recognize")?;
        return Ok(RecognizeApply::MetaUpdated);
    }

    for (slot, incoming) in [
        (&mut target.arxiv_id, &probe.arxiv_id),
        (&mut target.doi, &probe.doi),
    ] {
        if slot.is_none() {
            if let Some(v) = incoming.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                *slot = Some(v.to_string());
            }
        }
    }
    target.updated_at = crate::core::time::now_rfc3339_millis();
    papers::upsert_paper(vault, &target)?;

    papers::delete_under_path(vault, path_rel)?;
    // Folder ingest adopts the user's folder in place: sibling PDFs sit in
    // its `attachments/`, other user files next to the PDF. Carry them over
    // first; the folder is deleted only once nothing but its shell is left.
    if move_placeholder_contents(&placeholder_dir, &target_dir) {
        if let Err(e) = remove_placeholder_shell(&placeholder_dir) {
            log::warn!(target: "agentero::import",
                "placeholder folder removal failed, keeping it: {e} ({path_rel})");
        }
    } else {
        log::warn!(target: "agentero::import",
            "placeholder contents not fully moved, keeping folder: {path_rel}");
    }

    if let Some(c) = cache {
        c.invalidate(vault, path_rel);
        c.invalidate(vault, &target.path);
    }

    emit_paper_renamed(
        app,
        ctx.event_vault,
        PaperRenamedEvent {
            old_paper_id: record.id.clone(),
            new_paper_id: target.id.clone(),
            old_path: path_rel.to_string(),
            new_path: target.path.clone(),
            outcome: "merged".into(),
            updated_sources: Vec::new(),
        },
    );

    Ok(RecognizeApply::Merged { into: target.path })
}

/// Files the import itself writes into a placeholder folder. Exact names: a
/// folder already holding either is never adopted, so these are always ours;
/// everything else in the folder belongs to the user.
const PLACEHOLDER_SHELL_FILES: &[&str] = &["NOTES.md", "metadata.json"];

/// Move what the placeholder holds besides its shell — every entry of its
/// `attachments/` plus any other file or folder at its root — into the
/// target's `attachments/` under collision-safe names. Returns `false` when
/// anything could not be listed or moved, so the caller keeps the folder.
fn move_placeholder_contents(placeholder_dir: &Path, target_dir: &Path) -> bool {
    let entries = match placeholder_user_entries(placeholder_dir) {
        Ok(entries) => entries,
        Err(e) => {
            log::warn!(target: "agentero::import", "merge placeholder listing failed: {e}");
            return false;
        }
    };
    if entries.is_empty() {
        return true;
    }
    let dest_dir = target_dir.join("attachments");
    if let Err(e) = std::fs::create_dir_all(&dest_dir) {
        log::warn!(target: "agentero::import", "merge attachments dir creation failed: {e}");
        return false;
    }
    let mut all_moved = true;
    for src in entries {
        let dest =
            crate::features::paper::import::paper_import::unique_attachment_path(&dest_dir, &src);
        if let Err(e) = std::fs::rename(&src, &dest) {
            log::warn!(target: "agentero::import",
                "merge attachment move failed: {e} ({:?})", src.file_name().unwrap_or_default());
            all_moved = false;
        }
    }
    all_moved
}

fn placeholder_user_entries(placeholder_dir: &Path) -> std::io::Result<Vec<std::path::PathBuf>> {
    let mut entries = Vec::new();
    for path in list_dir(placeholder_dir)? {
        if is_attachments(&path) {
            entries.extend(list_dir(&path)?);
        } else if !is_shell_file(&path) {
            entries.push(path);
        }
    }
    Ok(entries)
}

/// Delete the emptied placeholder without recursion: shell files one by one,
/// then the empty `attachments/` and the folder itself. Anything that showed
/// up after the move makes this fail, and the folder stays.
fn remove_placeholder_shell(placeholder_dir: &Path) -> std::io::Result<()> {
    for path in list_dir(placeholder_dir)? {
        if is_attachments(&path) {
            std::fs::remove_dir(&path)?;
        } else if is_shell_file(&path) {
            std::fs::remove_file(&path)?;
        }
    }
    std::fs::remove_dir(placeholder_dir)
}

fn list_dir(dir: &Path) -> std::io::Result<Vec<std::path::PathBuf>> {
    std::fs::read_dir(dir)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect()
}

fn is_shell_file(path: &Path) -> bool {
    path.is_file() && PLACEHOLDER_SHELL_FILES.contains(&file_name_str(path))
}

/// Case-insensitive like the adoption's own `join("attachments")` on macOS.
fn is_attachments(path: &Path) -> bool {
    file_name_str(path).eq_ignore_ascii_case("attachments")
}

fn file_name_str(path: &Path) -> &str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
}

fn placeholder_id_from_path(path_rel: &str) -> String {
    Path::new(path_rel)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_vault() -> PathBuf {
        let vault =
            std::env::temp_dir().join(format!("agentero-recognize-apply-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&vault).expect("create vault");
        vault
    }

    fn commit_placeholder(vault: &Path, id: &str) -> PaperRecord {
        let dir = vault.join(format!("papers/{id}"));
        std::fs::create_dir_all(&dir).expect("create paper dir");
        std::fs::write(dir.join(format!("{id}.pdf")), b"%PDF-1.4 fake").expect("write pdf");
        std::fs::write(dir.join("NOTES.md"), "# Placeholder\n").expect("write notes");
        let record = PaperRecord::local_pdf(id.to_string(), "Placeholder Title".into())
            .at_path(&format!("papers/{id}"));
        papers::upsert_paper(vault, &record).expect("upsert placeholder")
    }

    fn probe(status: &str, arxiv: Option<&str>, title: Option<&str>) -> PdfIdentProbe {
        PdfIdentProbe {
            file_path: "x.pdf".into(),
            status: status.into(),
            error: None,
            doi: None,
            arxiv_id: arxiv.map(str::to_string),
            title: title.map(str::to_string),
            authors: vec!["A Author".into()],
            year: Some(2017),
            abstract_text: None,
            publication: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            source: "crossref".into(),
            warning: None,
        }
    }

    #[tokio::test]
    async fn renames_placeholder_to_canonical_id() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let index = Arc::new(Mutex::new(WikiIndex::default()));

        let outcome = apply_probe_result(
            None,
            &vault,
            &vault,
            None,
            index,
            "papers/attention-paper",
            &probe("ok", Some("1706.03762"), Some("Attention Is All You Need")),
        )
        .await
        .expect("apply");

        match outcome {
            RecognizeApply::Renamed { from, to } => {
                assert_eq!(from, "papers/attention-paper");
                assert_eq!(to, "papers/1706.03762");
            }
            other => panic!("expected Renamed, got {other:?}"),
        }
        assert!(!vault.join("papers/attention-paper").exists());
        assert!(vault.join("papers/1706.03762/1706.03762.pdf").is_file());
        let row = papers::get_by_path(&vault, "papers/1706.03762")
            .expect("row")
            .expect("exists");
        assert_eq!(row.id, "1706.03762");
        assert_eq!(row.title, "Attention Is All You Need");
        assert_eq!(row.meta_source.as_deref(), Some("recognize"));
        assert!(papers::get_by_path(&vault, "papers/attention-paper")
            .expect("row")
            .is_none());
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn merges_into_existing_canonical_entry() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        // Existing canonical entry without a local PDF.
        let dir = vault.join("papers/1706.03762");
        std::fs::create_dir_all(&dir).expect("canonical dir");
        std::fs::write(dir.join("NOTES.md"), "# Canonical\n").expect("notes");
        let mut meta =
            PaperRecord::local_pdf("1706.03762".into(), "Attention Is All You Need".into());
        meta.arxiv_id = Some("1706.03762".into());
        let canonical = meta.at_path("papers/1706.03762");
        papers::upsert_paper(&vault, &canonical).expect("upsert canonical");

        let index = Arc::new(Mutex::new(WikiIndex::default()));
        let outcome = apply_probe_result(
            None,
            &vault,
            &vault,
            None,
            index,
            "papers/attention-paper",
            &probe("ok", Some("1706.03762"), Some("Attention Is All You Need")),
        )
        .await
        .expect("apply");

        match outcome {
            RecognizeApply::Merged { into } => assert_eq!(into, "papers/1706.03762"),
            other => panic!("expected Merged, got {other:?}"),
        }
        assert!(!vault.join("papers/attention-paper").exists());
        assert!(vault.join("papers/1706.03762/1706.03762.pdf").is_file());
        let _ = std::fs::remove_dir_all(&vault);
    }

    /// Existing canonical entry (no local PDF) the placeholder merges into.
    fn commit_canonical(vault: &Path) -> PathBuf {
        let dir = vault.join("papers/1706.03762");
        std::fs::create_dir_all(&dir).expect("canonical dir");
        std::fs::write(dir.join("NOTES.md"), "# Canonical\n").expect("notes");
        let mut meta =
            PaperRecord::local_pdf("1706.03762".into(), "Attention Is All You Need".into());
        meta.arxiv_id = Some("1706.03762".into());
        papers::upsert_paper(vault, &meta.at_path("papers/1706.03762")).expect("upsert canonical");
        dir
    }

    async fn merge_attention_placeholder(vault: &Path) -> RecognizeApply {
        apply_probe_result(
            None,
            vault,
            vault,
            None,
            Arc::new(Mutex::new(WikiIndex::default())),
            "papers/attention-paper",
            &probe("ok", Some("1706.03762"), Some("Attention Is All You Need")),
        )
        .await
        .expect("apply")
    }

    #[tokio::test]
    async fn merge_keeps_placeholder_attachments() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let placeholder_attachments = vault.join("papers/attention-paper/attachments");
        std::fs::create_dir_all(&placeholder_attachments).expect("attachments dir");
        std::fs::write(
            placeholder_attachments.join("supplement.pdf"),
            b"supplement",
        )
        .expect("write attachment");
        let canonical = commit_canonical(&vault);

        let outcome = merge_attention_placeholder(&vault).await;

        assert!(
            matches!(outcome, RecognizeApply::Merged { .. }),
            "{outcome:?}"
        );
        assert!(!vault.join("papers/attention-paper").exists());
        assert_eq!(
            std::fs::read(canonical.join("attachments/supplement.pdf")).expect("moved attachment"),
            b"supplement"
        );
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn merge_renames_attachment_that_clashes_with_target() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let placeholder_attachments = vault.join("papers/attention-paper/attachments");
        std::fs::create_dir_all(&placeholder_attachments).expect("attachments dir");
        std::fs::write(placeholder_attachments.join("supplement.pdf"), b"incoming")
            .expect("write attachment");
        let canonical = commit_canonical(&vault);
        std::fs::create_dir_all(canonical.join("attachments")).expect("target attachments");
        std::fs::write(canonical.join("attachments/supplement.pdf"), b"existing")
            .expect("write target attachment");

        let outcome = merge_attention_placeholder(&vault).await;

        assert!(
            matches!(outcome, RecognizeApply::Merged { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            std::fs::read(canonical.join("attachments/supplement.pdf")).expect("existing"),
            b"existing"
        );
        assert_eq!(
            std::fs::read(canonical.join("attachments/supplement-2.pdf")).expect("incoming"),
            b"incoming"
        );
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn merge_keeps_placeholder_folder_when_attachment_move_fails() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let placeholder_attachments = vault.join("papers/attention-paper/attachments");
        std::fs::create_dir_all(&placeholder_attachments).expect("attachments dir");
        std::fs::write(
            placeholder_attachments.join("supplement.pdf"),
            b"supplement",
        )
        .expect("write attachment");
        let canonical = commit_canonical(&vault);
        // A file squatting on `attachments` makes every move into it fail.
        std::fs::write(canonical.join("attachments"), b"not a dir").expect("squat");

        let outcome = merge_attention_placeholder(&vault).await;

        assert!(
            matches!(outcome, RecognizeApply::Merged { .. }),
            "{outcome:?}"
        );
        assert!(canonical.join("1706.03762.pdf").is_file());
        assert_eq!(
            std::fs::read(placeholder_attachments.join("supplement.pdf")).expect("kept"),
            b"supplement"
        );
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn merge_moves_user_files_into_target_attachments() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        // Folder ingest adopts in place: whatever else the user kept next to
        // the PDF is still in the placeholder folder.
        let placeholder = vault.join("papers/attention-paper");
        std::fs::write(placeholder.join("data.xlsx"), b"table").expect("write data");
        std::fs::create_dir_all(placeholder.join("code")).expect("code dir");
        std::fs::write(placeholder.join("code/main.py"), b"print(1)").expect("write code");
        let canonical = commit_canonical(&vault);

        let outcome = merge_attention_placeholder(&vault).await;

        assert!(
            matches!(outcome, RecognizeApply::Merged { .. }),
            "{outcome:?}"
        );
        assert!(!placeholder.exists());
        assert_eq!(
            std::fs::read(canonical.join("attachments/data.xlsx")).expect("moved data"),
            b"table"
        );
        assert_eq!(
            std::fs::read(canonical.join("attachments/code/main.py")).expect("moved code"),
            b"print(1)"
        );
        // The placeholder's own shell is not user content.
        assert!(!canonical.join("attachments/NOTES.md").exists());
        assert!(!canonical.join("attachments/metadata.json").exists());
        assert_eq!(
            std::fs::read_to_string(canonical.join("NOTES.md")).expect("target notes"),
            "# Canonical\n"
        );
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn merge_keeps_placeholder_folder_when_user_file_move_fails() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let placeholder = vault.join("papers/attention-paper");
        std::fs::write(placeholder.join("data.xlsx"), b"table").expect("write data");
        let canonical = commit_canonical(&vault);
        // A file squatting on `attachments` makes every move into it fail.
        std::fs::write(canonical.join("attachments"), b"not a dir").expect("squat");

        let outcome = merge_attention_placeholder(&vault).await;

        assert!(
            matches!(outcome, RecognizeApply::Merged { .. }),
            "{outcome:?}"
        );
        assert!(canonical.join("1706.03762.pdf").is_file());
        assert_eq!(
            std::fs::read(placeholder.join("data.xlsx")).expect("kept"),
            b"table"
        );
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn title_only_updates_metadata_in_place() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let index = Arc::new(Mutex::new(WikiIndex::default()));

        let outcome = apply_probe_result(
            None,
            &vault,
            &vault,
            None,
            index,
            "papers/attention-paper",
            &probe("title", None, Some("Recognized Title")),
        )
        .await
        .expect("apply");

        assert!(matches!(outcome, RecognizeApply::MetaUpdated));
        assert!(vault
            .join("papers/attention-paper/attention-paper.pdf")
            .is_file());
        let row = papers::get_by_path(&vault, "papers/attention-paper")
            .expect("row")
            .expect("exists");
        assert_eq!(row.title, "Recognized Title");
        assert_eq!(row.meta_source.as_deref(), Some("recognize"));
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn skips_when_user_edited_metadata_meanwhile() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let mut row = papers::get_by_path(&vault, "papers/attention-paper")
            .expect("row")
            .expect("exists");
        row.meta_source = Some("manual".into());
        papers::upsert_paper(&vault, &row).expect("mark manual");

        let index = Arc::new(Mutex::new(WikiIndex::default()));
        let outcome = apply_probe_result(
            None,
            &vault,
            &vault,
            None,
            index,
            "papers/attention-paper",
            &probe("ok", Some("1706.03762"), Some("Attention Is All You Need")),
        )
        .await
        .expect("apply");

        assert!(matches!(outcome, RecognizeApply::Skipped("user-edited")));
        assert!(vault.join("papers/attention-paper").exists());
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[tokio::test]
    async fn no_match_marks_unresolved() {
        let vault = temp_vault();
        commit_placeholder(&vault, "attention-paper");
        let index = Arc::new(Mutex::new(WikiIndex::default()));

        let outcome = apply_probe_result(
            None,
            &vault,
            &vault,
            None,
            index,
            "papers/attention-paper",
            &probe("no-match", None, None),
        )
        .await
        .expect("apply");

        assert!(matches!(outcome, RecognizeApply::MetaUpdated));
        let row = papers::get_by_path(&vault, "papers/attention-paper")
            .expect("row")
            .expect("exists");
        assert_eq!(row.meta_source.as_deref(), Some("local-unresolved"));
        let _ = std::fs::remove_dir_all(&vault);
    }
}
