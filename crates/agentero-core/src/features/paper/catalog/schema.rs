//! Catalog SQLite schema and ensure/open helpers.
//!
//! - v1: initial papers table
//! - v2: Translator / magic-wand fields (publication, volume, isbn, …)
//! - v3: `is_read` for paper-reader workflow
//! - v4: Zotero sync linkage (`zotero_item_id`, `zotero_last_synced`)
//! - v5: list-order indexes (`updated_at`, `added_at`, `title`) + `pdf_page_counts`
//! - v6: arXiv recommendation caches (`embed_cache`, `arxiv_rec_state`)
//! - v7: data migration — normalize timestamp columns to canonical RFC 3339
//!   millis (string `ORDER BY updated_at` breaks on mixed precision/offsets)
//! - v8: multi-row discovery runs (`discovery_runs`) keyed by
//!   source/model/categories/top_n, superseding the single-row
//!   `arxiv_rec_state` (kept for old DBs; no longer written)
//! - v9: `code_repo` link (filled from the PDF when empty; a manual edit sticks)
//! - v10: manually maintained `openreview_url` link
//! - v11: `custom_properties` table + `papers.custom_props_json`
//! - v12: durable pending metadata sidecar paths
//! - v13: `code_repo_manual` — set when Edit Metadata writes `code_repo`, so a
//!   cleared value is not filled again from the PDF
//! - v14: `paper_reading_progress` — how far the reader got in each paper's PDF
//!   and whether they marked it finished (side table: recording a page must
//!   not bump `papers.updated_at` and reorder the library)
//! - v15: merge the duplicate finished flag into `papers.is_read`, leaving
//!   only PDF page statistics in `paper_reading_progress`
//! - v16: `paper_layout_status` side table — records queued/running/failed
//!   layout analysis states and last error per paper without touching `papers`

use crate::error::AppError;
use crate::sqlite::MigrationStep;
use rusqlite::{Connection, OpenFlags};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// Current catalog schema version written to `schema_meta`.
pub const SCHEMA_VERSION: i32 = 16;
// Raise only when older clients can no longer safely read AND write.
const MIN_COMPATIBLE_VERSION: i32 = 15;

const DDL_V1: &str = r#"
CREATE TABLE IF NOT EXISTS schema_meta (
    key   TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS papers (
    path            TEXT PRIMARY KEY NOT NULL,
    id              TEXT NOT NULL,
    type            TEXT NOT NULL,
    title           TEXT NOT NULL,
    authors_json    TEXT NOT NULL DEFAULT '[]',
    year            INTEGER,
    abstract        TEXT,
    tags_json       TEXT NOT NULL DEFAULT '[]',
    arxiv_id        TEXT,
    doi             TEXT,
    pdf_url         TEXT,
    html_url        TEXT,
    source_url      TEXT,
    body_source     TEXT,
    body_quality    TEXT,
    bibtex_key      TEXT,
    citation_count  INTEGER,
    status          TEXT NOT NULL DEFAULT 'completed',
    summary         TEXT,
    added_at        TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_papers_id ON papers(id);
CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);
CREATE INDEX IF NOT EXISTS idx_papers_type ON papers(type);
CREATE INDEX IF NOT EXISTS idx_papers_status ON papers(status);
CREATE INDEX IF NOT EXISTS idx_papers_arxiv ON papers(arxiv_id);
CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);
CREATE INDEX IF NOT EXISTS idx_papers_bibtex ON papers(bibtex_key);
"#;

/// Columns added in schema v2 (Translator → PaperMetadata).
const MIGRATE_V1_TO_V2: &str = r#"
ALTER TABLE papers ADD COLUMN creators_json TEXT;
ALTER TABLE papers ADD COLUMN date TEXT;
ALTER TABLE papers ADD COLUMN isbn TEXT;
ALTER TABLE papers ADD COLUMN issn TEXT;
ALTER TABLE papers ADD COLUMN pmid TEXT;
ALTER TABLE papers ADD COLUMN publication TEXT;
ALTER TABLE papers ADD COLUMN volume TEXT;
ALTER TABLE papers ADD COLUMN issue TEXT;
ALTER TABLE papers ADD COLUMN pages TEXT;
ALTER TABLE papers ADD COLUMN publisher TEXT;
ALTER TABLE papers ADD COLUMN place TEXT;
ALTER TABLE papers ADD COLUMN series TEXT;
ALTER TABLE papers ADD COLUMN language TEXT;
ALTER TABLE papers ADD COLUMN zotero_item_type TEXT;
ALTER TABLE papers ADD COLUMN meta_source TEXT;
ALTER TABLE papers ADD COLUMN extra TEXT;
CREATE INDEX IF NOT EXISTS idx_papers_pmid ON papers(pmid);
CREATE INDEX IF NOT EXISTS idx_papers_isbn ON papers(isbn);
"#;

/// Columns added in schema v3 (paper-reader read flag).
const MIGRATE_V2_TO_V3: &str = r#"
ALTER TABLE papers ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_papers_is_read ON papers(is_read);
"#;

/// Columns added in schema v4 (Zotero bidirectional sync linkage).
const MIGRATE_V3_TO_V4: &str = r#"
ALTER TABLE papers ADD COLUMN zotero_item_id INTEGER;
ALTER TABLE papers ADD COLUMN zotero_last_synced TEXT;
CREATE INDEX IF NOT EXISTS idx_papers_zotero_item_id ON papers(zotero_item_id);
"#;

