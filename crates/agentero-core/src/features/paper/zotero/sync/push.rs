//! Offline write-back: NOTES.md → Agentero-marked Zotero child note.
//!
//! Safety contract:
//! - Requires Zotero to be closed (write-lock probe via `BEGIN IMMEDIATE`).
//! - Mandatory timestamped backup of `zotero.sqlite` (+wal/shm) before any
//!   write; only the newest few backups are kept.
//! - Only creates/replaces Agentero-marked child notes (marker carries the
//!   paper id) and repairs their item keys; user-written notes are never
//!   touched.
//! - One transaction for the whole pass; any failure rolls everything back.
//!
//! Cloud sync contract: Zotero's `getUnsynced()` selects rows with
//! `items.synced = 0` (`syncQueue` is for unresolved remote changes, not an
//! outbound upload queue). Creating, updating, or trashing a note sets
//! `synced = 0` while preserving `version`; backfilling a missing local
//! `itemNotes.title` leaves `synced` untouched.

use crate::error::AppError;
use crate::features::paper::zotero::codec;
use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};

/// Keep at most this many Agentero backups of zotero.sqlite.
const MAX_BACKUPS: usize = 5;

/// One paper whose NOTES.md should be pushed (selected from the pre-pull
/// catalog snapshot; pull advances watermarks during the same run).
#[derive(Debug, Clone)]
pub struct PushCandidate {
    pub zotero_item_id: i64,
    /// Agentero paper id embedded in the sync marker.
    pub paper_id: String,
    /// Vault-relative paper path (for NOTES.md + error reporting).
    pub path: String,
}

#[derive(Debug, Default)]
pub struct PushReport {
    pub pushed: usize,
    pub keys_repaired: usize,
    pub backup_path: Option<String>,
}

/// Push vault notes into Zotero. See module docs for the safety contract.
///
/// Callers decide whether there is work: a pass with no candidates still
/// repairs keys left behind by earlier builds.
pub fn push_notes(
    vault: &Path,
    zotero_dir: &Path,
    candidates: &[PushCandidate],
    progress: impl Fn(usize, usize),
) -> Result<PushReport, AppError> {
    let db_path = zotero_dir.join("zotero.sqlite");
    if !db_path.is_file() {
        return Err(AppError::message(
            "zotero.sqlite not found in the selected folder",
        ));
    }

    // Write-lock probe: fails with SQLITE_BUSY while Zotero is running.
    let conn = Connection::open(&db_path)
        .map_err(|e| AppError::message(format!("open zotero.sqlite for writing: {e}")))?;
    conn.execute_batch("BEGIN IMMEDIATE; ROLLBACK;")
        .map_err(|e| {
            AppError::message(format!(
                "zotero.sqlite is locked — close Zotero and retry: {e}"
            ))
        })?;

    // Mandatory backup before touching anything.
    let backup = backup_zotero_db(zotero_dir)?;

    let total = candidates.len();
    let res = crate::sqlite::write_tx(&conn, |tx| {
        let keys_repaired = repair_marked_note_keys(tx)?;
        let mut failures: Vec<String> = Vec::new();
        let mut pushed = 0usize;
        for (idx, cand) in candidates.iter().enumerate() {
            progress(idx, total);
            let notes_md =
                fs::read_to_string(vault.join(&cand.path).join("NOTES.md")).unwrap_or_default();
            if notes_md.trim().is_empty() {
                continue;
            }
            // Clean + drop blocks that already exist as the parent's own Zotero
            // notes (pull copied them into NOTES.md; mirroring them back would
            // show the same text twice).
            let existing = match existing_note_texts(tx, cand.zotero_item_id) {
                Ok(v) => v,
                Err(e) => {
                    failures.push(format!("{}: {e}", cand.path));
                    continue;
                }
            };
            let cleaned = codec::clean_note_markdown_dedup(&notes_md, &existing);
            if cleaned.trim().is_empty() {
                // Truly nothing to mirror — leave Zotero untouched.
                continue;
            }
            // Shell-only notes (title + abstract, no reading notes yet) are not
            // worth mirroring. Only when the shell shape is actually detected is
            // it safe to reclaim a stale marked note.
            let beyond_shell = codec::strip_shell(&cleaned);
            if beyond_shell != cleaned && beyond_shell.trim().is_empty() {
                if let Err(e) = trash_marked_note(tx, cand.zotero_item_id, &cand.paper_id) {
                    failures.push(format!("{}: {e}", cand.path));
                }
                continue;
            }
            let html = codec::wrap_sync_html(&cand.paper_id, &codec::markdown_to_html(&cleaned));
            match upsert_marked_note(tx, cand.zotero_item_id, &cand.paper_id, &html) {
                Ok(true) => pushed += 1,
                Ok(false) => {}
                Err(e) => failures.push(format!("{}: {e}", cand.path)),
            }
        }

        if !failures.is_empty() {
            return Err(AppError::message(format!(
                "push rolled back (backup at {}): {}",
                backup.display(),
                failures.join("; ")
            )));
        }
        Ok((pushed, keys_repaired))
    });
    progress(total, total);
    let (pushed, keys_repaired) = res?;
    Ok(PushReport {
        pushed,
        keys_repaired,
        backup_path: Some(backup.to_string_lossy().to_string()),
    })
}

