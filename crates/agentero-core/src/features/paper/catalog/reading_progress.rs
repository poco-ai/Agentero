//! Per-paper reading progress: how far the reader got in a paper's PDF and
//! whether they marked it finished.
//!
//! A side table on purpose. Recording a page turn happens every few seconds
//! while someone reads, and the `papers` row is what orders the library and
//! drives the metadata sidecar — writing there would reshuffle the library
//! and rewrite files on every page. `pdf_page_counts` set the same precedent.

use super::schema::{with_catalog, with_catalog_readonly};
use crate::error::AppError;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

/// What the catalog knows about one paper's reading.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgress {
    /// 1-based page the reader is on; 0 when the PDF was never opened.
    pub current_page: i64,
    /// Furthest page reached — scrolling back must not lose progress.
    pub furthest_page: i64,
    /// Pages in the PDF as the reader's viewer counted them; 0 when unknown.
    pub page_count: i64,
    /// The catalog's `papers.is_read` mark, not a separate progress field.
    pub finished: bool,
    pub updated_at: String,
}

const SELECT_COLUMNS: &str =
    "r.current_page, r.furthest_page, r.page_count, COALESCE(p.is_read, 0), r.updated_at";
const JOINED_PROGRESS: &str =
    "paper_reading_progress AS r LEFT JOIN papers AS p ON p.path = r.path";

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
    with_catalog_readonly(vault_root, |conn| {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT r.path, {SELECT_COLUMNS} FROM {JOINED_PROGRESS}"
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
    with_catalog_readonly(vault_root, |conn| get_conn(conn, &path))
}

pub(super) fn get_conn(conn: &Connection, path: &str) -> Result<Option<ReadingProgress>, AppError> {
    conn.query_row(
        &format!("SELECT {SELECT_COLUMNS} FROM {JOINED_PROGRESS} WHERE r.path = ?1"),
        [path],
        |row| progress_from(row, 0),
    )
    .optional()
    .map_err(AppError::from)
}

/// Record where the reader is now. The furthest page only ever grows, the
/// page count only ever corrects upward. The viewer never writes `papers`.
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
               (path, current_page, furthest_page, page_count, updated_at) \
             VALUES (?1, ?2, ?2, ?3, ?4) \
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

fn read_back(conn: &Connection, path: &str) -> Result<ReadingProgress, AppError> {
    get_conn(conn, path)?.ok_or_else(|| AppError::message("reading progress row vanished"))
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
        seed_paper(root, "papers/a");
        super::super::papers::set_is_read(root, "papers/a", true).expect("finish");
        let finished = get_reading_progress(root, "papers/a").unwrap().unwrap();
        assert!(finished.finished);
        // Progress survives the manual mark.
        assert_eq!(finished.furthest_page, 5);

        let turned = record_reading_progress(root, "papers/a", 6, 20).expect("record");
        assert!(
            turned.finished,
            "a page turn must not clear the reader's mark"
        );
        assert_eq!(turned.furthest_page, 6);

        super::super::papers::set_is_read(root, "papers/a", false).expect("unfinish");
        let unread = get_reading_progress(root, "papers/a").unwrap().unwrap();
        assert!(!unread.finished);
        assert_eq!(unread.furthest_page, 6, "unfinishing keeps the pages read");
    }

    #[test]
    fn marking_finished_works_without_any_reading() {
        let dir = vault();
        let root = dir.path();

        seed_paper(root, "papers/b");
        let marked = super::super::papers::set_is_read(root, "papers/b", true).expect("finish");
        assert!(marked.is_read);
        assert!(list_reading_progress(root).unwrap().is_empty());
        assert!(get_reading_progress(root, "papers/b")
            .expect("get")
            .is_none());
    }

    fn seed_paper(root: &Path, path: &str) {
        with_catalog(root, |conn| {
            conn.execute(
                "INSERT INTO papers(path,id,type,title,added_at,updated_at)
                 VALUES (?1,?1,'article','Test','','')",
                [path],
            )?;
            Ok(())
        })
        .unwrap();
    }
}