/// Schema v5: list-order indexes + persistent PDF page-count cache.
/// `title COLLATE NOCASE` matches the library's default ORDER BY.
const MIGRATE_V4_TO_V5: &str = r#"
CREATE INDEX IF NOT EXISTS idx_papers_updated_at ON papers(updated_at);
CREATE INDEX IF NOT EXISTS idx_papers_added_at ON papers(added_at);
CREATE INDEX IF NOT EXISTS idx_papers_title ON papers(title COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS pdf_page_counts (
    path       TEXT PRIMARY KEY NOT NULL,
    page_count INTEGER NOT NULL
);
"#;

/// Schema v6: arXiv recommendation caches.
/// `embed_cache` keys abstract vectors by (sha256 of the text, model) so the
/// library corpus is embedded once and later runs only pay for new abstracts.
/// `vector` is little-endian f32; `arxiv_rec_state` is a single row holding the
/// last run so opening the page (or the vault) can skip the network entirely.
const MIGRATE_V5_TO_V6: &str = r#"
CREATE TABLE IF NOT EXISTS embed_cache (
    text_hash TEXT NOT NULL,
    model     TEXT NOT NULL,
    dim       INTEGER NOT NULL,
    vector    BLOB NOT NULL,
    PRIMARY KEY (text_hash, model)
);
CREATE TABLE IF NOT EXISTS arxiv_rec_state (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    computed_at     TEXT NOT NULL,
    categories_json TEXT NOT NULL,
    results_json    TEXT NOT NULL
);
"#;

/// Schema v14: per-paper reading progress. Keyed by vault-relative paper path,
/// like `pdf_page_counts`; deliberately not a `papers` column so a page turn
/// never touches the library's ordering or rewrites a metadata sidecar.
const MIGRATE_V13_TO_V14: &str = r#"
CREATE TABLE IF NOT EXISTS paper_reading_progress (
    path          TEXT PRIMARY KEY NOT NULL,
    current_page  INTEGER NOT NULL DEFAULT 0,
    furthest_page INTEGER NOT NULL DEFAULT 0,
    page_count    INTEGER NOT NULL DEFAULT 0,
    finished      INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL
);
"#;

/// Schema v16: per-paper layout analysis runtime state and last error.
const MIGRATE_V15_TO_V16: &str = r#"
CREATE TABLE IF NOT EXISTS paper_layout_status (
    path       TEXT PRIMARY KEY NOT NULL,
    status     TEXT NOT NULL,
    provider   TEXT,
    model      TEXT,
    error      TEXT,
    updated_at TEXT NOT NULL
);
"#;

/// Schema v8: multi-row discovery runs.
///
/// One row per `(source, model, categories, top_n)` combination so different
/// queries coexist instead of overwriting each other. `key` is a stable hash of
/// those inputs; `params_json` stores them verbatim for cache reads (and for
/// "last run" fallbacks). Supersedes the single-row `arxiv_rec_state`, which is
/// left in place for old databases but no longer written.
const MIGRATE_V7_TO_V8: &str = r#"
CREATE TABLE IF NOT EXISTS discovery_runs (
    key          TEXT PRIMARY KEY NOT NULL,
    source       TEXT NOT NULL,
    computed_at  TEXT NOT NULL,
    params_json  TEXT NOT NULL,
    results_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discovery_runs_computed_at ON discovery_runs(computed_at DESC);
"#;

/// Schema v9: code-repository link, filled from the PDF when still empty.
const MIGRATE_V8_TO_V9: &str = r#"
ALTER TABLE papers ADD COLUMN code_repo TEXT;
"#;

/// Schema v13: the user edited `code_repo` (including clearing it).
/// Kept off `PaperRecord` so a later upsert does not clear the flag.
const MIGRATE_V12_TO_V13: &str = r#"
ALTER TABLE papers ADD COLUMN code_repo_manual INTEGER NOT NULL DEFAULT 0;
"#;

/// Schema v10: manually maintained OpenReview link.
const MIGRATE_V9_TO_V10: &str = r#"
ALTER TABLE papers ADD COLUMN openreview_url TEXT;
"#;

/// Schema v11: custom properties table and paper custom properties JSON column.
const MIGRATE_V10_TO_V11: &str = r#"
CREATE TABLE IF NOT EXISTS custom_properties (
    id           TEXT PRIMARY KEY NOT NULL,
    name         TEXT NOT NULL,
    type         TEXT NOT NULL DEFAULT 'select',
    options_json TEXT NOT NULL DEFAULT '[]',
    order_index  INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
ALTER TABLE papers ADD COLUMN custom_props_json TEXT NOT NULL DEFAULT '{}';
"#;

// Triggers keep direct SQL updates, moves and deletes in the same contract.
const MIGRATE_V11_TO_V12: &str = r#"
CREATE TABLE IF NOT EXISTS pending_sidecars (path TEXT PRIMARY KEY NOT NULL);
INSERT OR IGNORE INTO pending_sidecars SELECT path FROM papers;
CREATE TRIGGER IF NOT EXISTS paper_sidecar_insert AFTER INSERT ON papers BEGIN
    INSERT OR REPLACE INTO pending_sidecars(path) VALUES (NEW.path);
END;
CREATE TRIGGER IF NOT EXISTS paper_sidecar_update AFTER UPDATE ON papers BEGIN
    DELETE FROM pending_sidecars WHERE path = OLD.path;
    INSERT OR REPLACE INTO pending_sidecars(path) VALUES (NEW.path);
END;
CREATE TRIGGER IF NOT EXISTS paper_sidecar_delete AFTER DELETE ON papers BEGIN
    DELETE FROM pending_sidecars WHERE path = OLD.path;
END;
"#;

/// Absolute path to `{vault}/.agentero/catalog.sqlite`.
pub fn catalog_db_path(vault_root: &Path) -> std::path::PathBuf {
    vault_root.join(".agentero").join("catalog.sqlite")
}

/// Ensure `.agentero/` exists, create/open catalog.sqlite, apply migrations.
pub fn ensure_catalog(vault_root: &Path) -> Result<Connection, AppError> {
    let agentero_dir = vault_root.join(".agentero");
    fs::create_dir_all(&agentero_dir)?;

    let db_path = catalog_db_path(vault_root);
    let conn = crate::sqlite::open_standard(&db_path, crate::sqlite::DbMsgs::CATALOG)?;

    migrate(&conn)?;
    if let Err(error) = super::transfer::recover(vault_root, &conn) {
        log::warn!(target:"agentero::catalog","Paper transfer recovery requires attention: {error}");
    }
    super::sidecar::retry_pending(vault_root, &conn, None);
    Ok(conn)
}

/// Maximum number of idle read-only WAL connections pooled per vault.
/// Extra concurrent readers open an ephemeral read-only connection and drop
/// it on completion so memory/FD usage stays bounded.
const MAX_POOLED_READERS: usize = 4;

/// On-disk file identity used to detect external replacement (atomic `rename`,
/// backup restore, delete + recreate) where `.is_file()` remains `true` while
/// cached connections would otherwise read/write an unlinked ghost inode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(not(any(unix, windows)))]
    created: Option<std::time::SystemTime>,
}

fn file_identity(path: &Path) -> Option<FileIdentity> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Some(FileIdentity {
            creation_time: meta.creation_time(),
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        Some(FileIdentity {
            created: meta.created().ok(),
        })
    }
}

fn open_readonly_conn(db_path: &Path) -> Result<Connection, AppError> {
    let conn =
        Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| {
            AppError::message(format!("open catalog readonly {}: {e}", db_path.display()))
        })?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;\n\
         PRAGMA query_only = ON;",
    )
    .map_err(|e| AppError::message(format!("pragma readonly: {e}")))?;
    Ok(conn)
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

struct VaultPool {
    identity: FileIdentity,
    db_path: PathBuf,
    /// Last-observed file identities of `-wal` / `-shm` while `db_path` still
    /// matched `self.identity`. On Unix, when an external atomic `rename` swaps
    /// `catalog.sqlite` while our WAL handle is open, SQLite leaves the old
    /// `-wal`/`-shm` behind on close because the main DB was unlinked. Checking
    /// exact identity before removing ensures we unlink ONLY our own orphaned
    /// sidecars (never a replacement DB's sidecars) so the new DB cannot replay
    /// stale WAL frames from the unlinked inode.
    sidecar_identities: Mutex<(Option<FileIdentity>, Option<FileIdentity>)>,
    /// Dedicated read-only WAL connections (`SQLITE_OPEN_READ_ONLY` +
    /// `PRAGMA query_only = ON`) kept separate from `writer` so concurrent
    /// reads never queue behind heavy writes.
    ///
    /// IMPORTANT (field drop order): `readers` MUST be declared before `writer`
    /// so every read-only connection closes before the read-write `writer`.
    readers: Mutex<Vec<Connection>>,
    writer: Mutex<Connection>,
}

impl VaultPool {
    fn record_sidecar_identities(&self) {
        let wal = file_identity(&sidecar_path(&self.db_path, "-wal"));
        let shm = file_identity(&sidecar_path(&self.db_path, "-shm"));
        let mut guard = self
            .sidecar_identities
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if wal.is_some() {
            guard.0 = wal;
        }
        if shm.is_some() {
            guard.1 = shm;
        }
    }

    fn take_sidecar_identities(&self) -> (Option<FileIdentity>, Option<FileIdentity>) {
        std::mem::take(
            &mut *self
                .sidecar_identities
                .lock()
                .unwrap_or_else(|p| p.into_inner()),
        )
    }
}

fn remove_if_same_identity(path: &Path, expected: Option<FileIdentity>) {
    let Some(expected) = expected else {
        return;
    };
    if file_identity(path) == Some(expected) {
        let _ = fs::remove_file(path);
    }
}

/// Evict the cached pool while holding `slot.pool`, closing its handles before
/// removing any still-matching orphaned `-wal`/`-shm` sidecars from the old
/// inode so a concurrent `get_or_init_pool` cannot open the replacement DB and
/// replay stale WAL frames.
fn clear_stale_pool_locked(guard: &mut Option<Arc<VaultPool>>, db_path: &Path) {
    let Some(old) = guard.take() else {
        return;
    };
    let (old_wal, old_shm) = old.take_sidecar_identities();
    drop(old);
    remove_if_same_identity(&sidecar_path(db_path, "-wal"), old_wal);
    remove_if_same_identity(&sidecar_path(db_path, "-shm"), old_shm);
}

struct VaultSlot {
    /// Serializes initialization, identity validation, and eviction for this
    /// vault only — never held across other vaults.
    pool: Mutex<Option<Arc<VaultPool>>>,
}

/// Process-wide map of per-vault catalog slots.
///
/// The global map mutex is held only for an O(1) `HashMap` lookup/insert of an
/// `Arc<VaultSlot>` — never across SQLite open, PRAGMAs, migrations, or disk
/// I/O — so opening Vault A never stalls Vault B in multi-window sessions.
/// Keyed by canonicalized vault root so `/vault` and symlinked aliases share
/// one pool.
type SlotCache = HashMap<PathBuf, Arc<VaultSlot>>;

static CONN_CACHE: OnceLock<Mutex<SlotCache>> = OnceLock::new();
/// Physical `ensure_catalog` opens per vault key (diagnostics; asserted by perf tests).
#[cfg(test)]
static OPEN_COUNTS: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();

fn conn_cache() -> &'static Mutex<SlotCache> {
    CONN_CACHE.get_or_init(Default::default)
}