struct OwnedNote {
    item_id: i64,
    html: String,
    title: Option<String>,
}

fn parent_library_id(tx: &Connection, parent_item_id: i64) -> Result<i64, AppError> {
    tx.query_row(
        "SELECT libraryID FROM items WHERE itemID = ?1",
        params![parent_item_id],
        |r| r.get(0),
    )
    .map_err(|_| AppError::message(format!("Zotero parent item {parent_item_id} not found")))
}

/// Active Agentero-owned child notes for `paper_id` under `parent_item_id` in
/// the parent's library. User notes quoting a sync marker are excluded by
/// `codec::sync_note_paper_id`.
fn find_owned_notes(
    tx: &Connection,
    parent_item_id: i64,
    library_id: i64,
    paper_id: &str,
) -> Result<Vec<OwnedNote>, AppError> {
    let mut stmt = tx
        .prepare(
            "SELECT n.itemID, n.note, n.title
             FROM itemNotes n
             JOIN items i ON i.itemID = n.itemID
             JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
             WHERE n.parentItemID = ?1
               AND i.libraryID = ?2
               AND t.typeName = 'note'
               AND n.itemID NOT IN (SELECT itemID FROM deletedItems)
               AND instr(n.note, ?3) > 0
             ORDER BY n.itemID",
        )
        .map_err(|e| AppError::message(format!("prepare note lookup: {e}")))?;
    let rows = stmt
        .query_map(
            params![parent_item_id, library_id, codec::SYNC_SIGNATURE],
            |r| {
                Ok(OwnedNote {
                    item_id: r.get(0)?,
                    html: r.get(1)?,
                    title: r.get(2)?,
                })
            },
        )
        .map_err(|e| AppError::message(format!("lookup existing notes: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::message(format!("read existing notes: {e}")))?;
    Ok(rows
        .into_iter()
        .filter(|n| codec::sync_note_paper_id(&n.html) == Some(paper_id))
        .collect())
}

/// Move a note into Zotero's trash and mark it unsynced so cloud sync
/// propagates the deletion.
fn trash_note_item(tx: &Connection, item_id: i64) -> Result<(), AppError> {
    tx.execute(
        "INSERT OR IGNORE INTO deletedItems (itemID) VALUES (?1)",
        params![item_id],
    )
    .map_err(|e| AppError::message(format!("trash note {item_id}: {e}")))?;
    tx.execute(
        "UPDATE items SET dateModified = CURRENT_TIMESTAMP,
                          clientDateModified = CURRENT_TIMESTAMP,
                          synced = 0
         WHERE itemID = ?1",
        params![item_id],
    )
    .map_err(|e| AppError::message(format!("mark trashed note {item_id} unsynced: {e}")))?;
    Ok(())
}

/// Create or replace this parent item's Agentero-owned child note.
///
/// Returns `true` when a note was inserted or its body changed. When several
/// owned matches exist (damage from earlier versions), the first is kept and
/// the rest are moved to Zotero's trash. Identical content leaves `synced`
/// untouched and only backfills a missing local display title.
fn upsert_marked_note(
    tx: &Connection,
    parent_item_id: i64,
    paper_id: &str,
    html: &str,
) -> Result<bool, AppError> {
    let library_id = parent_library_id(tx, parent_item_id)?;
    let existing = find_owned_notes(tx, parent_item_id, library_id, paper_id)?;
    let title = codec::note_title(html);

    if let Some(keep) = existing.first() {
        for dup in &existing[1..] {
            trash_note_item(tx, dup.item_id)?;
        }
        if keep.html == html {
            // Display title is local metadata; backfilling it alone must not
            // dirty an already-synced item or touch its parent.
            if keep.title.as_deref().is_none_or(str::is_empty) && !title.is_empty() {
                tx.execute(
                    "UPDATE itemNotes SET title = ?2 WHERE itemID = ?1",
                    params![keep.item_id, title],
                )
                .map_err(|e| {
                    AppError::message(format!("backfill note title {}: {e}", keep.item_id))
                })?;
            }
            return Ok(false);
        }
        tx.execute(
            "UPDATE itemNotes SET note = ?2, title = ?3 WHERE itemID = ?1",
            params![keep.item_id, html, title],
        )
        .map_err(|e| AppError::message(format!("update note {}: {e}", keep.item_id)))?;
        tx.execute(
            "UPDATE items SET dateModified = CURRENT_TIMESTAMP,
                              clientDateModified = CURRENT_TIMESTAMP,
                              synced = 0
             WHERE itemID = ?1",
            params![keep.item_id],
        )
        .map_err(|e| AppError::message(format!("touch note item {}: {e}", keep.item_id)))?;
    } else {
        let note_type_id: i64 = tx
            .query_row(
                "SELECT itemTypeID FROM itemTypes WHERE typeName = 'note'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| AppError::message(format!("note itemType missing: {e}")))?;
        let key = allocate_key(tx, library_id, None)?;
        tx.execute(
            "INSERT INTO items (itemTypeID, libraryID, key, dateAdded, dateModified, clientDateModified, synced)
             VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)",
            params![note_type_id, library_id, key],
        )
        .map_err(|e| AppError::message(format!("insert note item: {e}")))?;
        let note_id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO itemNotes (itemID, parentItemID, note, title) VALUES (?1, ?2, ?3, ?4)",
            params![note_id, parent_item_id, html, title],
        )
        .map_err(|e| AppError::message(format!("insert itemNotes row: {e}")))?;
    }

    // Touch the parent so Zotero's item list shows an updated timestamp.
    tx.execute(
        "UPDATE items SET dateModified = CURRENT_TIMESTAMP,
                          clientDateModified = CURRENT_TIMESTAMP
         WHERE itemID = ?1",
        params![parent_item_id],
    )
    .map_err(|e| AppError::message(format!("touch parent item {parent_item_id}: {e}")))?;
    Ok(true)
}

/// Normalized plain-text of this parent's non-Agentero child notes. Blocks
/// matching one of these are skipped by the push (they already show as their
/// own note under the item).
fn existing_note_texts(tx: &Connection, parent_item_id: i64) -> Result<Vec<String>, AppError> {
    let mut stmt = tx
        .prepare(
            "SELECT n.note FROM itemNotes n
             WHERE n.parentItemID = ?1
               AND n.itemID NOT IN (SELECT itemID FROM deletedItems)",
        )
        .map_err(|e| AppError::message(format!("prepare sibling-note lookup: {e}")))?;
    let notes: Vec<String> = stmt
        .query_map(params![parent_item_id], |r| r.get::<_, String>(0))
        .map_err(|e| AppError::message(format!("lookup sibling notes: {e}")))?
        .collect::<Result<_, _>>()
        .map_err(|e| AppError::message(format!("read sibling notes: {e}")))?;
    Ok(notes
        .iter()
        .filter(|html| codec::sync_note_paper_id(html).is_none())
        .map(|html| codec::normalize_for_compare(&codec::html_to_markdown(html)))
        .collect())
}

/// Move this parent's Agentero-owned note(s) into Zotero's trash —
/// used when the vault no longer has anything worth mirroring. Recoverable.
fn trash_marked_note(tx: &Connection, parent_item_id: i64, paper_id: &str) -> Result<(), AppError> {
    let library_id = parent_library_id(tx, parent_item_id)?;
    for note in find_owned_notes(tx, parent_item_id, library_id, paper_id)? {
        trash_note_item(tx, note.item_id)?;
    }
    Ok(())
}

/// Copy `zotero.sqlite` (+wal/shm) into `<zotero_dir>/agentero-backups/`,
/// keeping only the newest [`MAX_BACKUPS`] backups.
fn backup_zotero_db(zotero_dir: &Path) -> Result<PathBuf, AppError> {
    let backups_dir = zotero_dir.join("agentero-backups");
    fs::create_dir_all(&backups_dir)?;
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let dest = backups_dir.join(format!("zotero-{stamp}.sqlite"));
    fs::copy(zotero_dir.join("zotero.sqlite"), &dest)
        .map_err(|e| AppError::message(format!("backup zotero.sqlite: {e}")))?;
    for ext in ["-wal", "-shm"] {
        let src = zotero_dir.join(format!("zotero.sqlite{ext}"));
        if src.is_file() {
            let _ = fs::copy(
                &src,
                backups_dir.join(format!("zotero-{stamp}.sqlite{ext}")),
            );
        }
    }
    prune_old_backups(&backups_dir);
    Ok(dest)
}

fn prune_old_backups(backups_dir: &Path) {
    let Ok(entries) = fs::read_dir(backups_dir) else {
        return;
    };
    let mut bases: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_prefix("zotero-")
                .and_then(|rest| rest.split(".sqlite").next())
                .map(str::to_string)
        })
        .collect();
    bases.sort();
    bases.dedup();
    if bases.len() <= MAX_BACKUPS {
        return;
    }
    for base in bases.iter().take(bases.len() - MAX_BACKUPS) {
        for suffix in ["", ".sqlite-wal", ".sqlite-shm"] {
            let p = backups_dir.join(format!("zotero-{base}.sqlite{suffix}"));
            if p.is_file() {
                let _ = fs::remove_file(&p);
            }
        }
        // The base file itself (pattern above covers it via suffix "").
        let main = backups_dir.join(format!("zotero-{base}.sqlite"));
        if main.is_file() {
            let _ = fs::remove_file(&main);
        }
    }
}

