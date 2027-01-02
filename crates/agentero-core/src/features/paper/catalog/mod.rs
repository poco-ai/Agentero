//! Vault paper catalog: `.agentero/catalog.sqlite`.
//!
//! Authoritative store for paper set + structured metadata.

pub mod add_paper;
pub mod copy_paper;
pub mod layout_status;
pub mod move_paper;
pub mod papers;
pub mod properties;
pub mod query;
pub mod reading_progress;
mod schema;
pub mod sidecar;
mod transfer;

pub use crate::features::paper::capabilities::{
    find_local_pdf, has_local_pdf, has_local_tex, has_paper_md, probe_paper_caps, CapsCache,
    PaperCaps,
};
pub use layout_status::{
    clear_layout_status, get_layout_status, set_layout_status, StoredLayoutStatus,
};
pub use reading_progress::{
    get_reading_progress, list_reading_progress, record_reading_progress, ReadingProgress,
};
pub use schema::{
    catalog_db_path, ensure_catalog, evict_catalog_conn, schema_version, with_catalog,
    with_catalog_readonly, SCHEMA_VERSION,
};

use crate::error::AppError;
use crate::fs::{normalize_rel, sanitize_vault_rel};
use std::path::Path;

/// Validate a move under `papers/` without mutating the filesystem or catalog.
pub fn plan_paper_move_under(
    vault: &Path,
    from_rel: &str,
    dest_parent_rel: &str,
) -> Result<(String, String), AppError> {
    let from = sanitize_vault_rel(from_rel).map_err(AppError::message)?;
    let dest_norm = normalize_rel(dest_parent_rel);
    let dest_parent = if dest_norm.is_empty() {
        "papers".to_string()
    } else {
        sanitize_vault_rel(&dest_norm).map_err(AppError::message)?
    };
    if from == "papers" {
        return Err(AppError::message("cannot move this path"));
    }
    if dest_parent != "papers" && !dest_parent.starts_with("papers/") {
        return Err(AppError::message("destination must be under papers/"));
    }
    // Reject moving a folder into itself or its own descendant.
    if dest_parent == from || dest_parent.starts_with(&format!("{from}/")) {
        return Err(AppError::message("cannot move a folder into itself"));
    }
    let base = from.rsplit('/').next().unwrap_or(from.as_str()).to_string();
    let new_rel = format!("{dest_parent}/{base}");
    if new_rel == from {
        return Ok((from.clone(), from));
    }
    let from_abs = vault.join(&from);
    if !from_abs.exists() {
        return Err(AppError::message("source path does not exist"));
    }
    let new_abs = vault.join(&new_rel);
    if new_abs.exists() {
        return Err(AppError::message("target already exists"));
    }
    Ok((from, new_rel))
}

/// Validate a copy under `papers/` without mutating the filesystem or catalog.
///
/// Same destination rules as a move, but the source must be a real paper/org
/// folder below `papers/` and an existing target is always an error (a copy
/// never overwrites).
pub fn plan_paper_copy_under(
    vault: &Path,
    from_rel: &str,
    dest_parent_rel: &str,
) -> Result<(String, String), AppError> {
    let from = sanitize_vault_rel(from_rel).map_err(AppError::message)?;
    let dest_norm = normalize_rel(dest_parent_rel);
    let dest_parent = if dest_norm.is_empty() {
        "papers".to_string()
    } else {
        sanitize_vault_rel(&dest_norm).map_err(AppError::message)?
    };
    if from.is_empty() || from == "papers" {
        return Err(AppError::message("cannot copy this path"));
    }
    if !from.starts_with("papers/") {
        return Err(AppError::message("source must be under papers/"));
    }
    if dest_parent != "papers" && !dest_parent.starts_with("papers/") {
        return Err(AppError::message("destination must be under papers/"));
    }
    // Reject copying a folder into itself or its own descendant.
    if dest_parent == from || dest_parent.starts_with(&format!("{from}/")) {
        return Err(AppError::message("cannot copy a folder into itself"));
    }
    let base = from.rsplit('/').next().unwrap_or(from.as_str()).to_string();
    let new_rel = format!("{dest_parent}/{base}");
    let from_abs = vault.join(&from);
    if !from_abs.is_dir() {
        return Err(AppError::message("source path does not exist"));
    }
    if new_rel == from || vault.join(&new_rel).exists() {
        return Err(AppError::message("target already exists"));
    }
    Ok((from, new_rel))
}