fn conn_cache_key(vault_root: &Path) -> PathBuf {
    crate::fs::canonicalize_best_effort(vault_root)
}

fn get_or_create_slot(key: &Path) -> Arc<VaultSlot> {
    let mut cache = conn_cache().lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(cache.entry(key.to_path_buf()).or_insert_with(|| {
        Arc::new(VaultSlot {
            pool: Mutex::new(None),
        })
    }))
}

fn get_or_init_pool(vault_root: &Path) -> Result<(Arc<VaultSlot>, Arc<VaultPool>), AppError> {
    let key = conn_cache_key(vault_root);
    let slot = get_or_create_slot(&key);
    let db_path = catalog_db_path(vault_root);

    let mut guard = slot.pool.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(pool) = guard.as_ref() {
        if file_identity(&db_path) == Some(pool.identity) {
            return Ok((Arc::clone(&slot), Arc::clone(pool)));
        }
        clear_stale_pool_locked(&mut guard, &db_path);
    }

    let writer = ensure_catalog(vault_root)?;
    let identity = file_identity(&db_path).ok_or_else(|| {
        AppError::message(format!(
            "catalog disappeared after open: {}",
            db_path.display()
        ))
    })?;
    let pool = Arc::new(VaultPool {
        identity,
        db_path,
        sidecar_identities: Mutex::new((None, None)),
        readers: Mutex::new(Vec::new()),
        writer: Mutex::new(writer),
    });
    pool.record_sidecar_identities();
    *guard = Some(Arc::clone(&pool));
    #[cfg(test)]
    {
        let mut counts = OPEN_COUNTS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *counts.entry(key).or_insert(0) += 1;
    }
    Ok((Arc::clone(&slot), pool))
}

