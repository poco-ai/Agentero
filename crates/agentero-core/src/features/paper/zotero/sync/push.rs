//! Offline write-back: NOTES.md → Agentero-marked Zotero child note.
//!
//! Safety contract:
//! - Requires Zotero to be closed (write-lock probe via `BEGIN IMMEDIATE`).
//! - Mandatory timestamped backup of `zotero.sqlite` (+wal/shm) before any
//!   write; only the newest few backups are kept.
//! - Only creates/replaces Agentero-marked child notes (marker carries the
//!   paper id); user-written notes are never touched.
//! - One transaction for the whole pass; any failure rolls everything back.
//!
//! Zotero's getUnsynced selects items with synced=0. syncQueue is for
//! unresolved remote changes, not an outbound upload queue.

use super::SyncConflict;
use crate::error::AppError;
use crate::features::paper::zotero::codec;
use rusqlite::{params, Connection};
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
    pub backup_path: Option<String>,
    pub conflicts: Vec<SyncConflict>,
}

/// Push vault notes into Zotero. See module docs for the safety contract.
pub fn push_notes(
    vault: &Path,
    zotero_dir: &Path,
    candidates: &[PushCandidate],
    force_push: bool,
    progress: impl Fn(usize, usize),
) -> Result<PushReport, AppError> {
    if candidates.is_empty() {
        progress(0, 0);
        return Ok(PushReport::default());
    }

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
    let tx = conn.unchecked_transaction()?;
    let mut failures: Vec<String> = Vec::new();
    let mut pushed = 0usize;
    let mut conflicts = Vec::new();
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
        let existing = match existing_note_texts(&tx, cand.zotero_item_id) {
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
        let shell_only = beyond_shell != cleaned && beyond_shell.trim().is_empty();
        let html = (!shell_only)
            .then(|| codec::wrap_sync_html(&cand.paper_id, &codec::markdown_to_html(&cleaned)));
        match upsert_marked_note(
            &tx,
            cand.zotero_item_id,
            &cand.paper_id,
            html.as_deref(),
            force_push,
        ) {
            Ok(WriteOutcome::Pushed) => pushed += 1,
            Ok(WriteOutcome::Unchanged) => {}
            Ok(WriteOutcome::Conflict(reason)) => conflicts.push(SyncConflict {
                paper_path: cand.path.clone(),
                title: cand.path.clone(),
                reason: reason.to_string(),
            }),
            Err(e) => failures.push(format!("{}: {e}", cand.path)),
        }
    }

    if !failures.is_empty() {
        let _ = tx.rollback();
        progress(total, total);
        return Err(AppError::message(format!(
            "push rolled back (backup at {}): {}",
            backup.display(),
            failures.join("; ")
        )));
    }
    tx.commit()
        .map_err(|e| AppError::message(format!("commit zotero writes: {e}")))?;
    progress(total, total);
    Ok(PushReport {
        pushed,
        backup_path: Some(backup.to_string_lossy().to_string()),
        conflicts,
    })
}

