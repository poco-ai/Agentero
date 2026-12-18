//! Per-paper reading progress: how far the reader got in a paper's PDF and
//! whether they marked it finished.
//!
//! A side table on purpose. Recording a page turn happens every few seconds
//! while someone reads, and the `papers` row is what orders the library and
//! drives the metadata sidecar — writing there would reshuffle the library
//! and rewrite files on every page. `pdf_page_counts` set the same precedent.

use super::schema::with_catalog;
use crate::error::AppError;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

/// What the catalog knows about one paper's reading.
#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgress {
    /// 1-based page the reader is on; 0 when the PDF was never opened.
    pub current_page: i64,
    /// Furthest page reached — scrolling back must not lose progress.
    pub furthest_page: i64,
    /// Pages in the PDF as the reader's viewer counted them; 0 when unknown.
    pub page_count: i64,
    /// The reader marked the paper finished (always a deliberate act).
    pub finished: bool,
    pub updated_at: String,
}

const SELECT_COLUMNS: &str = "current_page, furthest_page, page_count, finished, updated_at";

fn progress_from(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<ReadingProgress> {
    Ok(ReadingProgress {
        current_page: row.get(offset)?,
        furthest_page: row.get(offset + 1)?,
        page_count: row.get(offset + 2)?,
        finished: row.get::<_, i64>(offset + 3)? != 0,
        updated_at: row.get(offset + 4)?,
    })
}

/// Reading progress for every paper that has one, keyed by vault-relative path.
pub fn list_reading_progress(
    vault_root: &Path,
) -> Result<HashMap<String, ReadingProgress>, AppError> {
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT path, {SELECT_COLUMNS} FROM paper_reading_progress"
            ))
            .map_err(AppError::from)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, progress_from(row, 1)?))
            })
            .map_err(AppError::from)?
            .collect::<Result<HashMap<_, _>, _>>()
            .map_err(AppError::from)?;
        Ok(rows)
    })
}

/// Reading progress for one paper, `None` when it was never read.
pub fn get_reading_progress(
    vault_root: &Path,
    path: &str,
) -> Result<Option<ReadingProgress>, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    with_catalog(vault_root, |conn| {
        conn.query_row(
            &format!("SELECT {SELECT_COLUMNS} FROM paper_reading_progress WHERE path = ?1"),
            params![path],
            |row| progress_from(row, 0),
        )
        .optional()
        .map_err(AppError::from)
    })
}

/// Record where the reader is now. The furthest page only ever grows, the
/// page count only ever corrects upward, and `finished` is never touched:
/// marking a paper finished is the reader's decision, not the viewer's.
pub fn record_reading_progress(
    vault_root: &Path,
    path: &str,
    current_page: i64,
    page_count: i64,
) -> Result<ReadingProgress, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Err(AppError::message("paper path is required"));
    }
    let page_count = page_count.max(0);
    let current_page = current_page.max(0);
    let current_page = if page_count > 0 {
        current_page.min(page_count)
    } else {
        current_page
    };
    let now = crate::time::now_rfc3339_millis();
    with_catalog(vault_root, |conn| {
        conn.execute(
            "INSERT INTO paper_reading_progress \
               (path, current_page, furthest_page, page_count, finished, updated_at) \
             VALUES (?1, ?2, ?2, ?3, 0, ?4) \
             ON CONFLICT(path) DO UPDATE SET \
               current_page = excluded.current_page, \
               furthest_page = MAX(paper_reading_progress.furthest_page, excluded.current_page), \
               page_count = MAX(paper_reading_progress.page_count, excluded.page_count), \
               updated_at = excluded.updated_at",
            params![path, current_page, page_count, now],
        )
        .map_err(AppError::from)?;
        read_back(conn, &path)
    })
}

/// Mark a paper finished (or back to unfinished). Progress pages are kept.
pub fn set_reading_finished(
    vault_root: &Path,
    path: &str,
    finished: bool,
) -> Result<ReadingProgress, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Err(AppError::message("paper path is required"));
    }
    let now = crate::time::now_rfc3339_millis();
    with_catalog(vault_root, |conn| {
        conn.execute(
            "INSERT INTO paper_reading_progress \
               (path, current_page, furthest_page, page_count, finished, updated_at) \
             VALUES (?1, 0, 0, 0, ?2, ?3) \
             ON CONFLICT(path) DO UPDATE SET \
               finished = excluded.finished, \
               updated_at = excluded.updated_at",
            params![path, finished as i64, now],
        )
        .map_err(AppError::from)?;
        read_back(conn, &path)
    })
}

fn read_back(conn: &Connection, path: &str) -> Result<ReadingProgress, AppError> {
    conn.query_row(
        &format!("SELECT {SELECT_COLUMNS} FROM paper_reading_progress WHERE path = ?1"),
        params![path],
        |row| progress_from(row, 0),
    )
    .optional()
    .map_err(AppError::from)?
    .ok_or_else(|| AppError::message("reading progress row vanished"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("temp dir");
        super::super::ensure_catalog(dir.path()).expect("ensure catalog");
        dir
    }

    #[test]
    fn progress_only_moves_forward() {
        let dir = vault();
        let root = dir.path();

        let first = record_reading_progress(root, "papers/a", 12, 40).expect("record");
        assert_eq!(first.current_page, 12);
        assert_eq!(first.furthest_page, 12);
        assert_eq!(first.page_count, 40);
        assert!(!first.finished);

        // Scrolling back keeps the furthest page; a later page advances it.
        let back = record_reading_progress(root, "papers/a", 3, 40).expect("record");
        assert_eq!(back.current_page, 3);
        assert_eq!(back.furthest_page, 12);
        let forward = record_reading_progress(root, "papers/a", 30, 40).expect("record");
        assert_eq!(forward.furthest_page, 30);

        // A page beyond the document is clamped, not stored.
        let clamped = record_reading_progress(root, "papers/a", 99, 40).expect("record");
        assert_eq!(clamped.current_page, 40);
    }

    #[test]
    fn finished_is_kept_when_the_reader_turns_a_page() {
        let dir = vault();
        let root = dir.path();

        record_reading_progress(root, "papers/a", 5, 20).expect("record");
        let finished = set_reading_finished(root, "papers/a", true).expect("finish");
        assert!(finished.finished);
        // Progress survives the manual mark.
        assert_eq!(finished.furthest_page, 5);

        let turned = record_reading_progress(root, "papers/a", 6, 20).expect("record");
        assert!(
            turned.finished,
            "a page turn must not clear the reader's mark"
        );
        assert_eq!(turned.furthest_page, 6);

        let unread = set_reading_finished(root, "papers/a", false).expect("unfinish");
        assert!(!unread.finished);
        assert_eq!(unread.furthest_page, 6, "unfinishing keeps the pages read");
    }

    #[test]
    fn marking_finished_works_without_any_reading() {
        let dir = vault();
        let root = dir.path();

        let marked = set_reading_finished(root, "papers/b", true).expect("finish");
        assert!(marked.finished);
        assert_eq!(marked.current_page, 0);
        assert_eq!(marked.page_count, 0);

        let all = list_reading_progress(root).expect("list");
        assert_eq!(all.len(), 1);
        assert!(all.contains_key("papers/b"));
        assert!(get_reading_progress(root, "papers/b")
            .expect("get")
            .is_some());
        assert!(get_reading_progress(root, "papers/missing")
            .expect("get")
            .is_none());
    }
}