/// Related on-disk paths for one paper, in reading order: paper folder,/// NOTES.md, PAPER.md, marks/, the local PDF, and source/ when TeX exists.
///
/// Shared by CLI `paper paths` and MCP `paper_paths`; never reads file bodies.
pub fn paper_related_paths(vault: &Path, paper_rel: &str) -> Result<Vec<String>, AppError> {
    let paper = sanitize_vault_rel(paper_rel).map_err(AppError::message)?;
    if paper.is_empty() {
        return Err(AppError::message("paper path is required"));
    }
    let dir = vault.join(&paper);
    if !dir.is_dir() {
        return Err(AppError::message(format!(
            "paper folder not found: {paper}"
        )));
    }
    let mut paths = vec![paper.clone()];
    for name in ["NOTES.md", "PAPER.md"] {
        let rel = format!("{paper}/{name}");
        if vault.join(&rel).is_file() {
            paths.push(rel);
        }
    }
    if dir.join("marks").is_dir() {
        paths.push(format!("{paper}/marks"));
    }
    if let Some(pdf) = find_local_pdf(&dir) {
        if let Ok(rel) = pdf.strip_prefix(vault) {
            paths.push(
                rel.to_string_lossy()
                    .replace('\\', "/")
                    .trim_start_matches('/')
                    .to_string(),
            );
        }
    }
    if has_local_tex(&dir) && dir.join("source").is_dir() {
        paths.push(format!("{paper}/source"));
    }
    Ok(paths)
}

/// Move an item under a new `papers/` parent on disk and rewrite matching
/// catalog path prefixes and incoming links. Uses a fresh Wiki index with no
/// in-process dirty editors. Never overwrites; rejects escapes and moving a
/// folder into itself or its own descendant. Idempotent: returns the
/// unchanged path when the item is already in the destination folder.
pub fn move_paper_under(
    vault: &Path,
    from_rel: &str,
    dest_parent_rel: &str,
) -> Result<String, AppError> {
    let mut index = crate::features::vault::rename::WikiIndex::default();
    move_paper::move_with_index(vault, from_rel, dest_parent_rel, &[], &mut index)
        .map(|result| result.new_rel)
}