enum WriteOutcome {
    Pushed,
    Unchanged,
    Conflict(&'static str),
}

struct MarkedNote {
    id: i64,
    html: String,
    title: Option<String>,
    key: String,
    local_only: bool,
    same_library_note: bool,
}

// Older versions wrote bare markers; Zotero could also escape the
// entire block. Reject any text outside that single pair of markers.
fn is_legacy_sync_note(html: &str, signature: &str) -> bool {
    let html = html.trim();
    [
        (format!("<!-- {signature}-->"), codec::MARKER_CLOSE),
        (
            format!("&lt;!-- {signature}--&gt;"),
            "&lt;!-- /agentero:sync --&gt;",
        ),
    ]
    .iter()
    .any(|(open, close)| {
        html.strip_prefix(open)
            .and_then(|body| body.split_once(close))
            .is_some_and(|(_, suffix)| suffix.is_empty())
    })
}

/// Mirror a note, or trash stale copies when only the paper shell remains.
/// Validate every match before changing any of them, including duplicates.
fn upsert_marked_note(
    tx: &Connection,
    parent_item_id: i64,
    paper_id: &str,
    html: Option<&str>,
    force_push: bool,
) -> Result<WriteOutcome, AppError> {
    let library_id: i64 = tx
        .query_row(
            "SELECT libraryID FROM items WHERE itemID = ?1",
            params![parent_item_id],
            |r| r.get(0),
        )
        .map_err(|_| AppError::message(format!("Zotero parent item {parent_item_id} not found")))?;

    // Match the delimiter after the literal id: paper=x must not match x2,
    // and underscores/percent signs in paper ids aren't LIKE wildcards.
    let signature = format!("{}{paper_id} ", codec::SYNC_SIGNATURE);
    let mut stmt = tx.prepare(
        "SELECT n.itemID, n.note, n.title, i.key, i.version = 0 AND i.synced = 0,
                i.libraryID = ?3 AND t.typeName = 'note'
         FROM itemNotes n JOIN items i USING (itemID) JOIN itemTypes t USING (itemTypeID)
         WHERE n.parentItemID = ?1 AND instr(n.note, ?2) > 0
           AND n.itemID NOT IN (SELECT itemID FROM deletedItems)
         ORDER BY n.itemID",
    )?;
    let existing = stmt
        .query_map(params![parent_item_id, signature, library_id], |r| {
            Ok(MarkedNote {
                id: r.get(0)?,
                html: r.get(1)?,
                title: r.get(2)?,
                key: r.get(3)?,
                local_only: r.get(4)?,
                same_library_note: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    for note in &existing {
        // A personal note can quote a complete sync block. Require the whole
        // note to belong to Agentero before overwriting or trashing it.
        let owned = codec::marked_inner_html(&note.html)
            .is_some_and(|body| codec::wrap_sync_html(paper_id, &body) == note.html);
        if !note.same_library_note
            || note.html.matches(codec::SYNC_SIGNATURE).count() != 1
            || !(owned || is_legacy_sync_note(&note.html, &signature))
        {
            return Ok(WriteOutcome::Conflict(
                "Ambiguous Agentero note marker or parent library",
            ));
        }
        if valid_key(&note.key) {
            continue;
        }
        // Legacy wrappers alone are not sufficient evidence to change a key.
        if !owned
            || !legacy_key(&note.key)
            || !note.local_only
            || has_sync_record(tx, library_id, &note.key)?
        {
            return Ok(WriteOutcome::Conflict(
                "Cannot safely change this Zotero note key",
            ));
        }
        if !force_push {
            return Ok(WriteOutcome::Conflict(
                "Legacy note key: use Force re-push to repair it",
            ));
        }
    }

    // This must run even when the HTML is unchanged. Never rename an
    // uploaded object, change the itemID, or manipulate Zotero's sync tables.
    let mut repaired = false;
    for note in existing.iter().filter(|n| !valid_key(&n.key)) {
        let key = available_key(tx, library_id, Some(note.key.to_ascii_uppercase()))?;
        tx.execute(
            "UPDATE items SET key = ?2 WHERE itemID = ?1",
            params![note.id, key],
        )?;
        repaired = true;
    }

    // Keep the first matching note unless the vault contains only a shell.
    for dup in existing.iter().skip(usize::from(html.is_some())) {
        tx.execute(
            "INSERT OR IGNORE INTO deletedItems (itemID) VALUES (?1)",
            params![dup.id],
        )?;
    }
    let Some(html) = html else {
        return Ok(WriteOutcome::Unchanged);
    };

    if let Some(note) = existing.first() {
        if note.html == html {
            // The display title is local metadata. Backfilling it alone
            // should not dirty an already-synced item or touch its parent.
            if note.title.as_deref().is_none_or(str::is_empty) {
                let title = codec::note_title(html);
                if note.title.as_deref() != Some(&title) {
                    tx.execute(
                        "UPDATE itemNotes SET title = ?2 WHERE itemID = ?1",
                        params![note.id, title],
                    )?;
                }
            }
            return Ok(if repaired {
                WriteOutcome::Pushed
            } else {
                WriteOutcome::Unchanged
            });
        }
        tx.execute(
            "UPDATE itemNotes SET note = ?2, title = ?3 WHERE itemID = ?1",
            params![note.id, html, codec::note_title(html)],
        )?;
        tx.execute(
            "UPDATE items SET dateModified = CURRENT_TIMESTAMP,
                              clientDateModified = CURRENT_TIMESTAMP, synced = 0
             WHERE itemID = ?1",
            params![note.id],
        )?;
    } else {
        let note_type_id: i64 = tx
            .query_row(
                "SELECT itemTypeID FROM itemTypes WHERE typeName = 'note'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| AppError::message(format!("note itemType missing: {e}")))?;
        let key = available_key(tx, library_id, None)?;
        tx.execute(
            "INSERT INTO items (itemTypeID, libraryID, key, dateAdded, dateModified, clientDateModified, synced)
             VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)",
            params![note_type_id, library_id, key],
        )?;
        tx.execute(
            "INSERT INTO itemNotes (itemID, parentItemID, note, title) VALUES (?1, ?2, ?3, ?4)",
            params![
                tx.last_insert_rowid(),
                parent_item_id,
                html,
                codec::note_title(html)
            ],
        )?;
    }

    // Touch the parent so Zotero's item list shows an updated timestamp.
    tx.execute(
        "UPDATE items SET dateModified = CURRENT_TIMESTAMP,
                           clientDateModified = CURRENT_TIMESTAMP
         WHERE itemID = ?1",
        params![parent_item_id],
    )
    .map_err(|e| AppError::message(format!("touch parent item {parent_item_id}: {e}")))?;
    Ok(WriteOutcome::Pushed)
}

/// Normalized plain-text of this parent's non-Agentero child notes. Blocks
/// matching one of these are skipped by the push (they already show as their
/// own note under the item).
fn existing_note_texts(tx: &Connection, parent_item_id: i64) -> Result<Vec<String>, AppError> {
    let mut stmt = tx
        .prepare(
            "SELECT n.note FROM itemNotes n
             WHERE n.parentItemID = ?1
               AND n.itemID NOT IN (SELECT itemID FROM deletedItems)
               AND n.note NOT LIKE '%agentero:sync paper=%'",
        )
        .map_err(|e| AppError::message(format!("prepare sibling-note lookup: {e}")))?;
    let notes: Vec<String> = stmt
        .query_map(params![parent_item_id], |r| r.get::<_, String>(0))
        .map_err(|e| AppError::message(format!("lookup sibling notes: {e}")))?
        .collect::<Result<_, _>>()
        .map_err(|e| AppError::message(format!("read sibling notes: {e}")))?;
    Ok(notes
        .iter()
        .map(|html| codec::normalize_for_compare(&codec::html_to_markdown(html)))
        .collect())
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

// Zotero.Utilities.allowedKeyChars includes L but excludes 0, 1 and O.
const KEY_CHARS: &[u8] = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";

fn valid_key(key: &str) -> bool {
    key.len() == 8 && key.bytes().all(|c| KEY_CHARS.contains(&c))
}

fn legacy_key(key: &str) -> bool {
    key.len() == 8
        && key.bytes().any(|c| c.is_ascii_lowercase())
        && key
            .bytes()
            .all(|c| b"23456789abcdefghijkmnpqrstuvwxyz".contains(&c))
}

fn zotero_key() -> String {
    // Use only fully random UUID bytes (skip version/variant) and reject
    // the incomplete last group, since 33 doesn't divide 256.
    std::iter::repeat_with(uuid::Uuid::new_v4)
        .flat_map(|id| id.into_bytes().into_iter().take(6))
        .map(usize::from)
        .filter(|&b| b < 256 / KEY_CHARS.len() * KEY_CHARS.len())
        .take(8)
        .map(|b| KEY_CHARS[b % KEY_CHARS.len()] as char)
        .collect()
}

fn has_sync_record(tx: &Connection, library_id: i64, key: &str) -> Result<bool, AppError> {
    let mut stmt = tx.prepare_cached(
        "SELECT EXISTS (
            SELECT 1 FROM syncObjectTypes t WHERE t.name = 'item' AND (
                EXISTS (SELECT 1 FROM syncCache WHERE libraryID = ?1 AND key = ?2 AND syncObjectTypeID = t.syncObjectTypeID)
                OR EXISTS (SELECT 1 FROM syncQueue WHERE libraryID = ?1 AND key = ?2 AND syncObjectTypeID = t.syncObjectTypeID)
                OR EXISTS (SELECT 1 FROM syncDeleteLog WHERE libraryID = ?1 AND key = ?2 AND syncObjectTypeID = t.syncObjectTypeID)
            )
        )",
    )?;
    Ok(stmt.query_row(params![library_id, key], |r| r.get(0))?)
}

fn available_key(
    tx: &Connection,
    library_id: i64,
    preferred: Option<String>,
) -> Result<String, AppError> {
    let mut stmt =
        tx.prepare_cached("SELECT EXISTS(SELECT 1 FROM items WHERE libraryID = ?1 AND key = ?2)")?;
    for key in preferred
        .into_iter()
        .chain(std::iter::repeat_with(zotero_key).take(8))
    {
        let taken: bool = stmt.query_row(params![library_id, key], |r| r.get(0))?;
        if !taken && !has_sync_record(tx, library_id, &key)? {
            return Ok(key);
        }
    }
    Err(AppError::message(
        "Could not allocate a unique Zotero note key",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zotero_key_shape() {
        for _ in 0..128 {
            let key = zotero_key();
            assert_eq!(key.len(), 8);
            assert!(key
                .chars()
                .all(|c| "23456789ABCDEFGHIJKLMNPQRSTUVWXYZ".contains(c)));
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

        // First push creates the marked child note.
        let r1 = push_notes(&vault, &zdir, std::slice::from_ref(&cand), false, |_, _| {}).unwrap();
        assert_eq!(r1.pushed, 1);
        assert!(r1.backup_path.is_some());
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM itemNotes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let read_note = |db: &Connection| -> (i64, String, String, String, i64, i64) {
            db.query_row(
                "SELECT itemID, key, note, title, synced, version
                 FROM itemNotes JOIN items USING (itemID) WHERE parentItemID = 4",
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
            .unwrap()
        };
        let (id, key, note, title, synced, _) = read_note(&conn);
        assert!(valid_key(&key));
        assert!(note.contains("agentero:sync paper=x"));
        assert!(note.contains("hello world"));
        assert_eq!(title, "My note");
        assert_eq!(synced, 0);
        // Backup exists on disk.
        assert!(zdir.join("agentero-backups").is_dir());
        // Simulate a never-uploaded note from the lowercase-key writer.
        conn.execute("UPDATE items SET key = 'abcd6789' WHERE itemID = ?1", [id])
            .unwrap();
        conn.execute("UPDATE itemNotes SET title = NULL WHERE itemID = ?1", [id])
            .unwrap();
        drop(conn);
        let push = |force| {
            push_notes(&vault, &zdir, std::slice::from_ref(&cand), force, |_, _| {}).unwrap()
        };
        assert_eq!(push(false).conflicts.len(), 1);
        assert_eq!(push(true).pushed, 1);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        assert_eq!(read_note(&conn), (id, "ABCD6789".into(), note, title, 0, 0));
        conn.execute(
            "UPDATE items SET synced = 1, version = 42 WHERE itemID = ?1",
            [id],
        )
        .unwrap();
        drop(conn);
        assert_eq!(push(true).pushed, 0);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        assert_eq!(read_note(&conn).4, 1);
        drop(conn);

        // Second push replaces in place (still exactly one note).
        fs::write(
            vault.join("papers/x/NOTES.md"),
            "# 中文 **标题** &amp; A\n\nupdated body",
        )
        .unwrap();
        push(false);
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM itemNotes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let (updated_id, key, note, title, synced, version) = read_note(&conn);
        assert_eq!(
            (updated_id, key.as_str(), synced, version),
            (id, "ABCD6789", 0, 42)
        );
        assert_eq!(title, "中文 标题 & A");
        assert!(note.contains("updated body"));

        // A user note without markers is never touched.
        conn.execute(
            "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (9, 28, 1, 'user1234')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO itemNotes VALUES (9, 4, 'user written', NULL)",
            [],
        )
        .unwrap();
        drop(conn);
        push(true);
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
                 synced INT NOT NULL DEFAULT 0, version INT NOT NULL DEFAULT 0, UNIQUE(libraryID, key));
             CREATE TABLE syncObjectTypes(syncObjectTypeID INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO syncObjectTypes VALUES(3, 'item');
             CREATE TABLE syncCache(libraryID INT, key TEXT, syncObjectTypeID INT);
             CREATE TABLE syncQueue(libraryID INT, key TEXT, syncObjectTypeID INT);
             CREATE TABLE syncDeleteLog(libraryID INT, key TEXT, syncObjectTypeID INT);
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
        push_notes(&vault, &zdir, std::slice::from_ref(&cand), false, |_, _| {}).unwrap();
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
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (7, 28, 1, 'MARK2345')",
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
        push_notes(&vault, &zdir, std::slice::from_ref(&cand), false, |_, _| {}).unwrap();
        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        let trashed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM deletedItems WHERE itemID = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trashed, 1, "stale marked note reclaimed to trash");
        let _ = fs::remove_dir_all(&base);
    }
}