fn evict_stale_pool(slot: &VaultSlot, pool: Arc<VaultPool>) {
    let mut guard = slot.pool.lock().unwrap_or_else(|p| p.into_inner());
    if guard
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, &pool))
    {
        let db_path = pool.db_path.clone();
        // Drop the caller's Arc before clearing the slot so the old pool's
        // SQLite handles close prior to orphaned sidecar cleanup.
        drop(pool);
        clear_stale_pool_locked(&mut guard, &db_path);
    }
}

/// How many times `with_catalog` / `with_catalog_readonly` physically opened
/// the catalog via `ensure_catalog` for this vault.
/// Test-only observer; no counters are maintained in production.
#[cfg(test)]
pub fn catalog_open_count(vault_root: &Path) -> u64 {
    let key = conn_cache_key(vault_root);
    let counts = OPEN_COUNTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    counts.get(&key).copied().unwrap_or(0)
}

/// Drop the cached writer and reader connections for a vault (e.g. before
/// deleting the vault, or after an operation reported the handle as broken).
pub fn evict_catalog_conn(vault_root: &Path) {
    let key = conn_cache_key(vault_root);
    let slot = {
        let mut cache = conn_cache().lock().unwrap_or_else(|p| p.into_inner());
        cache.remove(&key)
    };
    if let Some(slot) = slot {
        let mut guard = slot.pool.lock().unwrap_or_else(|p| p.into_inner());
        *guard = None;
    }
}

/// Run `f` against the vault's persistent catalog writer connection.
///
/// Opens (and migrates) the database only on the first call per vault; later
/// calls reuse the cached handle as long as the on-disk file identity matches.
/// If the file was deleted or atomically replaced externally, the stale handle
/// is evicted automatically and `ensure_catalog` reopens the new database.
pub fn with_catalog<T>(
    vault_root: &Path,
    f: impl FnOnce(&Connection) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let (slot, pool) = get_or_init_pool(vault_root)?;
    let guard = pool.writer.lock().unwrap_or_else(|p| p.into_inner());
    let result = f(&guard);
    if file_identity(&pool.db_path) == Some(pool.identity) {
        pool.record_sidecar_identities();
    }
    drop(guard);
    if result.is_err() && file_identity(&pool.db_path) != Some(pool.identity) {
        evict_stale_pool(&slot, pool);
    }
    result
}

/// Run a read-only query `f` against a dedicated WAL reader connection
/// (`SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON`).
///
/// Concurrent reads never block behind an active `with_catalog` writer (e.g.
/// `rebuild_from_disk`, `embed_cache`, sidecar flush), while sharing the same
/// per-vault initialization and inode-aware auto-eviction as [`with_catalog`].
pub fn with_catalog_readonly<T>(
    vault_root: &Path,
    f: impl FnOnce(&Connection) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let (slot, pool) = get_or_init_pool(vault_root)?;
    let reader = {
        let mut readers = pool.readers.lock().unwrap_or_else(|p| p.into_inner());
        readers.pop()
    };
    let reader = match reader {
        Some(conn) => conn,
        None => open_readonly_conn(&pool.db_path)?,
    };
    let result = f(&reader);
    if file_identity(&pool.db_path) != Some(pool.identity) {
        drop(reader);
        evict_stale_pool(&slot, pool);
    } else if result.is_ok() {
        let mut readers = pool.readers.lock().unwrap_or_else(|p| p.into_inner());
        if readers.len() < MAX_POOLED_READERS {
            readers.push(reader);
        }
    }
    result
}

/// Migration ladder, applied by [`crate::sqlite::run_migrations`] (per-step
/// version re-read, stamping, compatibility check).
const MIGRATION_STEPS: [MigrationStep; SCHEMA_VERSION as usize] = [
    MigrationStep::batch(1, DDL_V1),
    // SQLite ADD COLUMN is not fully batch-safe across existing cols; the
    // v2–v4 entries run one-by-one and ignore duplicate-column errors.
    MigrationStep::script_tolerant(2, MIGRATE_V1_TO_V2),
    MigrationStep::script_tolerant(3, MIGRATE_V2_TO_V3),
    MigrationStep::script_tolerant(4, MIGRATE_V3_TO_V4),
    MigrationStep::script(5, MIGRATE_V4_TO_V5),
    MigrationStep::script(6, MIGRATE_V5_TO_V6),
    MigrationStep::custom(7, migrate_v7),
    MigrationStep::script(8, MIGRATE_V7_TO_V8),
    MigrationStep::script_tolerant(9, MIGRATE_V8_TO_V9),
    MigrationStep::script_tolerant(10, MIGRATE_V9_TO_V10),
    MigrationStep::script_tolerant(11, MIGRATE_V10_TO_V11),
    MigrationStep::batch(12, MIGRATE_V11_TO_V12),
    MigrationStep::script_tolerant(13, MIGRATE_V12_TO_V13),
    MigrationStep::script(14, MIGRATE_V13_TO_V14),
    MigrationStep::custom(15, migrate_v15),
    MigrationStep::script(16, MIGRATE_V15_TO_V16),
];