/// Zotero's `allowedKeyChars`: 33 uppercase characters (includes `L`, excludes
/// `0`, `1`, and `O`). The server answers HTTP 400 `is not a valid item key`
/// for anything outside this set, stalling library upload.
const KEY_ALPHABET: &[u8] = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";

fn valid_key(key: &str) -> bool {
    key.len() == 8 && key.bytes().all(|b| KEY_ALPHABET.contains(&b))
}

/// Fresh 8-char Zotero item key. Rejection-samples fully random UUID v4 bytes
/// (before version/variant nibbles) so all 33 alphabet characters are uniform.
fn zotero_key() -> String {
    let limit = (256 / KEY_ALPHABET.len()) * KEY_ALPHABET.len();
    std::iter::repeat_with(uuid::Uuid::new_v4)
        .flat_map(|id| id.into_bytes().into_iter().take(6))
        .map(usize::from)
        .filter(|&b| b < limit)
        .take(8)
        .map(|b| KEY_ALPHABET[b % KEY_ALPHABET.len()] as char)
        .collect()
}

fn key_taken(tx: &Connection, library_id: i64, key: &str) -> Result<bool, AppError> {
    let found: Option<i64> = tx
        .query_row(
            "SELECT itemID FROM items WHERE libraryID = ?1 AND key = ?2",
            params![library_id, key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| AppError::message(format!("look up item key {key}: {e}")))?;
    Ok(found.is_some())
}

/// Allocate a valid key that is free in `library_id`. When `preferred` is
/// supplied (during key repair), try it first so the note keeps its identity.
fn allocate_key(
    tx: &Connection,
    library_id: i64,
    preferred: Option<String>,
) -> Result<String, AppError> {
    for candidate in preferred
        .into_iter()
        .chain(std::iter::repeat_with(zotero_key).take(16))
    {
        if valid_key(&candidate) && !key_taken(tx, library_id, &candidate)? {
            return Ok(candidate);
        }
    }
    Err(AppError::message(
        "could not allocate a free Zotero item key",
    ))
}

struct RepairableNoteKey {
    item_id: i64,
    library_id: i64,
    key: String,
}

/// Find never-uploaded Agentero-owned notes whose item key Zotero's server
/// would reject. Includes trashed rows because Zotero's `getUnsynced()` still
/// attempts to upload `synced = 0` items in `deletedItems`.
fn find_repairable_note_keys(conn: &Connection) -> Result<Vec<RepairableNoteKey>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT i.itemID, i.libraryID, i.key, n.note
             FROM items i
             JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
             JOIN itemNotes n ON n.itemID = i.itemID
             WHERE t.typeName = 'note'
               AND i.version = 0
               AND i.synced = 0
               AND instr(n.note, ?1) > 0",
        )
        .map_err(|e| AppError::message(format!("prepare key repair lookup: {e}")))?;
    let rows = stmt
        .query_map(params![codec::SYNC_SIGNATURE], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| AppError::message(format!("lookup repairable keys: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::message(format!("read repairable keys: {e}")))?;

    Ok(rows
        .into_iter()
        .filter(|(_, _, key, note)| !valid_key(key) && codec::sync_note_paper_id(note).is_some())
        .map(|(item_id, library_id, key, _)| RepairableNoteKey {
            item_id,
            library_id,
            key,
        })
        .collect())
}

/// Rewrite invalid keys on never-uploaded Agentero-owned notes so Zotero cloud
/// sync can proceed. Already-synced items (`version > 0` or `synced = 1`) and
/// user notes are never touched.
fn repair_marked_note_keys(tx: &Connection) -> Result<usize, AppError> {
    let rows = find_repairable_note_keys(tx)?;
    for row in &rows {
        let next = allocate_key(tx, row.library_id, Some(row.key.to_ascii_uppercase()))?;
        tx.execute(
            "UPDATE items SET key = ?2 WHERE itemID = ?1",
            params![row.item_id, next],
        )
        .map_err(|e| AppError::message(format!("repair key of note {}: {e}", row.item_id)))?;
    }
    Ok(rows.len())
}

/// True when this Zotero library still holds never-uploaded Agentero-owned
/// notes whose keys the server would reject. Safe on the read-only pull copy.
pub fn has_repairable_keys(conn: &Connection) -> Result<bool, AppError> {
    Ok(!find_repairable_note_keys(conn)?.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zotero_key_shape() {
        for _ in 0..128 {
            let key = zotero_key();
            assert_eq!(key.len(), 8);
            assert!(valid_key(&key), "{key} is not a Zotero item key");
            assert!(!key.chars().any(|c| c.is_ascii_lowercase()));
            assert!(!key.contains(['0', '1', 'O']));
        }
        assert!(valid_key("LAMP2345"));
        assert!(!valid_key("lamp2345"));
    }

    #[tokio::test]
    async fn push_creates_then_replaces_marked_note() {
        let base = std::env::temp_dir().join(format!(
            "motif-zpush-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        setup_db(&zdir);
        let vault = base.join("vault");
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::write(vault.join("papers/x/NOTES.md"), "# My note\n\nhello world").unwrap();

        let cand = PushCandidate {
            zotero_item_id: 4,
            paper_id: "x".into(),
            path: "papers/x".into(),
        };

        // First push creates the marked child note with title and synced=0.
        let r1 = push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        assert_eq!(r1.pushed, 1);
        assert!(r1.backup_path.is_some());
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM itemNotes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let (id, key, note, title, synced, version): (i64, String, String, String, i64, i64) = conn
            .query_row(
                "SELECT itemID, key, note, title, synced, version
                 FROM itemNotes JOIN items USING (itemID) LIMIT 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert!(valid_key(&key));
        assert!(note.contains("agentero:sync paper=x"));
        assert!(note.contains("hello world"));
        assert_eq!(title, "My note");
        assert_eq!((synced, version), (0, 0));
        // Backup exists on disk.
        assert!(zdir.join("agentero-backups").is_dir());

        // Mark synced with a server version; unchanged push only backfills
        // missing local title without dirtying synced.
        conn.execute(
            "UPDATE items SET synced = 1, version = 42 WHERE itemID = ?1",
            [id],
        )
        .unwrap();
        conn.execute("UPDATE itemNotes SET title = NULL WHERE itemID = ?1", [id])
            .unwrap();
        drop(conn);
        let noop = push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        assert_eq!(noop.pushed, 0);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let (backfilled_title, still_synced, still_version): (String, i64, i64) = conn
            .query_row(
                "SELECT title, synced, version FROM itemNotes JOIN items USING (itemID) WHERE itemID = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(backfilled_title, "My note");
        assert_eq!((still_synced, still_version), (1, 42));
        drop(conn);

        // Second push replaces in place, updates title, and marks synced=0
        // while keeping itemID, key, and version intact.
        fs::write(
            vault.join("papers/x/NOTES.md"),
            "# 中文 **标题** &amp; A\n\nupdated body",
        )
        .unwrap();
        let r2 = push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        assert_eq!(r2.pushed, 1);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM itemNotes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let (updated_id, updated_key, note, updated_title, updated_synced, updated_version): (
            i64,
            String,
            String,
            String,
            i64,
            i64,
        ) = conn
            .query_row(
                "SELECT itemID, key, note, title, synced, version
                 FROM itemNotes JOIN items USING (itemID) LIMIT 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            (
                updated_id,
                updated_key.as_str(),
                updated_synced,
                updated_version
            ),
            (id, key.as_str(), 0, 42)
        );
        assert_eq!(updated_title, "中文 标题 & A");
        assert!(note.contains("updated body"));

        // A user note without markers is never touched.
        conn.execute(
            "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (9, 28, 1, 'USER2345')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO itemNotes VALUES (9, 4, 'user written', NULL)",
            [],
        )
        .unwrap();
        drop(conn);
        push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let user_note: String = conn
            .query_row("SELECT note FROM itemNotes WHERE itemID = 9", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(user_note, "user written");
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM itemNotes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2, "marked note replaced, user note untouched");

        let _ = fs::remove_dir_all(&base);
    }

    /// Minimal Zotero-shaped schema for the push tests.
    fn setup_db(zdir: &std::path::Path) {
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(
            "CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INT NOT NULL,
                 libraryID INT NOT NULL, key TEXT NOT NULL,
                 dateAdded TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                 dateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                 clientDateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                 version INT NOT NULL DEFAULT 0,
                 synced INT NOT NULL DEFAULT 0,
                 UNIQUE (libraryID, key));
             CREATE TABLE itemNotes (itemID INTEGER, parentItemID INT, note TEXT, title TEXT);
             CREATE TABLE deletedItems (itemID INTEGER);
             INSERT INTO itemTypes VALUES (14,'journalArticle'),(28,'note');
             INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (4, 14, 1, 'ABCD2345')",
        )
        .unwrap();
    }

    #[tokio::test]
    async fn push_skips_blocks_already_in_zotero_notes() {
        let base = std::env::temp_dir().join(format!(
            "motif-zdedup-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        setup_db(&zdir);
        // The parent already has its own (unmarked) note with this text.
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (9, 28, 1, 'user1234')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO itemNotes VALUES (9, 4, '<div class=\"zotero-note znv1\">Comment: already in zotero</div>', NULL)",
                [],
            )
            .unwrap();
        }
        let vault = base.join("vault");
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::write(
            vault.join("papers/x/NOTES.md"),
            "# T\n\n> a\n\n---\n\nComment: already in zotero\n\n---\n\nfresh thought",
        )
        .unwrap();
        let cand = PushCandidate {
            zotero_item_id: 4,
            paper_id: "x".into(),
            path: "papers/x".into(),
        };
        push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let note: String = conn
            .query_row(
                "SELECT note FROM itemNotes WHERE itemID != 9 LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // The duplicated block is not mirrored; the fresh one is.
        assert!(!note.contains("already in zotero"), "got: {note}");
        assert!(note.contains("fresh thought"), "got: {note}");
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn push_trashes_stale_marked_note_when_nothing_to_mirror() {
        let base = std::env::temp_dir().join(format!(
            "motif-zstale-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        setup_db(&zdir);
        // An existing marked note whose vault content is gone (shell-only).
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key, version, synced) VALUES (7, 28, 1, 'MARK2345', 5, 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO itemNotes VALUES (7, 4, '<!-- agentero:sync paper=x -->stale<!-- /agentero:sync -->', NULL)",
                [],
            )
            .unwrap();
        }
        let vault = base.join("vault");
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::write(
            vault.join("papers/x/NOTES.md"),
            "# Only shell\n\n> abstract and nothing else",
        )
        .unwrap();
        let cand = PushCandidate {
            zotero_item_id: 4,
            paper_id: "x".into(),
            path: "papers/x".into(),
        };
        push_notes(&vault, &zdir, std::slice::from_ref(&cand), |_, _| {}).unwrap();
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let trashed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM deletedItems WHERE itemID = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trashed, 1, "stale marked note reclaimed to trash");
        let synced: i64 = conn
            .query_row("SELECT synced FROM items WHERE itemID = 7", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            synced, 0,
            "trashed note must be marked unsynced for cloud sync"
        );
        let _ = fs::remove_dir_all(&base);
    }

    /// Keys written by earlier builds are lowercase, which Zotero's server
    /// rejects. A pass with no note changes must still repair them.
    #[tokio::test]
    async fn push_repairs_lowercase_keys_without_candidates() {
        let base = std::env::temp_dir().join(format!(
            "motif-zkeyfix-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        setup_db(&zdir);
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (7, 28, 1, '9i92uedv')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO itemNotes VALUES (7, 4, '<!-- agentero:sync paper=x -->body<!-- /agentero:sync -->', NULL)",
                [],
            )
            .unwrap();
            // A user note that happens to have a lowercase key is not ours.
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (9, 28, 1, 'aw9agzbt')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO itemNotes VALUES (9, 4, 'user written', NULL)",
                [],
            )
            .unwrap();
            assert!(has_repairable_keys(&conn).unwrap());
        }
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();

        let report = push_notes(&vault, &zdir, &[], |_, _| {}).unwrap();
        assert_eq!(report.pushed, 0);
        assert_eq!(report.keys_repaired, 1);

        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let key: String = conn
            .query_row("SELECT key FROM items WHERE itemID = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(key, "9I92UEDV", "uppercase form keeps the note's identity");
        let body: String = conn
            .query_row("SELECT note FROM itemNotes WHERE itemID = 7", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(body.contains("body"), "note content must not change");
        let user_key: String = conn
            .query_row("SELECT key FROM items WHERE itemID = 9", [], |r| r.get(0))
            .unwrap();
        assert_eq!(user_key, "aw9agzbt", "user notes are never touched");
        assert!(!has_repairable_keys(&conn).unwrap());
        drop(conn);

        // Idempotent: a second pass has nothing left to repair.
        let again = push_notes(&vault, &zdir, &[], |_, _| {}).unwrap();
        assert_eq!(again.keys_repaired, 0);
        let _ = fs::remove_dir_all(&base);
    }

    /// Uppercasing can land on a key another item already holds; the repair
    /// must then allocate a different valid key instead of failing.
    #[tokio::test]
    async fn push_key_repair_allocates_a_free_key_on_collision() {
        let base = std::env::temp_dir().join(format!(
            "motif-zkeyclash-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let zdir = base.join("zotero");
        fs::create_dir_all(&zdir).unwrap();
        setup_db(&zdir);
        {
            let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (7, 28, 1, 'rp8kq8hh')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO itemNotes VALUES (7, 4, '<!-- agentero:sync paper=x -->body<!-- /agentero:sync -->', NULL)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (9, 28, 1, 'RP8KQ8HH')",
                [],
            )
            .unwrap();
        }
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();

        let report = push_notes(&vault, &zdir, &[], |_, _| {}).unwrap();
        assert_eq!(report.keys_repaired, 1);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let key: String = conn
            .query_row("SELECT key FROM items WHERE itemID = 7", [], |r| r.get(0))
            .unwrap();
        assert!(valid_key(&key), "got: {key}");
        assert_ne!(key, "RP8KQ8HH", "must not collide with the existing item");
        let _ = fs::remove_dir_all(&base);
    }
}