/// Move a paper folder from one vault to another.
///
/// The source paper is removed from `from_vault` catalog and inserted into
/// `to_vault` catalog with its new path. The paper directory (PDF, source,
/// marks, attachments, assets) is moved on disk. Returns the new vault-relative
/// path inside `to_vault`.
///
/// Errors if either vault is not initialized, the paper is missing, the
/// destination already exists, or the destination vault already has a paper
/// with the same id.
pub fn migrate_paper_between_vaults(
    from_vault: &Path,
    from_rel: &str,
    to_vault: &Path,
    to_parent_rel: &str,
    preview: bool,
) -> Result<String, AppError> {
    if !catalog_db_path(from_vault).is_file() {
        return Err(AppError::message(format!(
            "source is not a vault: {}",
            from_vault.display()
        )));
    }
    if !catalog_db_path(to_vault).is_file() {
        return Err(AppError::message(format!(
            "destination is not a vault: {}",
            to_vault.display()
        )));
    }
    if from_vault.canonicalize()? == to_vault.canonicalize()? {
        return Err(AppError::message(
            "source and destination vault are the same; use move_paper_under instead",
        ));
    }

    let from = sanitize_vault_rel(from_rel).map_err(AppError::message)?;
    if !from.starts_with("papers/") {
        return Err(AppError::message("source must be under papers/"));
    }

    let to_parent = {
        let dest_norm = normalize_rel(to_parent_rel);
        let dest_parent = if dest_norm.is_empty() {
            "papers".to_string()
        } else {
            sanitize_vault_rel(&dest_norm).map_err(AppError::message)?
        };
        if dest_parent != "papers" && !dest_parent.starts_with("papers/") {
            return Err(AppError::message("destination must be under papers/"));
        }
        dest_parent
    };

    let base = from.rsplit('/').next().unwrap_or(&from);
    let to = format!("{to_parent}/{base}");
    let from_abs = from_vault.join(&from);
    let to_abs = to_vault.join(&to);
    if !from_abs.is_dir() {
        return Err(AppError::domain(
            "source_not_found",
            "Source paper folder not found",
        ));
    }
    if to_abs.exists() {
        return Err(AppError::domain(
            "already_exists",
            format!("Target already exists: {to}"),
        ));
    }

    // Invalidate pending writers before acquiring either catalog transaction.
    let _moving = (!preview).then(|| crate::features::paper::publication::moving(&from_abs));
    // Stage both catalog changes on one connection. A failed constraint or preview
    // leaves both catalogs and the filesystem intact. Copy every catalog column,
    // including internal flags that are deliberately absent from PaperRecord.
    let conn = if preview {
        rusqlite::Connection::open_with_flags(
            catalog_db_path(to_vault),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?
    } else {
        drop(ensure_catalog(from_vault)?);
        ensure_catalog(to_vault)?
    };
    conn.execute(
        "ATTACH DATABASE ?1 AS origin",
        [catalog_db_path(from_vault).to_string_lossy().as_ref()],
    )?;
    // Only this short-lived transfer connection needs durable, independent
    // commits. In WAL mode a single ATTACH commit cannot make both files atomic.
    if !preview {
        conn.execute_batch("PRAGMA main.synchronous=FULL; PRAGMA origin.synchronous=FULL;")?;
    }
    let behavior = if preview {
        rusqlite::TransactionBehavior::Deferred
    } else {
        rusqlite::TransactionBehavior::Immediate
    };
    let tx = rusqlite::Transaction::new_unchecked(&conn, behavior)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM origin.papers WHERE path=?1 OR instr(path, ?1 || '/') = 1)",
        rusqlite::params![from],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(AppError::domain(
            "source_not_found",
            format!("Paper not found: {from}"),
        ));
    }
    tx.execute("CREATE TEMP TABLE transfer_rows AS SELECT * FROM origin.papers WHERE path=?1 OR instr(path, ?1 || '/') = 1",rusqlite::params![from])?;
    let duplicate: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM transfer_rows INNER JOIN main.papers USING(id))",
        [],
        |r| r.get(0),
    )?;
    if duplicate {
        return Err(AppError::domain(
            "already_exists",
            "Destination already contains a paper with the same ID",
        ));
    }
    tx.execute(
        "UPDATE transfer_rows SET path=?2 || substr(path,length(?1)+1), updated_at=?3",
        rusqlite::params![from, to, crate::time::now_rfc3339_millis()],
    )?;
    let taken: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM transfer_rows WHERE path IN (SELECT path FROM main.papers)
            OR path IN (SELECT path FROM main.pdf_page_counts)
            OR path IN (SELECT path FROM main.paper_reading_progress))",
        [],
        |r| r.get(0),
    )?;
    if taken {
        return Err(AppError::domain(
            "already_exists",
            "Destination contains an existing catalog path",
        ));
    }
    if preview {
        return Ok(to);
    }
    // Source and destination are migrated to the same schema by ensure_catalog.
    tx.execute("INSERT INTO main.papers SELECT * FROM transfer_rows", [])?;
    tx.execute(
        "INSERT INTO main.pdf_page_counts(path,page_count)
         SELECT ?2 || substr(path,length(?1)+1),page_count FROM origin.pdf_page_counts
         WHERE path IN (SELECT path FROM origin.papers WHERE path=?1 OR instr(path, ?1 || '/') = 1)",
        rusqlite::params![from,to],
    )?;
    tx.execute(
        "INSERT INTO main.paper_reading_progress(path,current_page,furthest_page,page_count,updated_at)
         SELECT ?2 || substr(path,length(?1)+1),current_page,furthest_page,page_count,updated_at
         FROM origin.paper_reading_progress WHERE path IN
         (SELECT path FROM origin.papers WHERE path=?1 OR instr(path, ?1 || '/') = 1)",
        rusqlite::params![from,to],
    )?;
    transfer::finish(tx, &conn, from_vault, &from, to_vault, &to)?;
    sidecar::retry_pending(to_vault, &conn, None);
    Ok(to)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn related_paths_follow_assets_on_disk() {
        let root = tempfile::tempdir().unwrap();
        let paper = root.path().join("papers/demo");
        fs::create_dir_all(paper.join("marks")).unwrap();
        fs::create_dir_all(paper.join("source")).unwrap();
        fs::write(paper.join("NOTES.md"), "# n\n").unwrap();
        fs::write(paper.join("PAPER.md"), "# p\n").unwrap();
        fs::write(paper.join("paper.pdf"), "%PDF").unwrap();
        fs::write(
            paper.join("source/main.tex"),
            "\\documentclass{article}\\begin{document}\\section{A}\\end{document}",
        )
        .unwrap();

        assert_eq!(
            paper_related_paths(root.path(), "papers/demo").unwrap(),
            vec![
                "papers/demo",
                "papers/demo/NOTES.md",
                "papers/demo/PAPER.md",
                "papers/demo/marks",
                "papers/demo/paper.pdf",
                "papers/demo/source",
            ]
        );
        assert!(paper_related_paths(root.path(), "papers/missing").is_err());
    }
}