fn migrate(conn: &Connection) -> Result<(), AppError> {
    crate::sqlite::run_migrations(
        conn,
        crate::sqlite::DbMsgs::CATALOG,
        SCHEMA_VERSION,
        &MIGRATION_STEPS,
        set_schema_version,
    )
}

fn migrate_v15(conn: &Connection) -> Result<(), AppError> {
    // Runs inside `run_migrations`'s `BEGIN IMMEDIATE` transaction, which also
    // stamps version 15 and commits atomically. Checking the column keeps
    // retries safe on partially migrated legacy DBs.
    let has_finished: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('paper_reading_progress') WHERE name='finished')",
        [],
        |row| row.get(0),
    )?;
    if has_finished {
        // v14 inserted finished=0 on ordinary page turns, so a zero cannot
        // reliably clear a legacy mark. Preserve a positive mark from either
        // source without changing the paper's timestamp or its progress.
        conn.execute_batch(
            "UPDATE papers SET is_read = 1
             WHERE is_read = 0 AND path IN
                 (SELECT path FROM paper_reading_progress WHERE finished <> 0);
             ALTER TABLE paper_reading_progress DROP COLUMN finished;",
        )?;
    }
    Ok(())
}

/// v7: data-only migration inside `run_migrations`'s `BEGIN IMMEDIATE`
/// transaction. Legacy writers emitted second precision (`…:00Z`) and bare
/// `to_rfc3339()` (`…+00:00`, variable fractions); those do not string-sort
/// against the canonical millis form (`'+' < '.' < 'Z'`). Rewrite to canonical
/// form; already-canonical and unparseable values pass through untouched
/// (idempotent).
fn migrate_v7(conn: &Connection) -> Result<(), AppError> {
    crate::time::normalize_timestamp_columns(conn, "papers", "path", &["updated_at", "added_at"])
        .map_err(|e| AppError::message(format!("catalog migrate v7 papers: {e}")))?;
    crate::time::normalize_timestamp_columns(conn, "arxiv_rec_state", "id", &["computed_at"])
        .map_err(|e| AppError::message(format!("catalog migrate v7 rec state: {e}")))?;
    Ok(())
}

pub fn schema_version(conn: &Connection) -> Result<i32, AppError> {
    crate::sqlite::read_schema_version(conn, crate::sqlite::DbMsgs::CATALOG)
}

fn set_schema_version(conn: &Connection, version: i32) -> Result<(), AppError> {
    crate::sqlite::write_schema_version(
        conn,
        version,
        MIN_COMPATIBLE_VERSION,
        crate::sqlite::DbMsgs::CATALOG,
    )?;
    conn.execute(
        "INSERT INTO schema_meta(key, value) VALUES('agentero_app', 'agentero')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [],
    )
    .map_err(|e| AppError::message(format!("write agentero_app: {e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn ensure_catalog_creates_schema_current() {
        let dir = env::temp_dir().join(format!("agentero-catalog-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let conn = ensure_catalog(&dir).expect("ensure");
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);

        // v2 columns exist
        let has_pub: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name = 'publication'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_pub, 1);

        // v3 is_read exists
        let has_read: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name = 'is_read'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_read, 1);

        // v4 Zotero sync columns exist
        let has_zotero: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name IN ('zotero_item_id', 'zotero_last_synced')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_zotero, 2);

        // v9 manual code-repo column exists
        let has_code_repo: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name = 'code_repo'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_code_repo, 1);

        // v6 recommendation caches + v8 multi-row discovery runs exist
        let has_rec_tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('embed_cache', 'arxiv_rec_state', 'discovery_runs')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_rec_tables, 3);

        let discovery_runs_ok: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('discovery_runs') WHERE name IN ('key', 'source', 'params_json', 'results_json')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(discovery_runs_ok, 4);

        // Idempotent second open
        drop(conn);
        let conn2 = ensure_catalog(&dir).expect("reopen");
        assert_eq!(schema_version(&conn2).unwrap(), SCHEMA_VERSION);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_v9_without_changing_manual_metadata() {
        let conn = Connection::open_in_memory().unwrap();
        crate::sqlite::run_migrations(
            &conn,
            crate::sqlite::DbMsgs::CATALOG,
            9,
            &MIGRATION_STEPS[..9],
            set_schema_version,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (path, id, type, title, code_repo, added_at, updated_at)
             VALUES ('papers/x', 'x', 'pdf', 'Title', 'https://github.com/foo/bar', 't', 't')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        let links: (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT code_repo, openreview_url FROM papers WHERE path = 'papers/x'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(links, (Some("https://github.com/foo/bar".into()), None));
        migrate(&conn).unwrap();
    }

    #[test]
    fn migrates_v10_to_v11_adds_custom_properties() {
        let conn = Connection::open_in_memory().unwrap();
        crate::sqlite::run_migrations(
            &conn,
            crate::sqlite::DbMsgs::CATALOG,
            10,
            &MIGRATION_STEPS[..10],
            set_schema_version,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (path, id, type, title, added_at, updated_at)
             VALUES ('papers/x', 'x', 'pdf', 'Title', 't', 't')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        let custom_props: String = conn
            .query_row(
                "SELECT custom_props_json FROM papers WHERE path = 'papers/x'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(custom_props, "{}");
        let has_table: bool = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='custom_properties'",
                [],
                |_| Ok(true),
            )
            .unwrap_or(false);
        assert!(has_table);
    }

    /// v1 databases predate the whole migration ladder: build one by hand
    /// (v1 DDL + version stamp + legacy-shaped row) and walk it through every
    /// step — v2…v10 must all land.
    #[test]
    fn migrates_v1_to_current_through_full_ladder() {
        let dir = env::temp_dir().join(format!(
            "agentero-catalog-v1-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(dir.join(".agentero")).unwrap();

        {
            let conn = Connection::open(catalog_db_path(&dir)).unwrap();
            conn.execute_batch(DDL_V1).unwrap();
            conn.execute(
                "INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')",
                [],
            )
            .unwrap();
            // Legacy row: v1 column shape, legacy timestamp spellings (secs
            // precision + bare to_rfc3339) that v7 must normalize.
            conn.execute_batch(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at) VALUES
                 ('papers/1706.03762', '1706.03762', 'article', 'Attention Is All You Need',
                  '2026-08-20T09:00:00Z', '2026-08-21T10:00:00.123456+00:00');",
            )
            .unwrap();
        }

        let conn = ensure_catalog(&dir).expect("migrate v1 to current");
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);

        // v2 Translator columns exist (spot-check a few of the 16).
        let has_v2: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers')
                 WHERE name IN ('creators_json', 'publication', 'volume', 'meta_source')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_v2, 4);
        // v3 read flag + v4 Zotero linkage + v9/v10 links + v11 custom props.
        let has_later_columns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers')
                 WHERE name IN ('is_read', 'zotero_item_id', 'zotero_last_synced', 'code_repo', 'openreview_url', 'custom_props_json')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_later_columns, 6);
        let has_code_repo_manual: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name = 'code_repo_manual'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_code_repo_manual, 1);
        // v5 page-count cache + v6 recommendation caches + v8 discovery runs + v11 custom_properties.
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN
                 ('pdf_page_counts', 'embed_cache', 'arxiv_rec_state', 'discovery_runs', 'custom_properties')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 5);

        // v7 normalized the legacy timestamps in place; the row itself and its
        // legacy `type` spelling survive the data-only migration.
        let (added, updated, title): (String, String, String) = conn
            .query_row(
                "SELECT added_at, updated_at, title FROM papers WHERE path = 'papers/1706.03762'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(added, "2026-08-20T09:00:00.000Z");
        assert_eq!(updated, "2026-08-21T10:00:00.123Z");
        assert_eq!(title, "Attention Is All You Need");

        // Both stamps: current version plus the agentero_app marker.
        let app: String = conn
            .query_row(
                "SELECT value FROM schema_meta WHERE key = 'agentero_app'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(app, "agentero");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_v7_normalizes_legacy_timestamps() {
        let dir = env::temp_dir().join(format!(
            "agentero-catalog-v7-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        {
            let conn = ensure_catalog(&dir).expect("ensure");
            conn.execute_batch(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at) VALUES
                 ('papers/legacy-secs', 'a', 'article', 'A',
                  '2026-08-20T09:00:00Z', '2026-08-21T10:00:00Z'),
                 ('papers/legacy-bare', 'b', 'article', 'B',
                  '2026-08-20T09:00:00.123456+00:00', '2026-08-21T10:00:00.999999+00:00'),
                 ('papers/canonical', 'c', 'article', 'C',
                  '2026-08-20T09:00:00.100Z', '2026-08-21T10:00:00.500Z'),
                 ('papers/garbage', 'd', 'article', 'D', 'not-a-date', 'also not a date');
                 INSERT INTO arxiv_rec_state (id, computed_at, categories_json, results_json)
                 VALUES (1, '2026-08-21T09:00:00+00:00', '[]', '[]');",
            )
            .unwrap();
            // Force a v6 database so the next open replays the v7 migration.
            conn.execute(
                "UPDATE schema_meta SET value = '6' WHERE key = 'schema_version'",
                [],
            )
            .unwrap();
        }

        // Reopening from v6 replays the remaining migrations (v7 normalization,
        // then v8 discovery_runs) up to current.
        let conn = ensure_catalog(&dir).expect("migrate past v6");
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);

        let get = |path: &str, col: &str| {
            let sql = format!("SELECT {col} FROM papers WHERE path = '{path}'");
            conn.query_row(&sql, [], |r| r.get::<_, String>(0)).unwrap()
        };
        // Secs precision → zero-padded millis.
        assert_eq!(
            get("papers/legacy-secs", "updated_at"),
            "2026-08-21T10:00:00.000Z"
        );
        // Bare to_rfc3339 (+00:00, 6-digit fraction) → millis + Z.
        assert_eq!(
            get("papers/legacy-bare", "updated_at"),
            "2026-08-21T10:00:00.999Z"
        );
        assert_eq!(
            get("papers/legacy-bare", "added_at"),
            "2026-08-20T09:00:00.123Z"
        );
        // Already canonical → untouched.
        assert_eq!(
            get("papers/canonical", "updated_at"),
            "2026-08-21T10:00:00.500Z"
        );
        // Unparseable → untouched.
        assert_eq!(get("papers/garbage", "updated_at"), "also not a date");

        let computed: String = conn
            .query_row(
                "SELECT computed_at FROM arxiv_rec_state WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(computed, "2026-08-21T09:00:00.000Z");

        // String ORDER BY is now correct: 10:00:00.999Z > 10:00:00.500Z > 10:00:00.000Z.
        let order: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT path FROM papers WHERE path != 'papers/garbage' ORDER BY updated_at DESC")
                .unwrap();
            stmt.query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            order,
            vec![
                "papers/legacy-bare",
                "papers/canonical",
                "papers/legacy-secs"
            ]
        );

        // Idempotent: re-running the migration must not touch anything.
        conn.execute(
            "UPDATE schema_meta SET value = '6' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
        drop(conn);
        let conn = ensure_catalog(&dir).expect("re-migrate");
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        let get = |path: &str, col: &str| {
            let sql = format!("SELECT {col} FROM papers WHERE path = '{path}'");
            conn.query_row(&sql, [], |r| r.get::<_, String>(0)).unwrap()
        };
        assert_eq!(
            get("papers/legacy-secs", "updated_at"),
            "2026-08-21T10:00:00.000Z"
        );
        assert_eq!(get("papers/garbage", "updated_at"), "also not a date");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_ensure_catalog_migrates_fresh_and_v1_dbs_without_races() {
        use std::sync::{Arc, Barrier};

        for seed_v1 in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            if seed_v1 {
                fs::create_dir_all(dir.path().join(".agentero")).unwrap();
                let conn = Connection::open(catalog_db_path(dir.path())).unwrap();
                conn.execute_batch(DDL_V1).unwrap();
                conn.execute(
                    "INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                     VALUES ('papers/race', 'race', 'article', 'Race Paper',
                             '2026-08-20T09:00:00Z', '2026-08-21T10:00:00+00:00')",
                    [],
                )
                .unwrap();
            }

            let threads = 4usize;
            let barrier = Arc::new(Barrier::new(threads));
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    let root = dir.path().to_path_buf();
                    let b = Arc::clone(&barrier);
                    std::thread::spawn(move || -> Result<i32, AppError> {
                        b.wait();
                        let conn = ensure_catalog(&root)?;
                        schema_version(&conn)
                    })
                })
                .collect();

            for h in handles {
                assert_eq!(h.join().unwrap().unwrap(), SCHEMA_VERSION);
            }

            if seed_v1 {
                let conn = ensure_catalog(dir.path()).unwrap();
                let updated: String = conn
                    .query_row(
                        "SELECT updated_at FROM papers WHERE path = 'papers/race'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(updated, "2026-08-21T10:00:00.000Z");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn atomic_inode_swap_auto_evicts_cached_writer_and_readers() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = catalog_db_path(dir.path());

        // Warm both the cached writer and a pooled read-only connection on inode 1.
        with_catalog(dir.path(), |conn| {
            conn.execute(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                 VALUES ('papers/old', 'old', 'pdf', 'Old', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let old_titles: Vec<String> = with_catalog_readonly(dir.path(), |conn| {
            let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
        assert_eq!(old_titles, vec!["papers/old"]);
        let old_id = file_identity(&db_path).expect("old identity");

        // Build a standalone replacement DB in a separate directory, snapshot via
        // VACUUM INTO a temp file beside catalog.sqlite, then atomically rename it
        // over catalog.sqlite (leaving .is_file() == true the whole time).
        let staging = tempfile::tempdir().unwrap();
        {
            let stage_conn = ensure_catalog(staging.path()).unwrap();
            stage_conn
                .execute(
                    "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                     VALUES ('papers/new', 'new', 'pdf', 'New', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
                    [],
                )
                .unwrap();
            let replacement = dir.path().join(".agentero/catalog.sqlite.replacement");
            stage_conn
                .execute("VACUUM INTO ?1", [replacement.to_str().unwrap()])
                .unwrap();
            drop(stage_conn);
            fs::rename(&replacement, &db_path).unwrap();
        }
        let new_id = file_identity(&db_path).expect("new identity");
        assert_ne!(old_id, new_id, "atomic rename must swap the inode");

        // Read path must detect the swapped inode, evict stale handles, and read the new DB.
        let after_swap: Vec<String> = with_catalog_readonly(dir.path(), |conn| {
            let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
        assert_eq!(after_swap, vec!["papers/new"]);

        // Write path must target the new inode (no ghost writes to unlinked inode).
        with_catalog(dir.path(), |conn| {
            conn.execute(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                 VALUES ('papers/after-swap', 'after', 'pdf', 'After', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let fresh =
            Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let on_disk: Vec<String> = fresh
            .prepare("SELECT path FROM papers ORDER BY path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(on_disk, vec!["papers/after-swap", "papers/new"]);

        evict_catalog_conn(dir.path());
    }

    #[cfg(unix)]
    #[test]
    fn atomic_inode_swap_during_inflight_readonly_cleans_orphaned_wal() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = catalog_db_path(dir.path());

        // Populate inode 1 so its WAL contains committed writes.
        with_catalog(dir.path(), |conn| {
            conn.execute(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                 VALUES ('papers/old-inflight', 'old', 'pdf', 'Old', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let old_id = file_identity(&db_path).expect("old identity");

        // Prepare standalone replacement DB (inode 2) before entering the in-flight read.
        let staging = tempfile::tempdir().unwrap();
        let replacement = dir.path().join(".agentero/catalog.sqlite.replacement");
        {
            let stage_conn = ensure_catalog(staging.path()).unwrap();
            stage_conn
                .execute(
                    "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                     VALUES ('papers/new-inflight', 'new', 'pdf', 'New', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
                    [],
                )
                .unwrap();
            stage_conn
                .execute("VACUUM INTO ?1", [replacement.to_str().unwrap()])
                .unwrap();
        }

        // Swap catalog.sqlite *during* an active with_catalog_readonly call so eviction
        // goes through evict_stale_pool rather than get_or_init_pool's stale check.
        let during_swap: Vec<String> = with_catalog_readonly(dir.path(), |conn| {
            let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            fs::rename(&replacement, &db_path)?;
            Ok(rows)
        })
        .unwrap();
        assert_eq!(during_swap, vec!["papers/old-inflight"]);
        let new_id = file_identity(&db_path).expect("new identity");
        assert_ne!(old_id, new_id, "atomic rename must swap the inode");

        // Next read-only call must see inode 2 cleanly with no stale WAL replay from inode 1.
        let after_swap: Vec<String> = with_catalog_readonly(dir.path(), |conn| {
            let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
        assert_eq!(after_swap, vec!["papers/new-inflight"]);

        // Subsequent write must land on inode 2.
        with_catalog(dir.path(), |conn| {
            conn.execute(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                 VALUES ('papers/post-inflight', 'post', 'pdf', 'Post', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let fresh =
            Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let on_disk: Vec<String> = fresh
            .prepare("SELECT path FROM papers ORDER BY path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(on_disk, vec!["papers/new-inflight", "papers/post-inflight"]);

        evict_catalog_conn(dir.path());
    }

    #[test]
    fn concurrent_wal_readers_complete_while_writer_holds_begin_immediate() {
        use std::sync::{Arc, Barrier};

        let dir = tempfile::tempdir().unwrap();
        with_catalog(dir.path(), |conn| {
            conn.execute(
                "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                 VALUES ('papers/initial', 'init', 'pdf', 'Initial', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        // Readonly connection must enforce query_only.
        let write_err = with_catalog_readonly(dir.path(), |conn| {
            conn.execute("DELETE FROM papers", [])?;
            Ok(())
        })
        .expect_err("with_catalog_readonly must reject writes");
        assert!(
            write_err
                .to_string()
                .to_ascii_lowercase()
                .contains("readonly"),
            "unexpected readonly error: {write_err}"
        );

        let writer_locked = Arc::new(Barrier::new(2));
        let release_writer = Arc::new(Barrier::new(2));
        let w_locked = Arc::clone(&writer_locked);
        let w_release = Arc::clone(&release_writer);
        let writer_root = dir.path().to_path_buf();

        let writer_handle = std::thread::spawn(move || -> Result<(), AppError> {
            with_catalog(&writer_root, |conn| {
                crate::sqlite::write_tx(conn, |tx| {
                    tx.execute(
                        "INSERT INTO papers (path, id, type, title, added_at, updated_at)
                         VALUES ('papers/uncommitted', 'uncommitted', 'pdf', 'Pending', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
                        [],
                    )?;
                    w_locked.wait();
                    w_release.wait();
                    Ok(())
                })
            })
        });

        // Wait until writer holds BOTH pool.writer mutex and BEGIN IMMEDIATE SQLite lock.
        writer_locked.wait();

        // 4 concurrent WAL readers must complete immediately without waiting for writer.
        let reader_handles: Vec<_> = (0..4)
            .map(|_| {
                let root = dir.path().to_path_buf();
                std::thread::spawn(move || -> Result<Vec<String>, AppError> {
                    with_catalog_readonly(&root, |conn| {
                        let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
                        let rows = stmt
                            .query_map([], |r| r.get(0))?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    })
                })
            })
            .collect();

        for h in reader_handles {
            assert_eq!(h.join().unwrap().unwrap(), vec!["papers/initial"]);
        }

        // Release writer so it commits, then verify readers observe the committed row.
        release_writer.wait();
        writer_handle.join().unwrap().unwrap();

        let committed: Vec<String> = with_catalog_readonly(dir.path(), |conn| {
            let mut stmt = conn.prepare("SELECT path FROM papers ORDER BY path")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
        assert_eq!(committed, vec!["papers/initial", "papers/uncommitted"]);

        evict_catalog_conn(dir.path());
    }

    #[test]
    fn opening_vault_a_under_lock_does_not_block_vault_b() {
        use std::sync::{Arc, Barrier};
        use std::time::{Duration, Instant};

        let vault_a = tempfile::tempdir().unwrap();
        let vault_b = tempfile::tempdir().unwrap();

        // Seed Vault A at v1 so `ensure_catalog` must run migrations (and acquire
        // a write lock), then hold an external EXCLUSIVE lock on Vault A.
        fs::create_dir_all(vault_a.path().join(".agentero")).unwrap();
        let locker = Connection::open(catalog_db_path(vault_a.path())).unwrap();
        locker.execute_batch(DDL_V1).unwrap();
        locker
            .execute(
                "INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')",
                [],
            )
            .unwrap();
        locker.execute_batch("BEGIN EXCLUSIVE;").unwrap();

        let started = Arc::new(Barrier::new(2));
        let started_a = Arc::clone(&started);
        let root_a = vault_a.path().to_path_buf();
        let handle_a = std::thread::spawn(move || -> Result<i32, AppError> {
            started_a.wait();
            with_catalog(&root_a, schema_version)
        });

        started.wait();
        // Give Thread A time to enter `ensure_catalog` and block on Vault A's SQLite lock.
        std::thread::sleep(Duration::from_millis(80));

        // Opening brand-new Vault B must succeed immediately while Vault A is blocked.
        let t0 = Instant::now();
        let ver_b = with_catalog(vault_b.path(), schema_version).unwrap();
        let elapsed_b = t0.elapsed();
        assert_eq!(ver_b, SCHEMA_VERSION);
        assert!(
            elapsed_b < Duration::from_secs(1),
            "Vault B open stalled behind Vault A ({elapsed_b:?})"
        );

        // Release Vault A's external lock and verify Thread A finishes cleanly.
        locker.execute_batch("ROLLBACK;").unwrap();
        drop(locker);
        assert_eq!(handle_a.join().unwrap().unwrap(), SCHEMA_VERSION);

        evict_catalog_conn(vault_a.path());
        evict_catalog_conn(vault_b.path());
    }
}
