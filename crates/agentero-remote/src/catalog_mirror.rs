//! Catalog checkout and checkin for remote vaults.
//!
//! SQLite cannot open over SFTP; Host keeps an ephemeral work copy and push-after-write.

use super::catalog_snapshot::CatalogSource;
use agentero_core::error::AppError;
use agentero_core::features::paper::catalog::{
    ensure_catalog, schema_version, with_catalog, SCHEMA_VERSION,
};
use agentero_core::fs::{FsFileMeta, VaultFs, WriteOpts};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const CATALOG_REL: &str = ".agentero/catalog.sqlite";
const CATALOG_WAL_REL: &str = ".agentero/catalog.sqlite-wal";
const CATALOG_TMP_REL: &str = ".agentero/catalog.sqlite.tmp";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoteFileStamp {
    pub size: u64,
    pub mtime: u64,
}

impl From<FsFileMeta> for RemoteFileStamp {
    fn from(m: FsFileMeta) -> Self {
        Self {
            size: m.size,
            mtime: m.mtime,
        }
    }
}

pub struct CatalogMirror {
    work_db: PathBuf,
    source: CatalogSource,
    local_digest: Vec<u8>,
    /// Stamp of the remote file at last successful GET/PUT.
    remote_stamp: RemoteFileStamp,
    pending_sidecars: HashSet<String>,
}

impl CatalogMirror {
    pub fn work_db_path(&self) -> &Path {
        &self.work_db
    }

    /// Download remote catalog (or create empty + migrate if missing), store under `work_root`.
    pub async fn checkout(
        fs: Arc<dyn VaultFs>,
        work_root: &Path,
        source: CatalogSource,
    ) -> Result<Self, AppError> {
        let work_agentero = work_root.join(".agentero");
        std::fs::create_dir_all(&work_agentero)?;
        let work_db = work_agentero.join("catalog.sqlite");

        let stamp = if fs.exists(CATALOG_REL).await? {
            let meta = fs.stat(CATALOG_REL).await?;
            let bytes = source.read().await?;
            std::fs::write(&work_db, &bytes)?;
            RemoteFileStamp::from(meta)
        } else {
            // Initialize empty catalog locally then push as authority on remote.
            if work_db.exists() {
                let _ = std::fs::remove_file(&work_db);
            }
            // ensure_catalog expects vault root (= work_root here)
            let _conn = ensure_catalog(work_root)?;
            // Create remote .agentero and publish atomically via tmp + rename
            let _ = fs.mkdir(".agentero").await;
            let bytes = snapshot_catalog(&work_db)?;
            publish_remote_catalog_atomic(fs.as_ref(), &bytes).await?;
            let meta = fs.stat(CATALOG_REL).await?;
            RemoteFileStamp::from(meta)
        };

        // Migrate the work copy; ensure_catalog also rejects future schemas.
        ensure_catalog(work_root)?;

        let local_digest = Sha256::digest(snapshot_catalog(&work_db)?).to_vec();
        Ok(Self {
            work_db,
            source,
            local_digest,
            remote_stamp: stamp,
            pending_sidecars: HashSet::new(),
        })
    }

    pub fn open(&self) -> Result<Connection, AppError> {
        let conn = Connection::open(&self.work_db)
            .map_err(|e| AppError::message(format!("open work catalog: {e}")))?;
        agentero_core::sqlite::configure_standard(&conn)
            .map_err(|e| AppError::message(format!("pragma: {e}")))?;
        Ok(conn)
    }

    /// Refresh an unchanged work copy without discarding failed/unpublished writes.
    pub async fn refresh(&mut self, fs: Arc<dyn VaultFs>) -> Result<(), AppError> {
        let stamp = RemoteFileStamp::from(fs.stat(CATALOG_REL).await?);
        let bytes = self.source.read().await?;
        let root = self
            .work_db
            .parent()
            .and_then(Path::parent)
            .expect("work catalog root");
        let snapshot = tempfile::NamedTempFile::new()?;
        std::fs::write(snapshot.path(), bytes)?;
        let source =
            Connection::open_with_flags(snapshot.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let version = schema_version(&source)?;
        agentero_core::sqlite::check_schema_compatibility(
            &source,
            agentero_core::sqlite::DbMsgs::CATALOG,
            version,
            SCHEMA_VERSION,
        )?;
        // Serialize the dirty check and restore with existing catalog readers/writers.
        self.local_digest = with_catalog(root, |_| {
            if Sha256::digest(snapshot_catalog(&self.work_db)?).as_slice() != self.local_digest {
                return Err(AppError::message(
                    "work catalog has unpublished changes; retry publishing before refreshing",
                ));
            }
            let mut destination = self.open()?;
            let backup = rusqlite::backup::Backup::new(&source, &mut destination)?;
            if backup.step(-1)? != rusqlite::backup::StepResult::Done {
                return Err(AppError::message(
                    "work catalog is busy; retry refreshing the remote vault",
                ));
            }
            drop(backup);
            drop(destination);
            let _conn = ensure_catalog(root)?;
            Ok(Sha256::digest(snapshot_catalog(&self.work_db)?).to_vec())
        })?;
        self.remote_stamp = stamp;
        Ok(())
    }

    /// Import writes the row while holding the mirror lock, then registers its
    /// sidecar before any caller can publish that row.
    pub fn queue_sidecar(&mut self, path: String) {
        self.pending_sidecars.insert(path);
    }

    fn sidecar_uploads(&self, snapshot_bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, AppError> {
        if self.pending_sidecars.is_empty() {
            return Ok(Vec::new());
        }
        let snapshot = tempfile::NamedTempFile::new()?;
        std::fs::write(snapshot.path(), snapshot_bytes)?;
        let conn = Connection::open_with_flags(snapshot.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        agentero_core::features::paper::catalog::papers::list_all_conn(&conn)?
            .into_iter()
            .filter(|record| self.pending_sidecars.contains(&record.path))
            .map(|record| Ok((record.path.clone(), serde_json::to_vec_pretty(&record)?)))
            .collect()
    }

    /// A disconnect may discard the work copy only when no write arrived
    /// during publishing. Keep it available for an explicit retry otherwise.
    pub async fn push_for_disconnect(&mut self, fs: Arc<dyn VaultFs>) -> Result<(), AppError> {
        self.push(fs).await?;
        if !self.pending_sidecars.is_empty()
            || Sha256::digest(snapshot_catalog(&self.work_db)?).as_slice() != self.local_digest
        {
            return Err(AppError::message(
                "remote catalog changed while publishing; retry disconnecting",
            ));
        }
        Ok(())
    }

    /// Optimistic lock + fail-closed atomic publish (verified tmp upload then
    /// atomic rename on remote; never falls back to non-atomic overwrite).
    pub async fn push(&mut self, fs: Arc<dyn VaultFs>) -> Result<(), AppError> {
        let bytes = snapshot_catalog(&self.work_db)?;
        let digest = Sha256::digest(&bytes).to_vec();
        if digest == self.local_digest && self.pending_sidecars.is_empty() {
            return Ok(());
        }
        // Replacing the main database while its WAL remains can corrupt the catalog.
        if fs.exists(CATALOG_WAL_REL).await? && fs.stat(CATALOG_WAL_REL).await?.size > 0 {
            return Err(AppError::message(
                "remote catalog WAL remains; close remote database connections and reopen the vault before publishing",
            ));
        }
        if fs.exists(CATALOG_REL).await? {
            let meta = fs.stat(CATALOG_REL).await?;
            let stamp = RemoteFileStamp::from(meta);
            if stamp != self.remote_stamp {
                return Err(AppError::message(
                    "remote catalog changed (conflict); reopen the remote vault",
                ));
            }
        }
        // Both payloads come from the same immutable snapshot. Other writers
        // can update the work DB while remote IO is awaiting completion.
        let sidecars = self.sidecar_uploads(&bytes)?;
        for (path, bytes) in &sidecars {
            fs.write(
                &format!("{path}/metadata.json"),
                bytes,
                WriteOpts::default(),
            )
            .await?;
        }
        publish_remote_catalog_atomic(fs.as_ref(), &bytes).await?;
        let meta = fs.stat(CATALOG_REL).await?;
        self.remote_stamp = RemoteFileStamp::from(meta);
        self.local_digest = digest;
        let root = self
            .work_db
            .parent()
            .and_then(Path::parent)
            .expect("work catalog root");
        for path in self.pending_sidecars.clone() {
            let uploaded = sidecars
                .iter()
                .find(|(candidate, _)| candidate == &path)
                .map(|(_, bytes)| bytes);
            let current =
                agentero_core::features::paper::catalog::papers::get_by_path(root, &path)?;
            if current
                .as_ref()
                .map(serde_json::to_vec_pretty)
                .transpose()?
                .is_none_or(|bytes| uploaded == Some(&bytes))
            {
                self.pending_sidecars.remove(&path);
            }
        }
        Ok(())
    }
}

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const SQLITE_MIN_HEADER_LEN: usize = 100;

fn has_valid_sqlite_header(bytes: &[u8]) -> bool {
    bytes.len() >= SQLITE_MIN_HEADER_LEN && bytes.starts_with(SQLITE_HEADER_MAGIC)
}

/// Verify that a staged catalog snapshot has a valid SQLite 3 header and passes
/// `PRAGMA quick_check` before uploading it to the remote vault.
fn verify_sqlite_snapshot(snapshot_path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    if !has_valid_sqlite_header(bytes) {
        return Err(AppError::message(
            "catalog snapshot failed header validation before remote publish",
        ));
    }
    let check_conn = Connection::open_with_flags(snapshot_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let status: String = check_conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|e| AppError::message(format!("catalog snapshot quick_check failed: {e}")))?;
    if status != "ok" {
        return Err(AppError::message(format!(
            "catalog snapshot failed integrity check before remote publish: {status}"
        )));
    }
    Ok(())
}

/// Fail-closed atomic remote catalog publish: upload to `CATALOG_TMP_REL`,
/// verify the uploaded remote byte count, then atomically replace `CATALOG_REL`
/// via `fs.rename` (POSIX `posix-rename@openssh.com` on OpenSSH SFTP servers).
///
/// Never falls back to direct in-place `fs.write(CATALOG_REL, ...)` on failure:
/// a mid-transfer drop would corrupt the authoritative remote database. On any
/// failure, cleans up `CATALOG_TMP_REL` best-effort and returns an error while
/// leaving the remote catalog untouched and the local work copy dirty for retry.
async fn publish_remote_catalog_atomic(fs: &dyn VaultFs, bytes: &[u8]) -> Result<(), AppError> {
    if !has_valid_sqlite_header(bytes) {
        return Err(AppError::message(
            "refusing to publish invalid SQLite catalog payload",
        ));
    }
    fs.write(
        CATALOG_TMP_REL,
        bytes,
        WriteOpts {
            create_parents: true,
        },
    )
    .await
    .map_err(|err| {
        AppError::message(format!(
            "stage remote catalog temp file failed (remote catalog preserved intact; retry publishing): {err}"
        ))
    })?;
    let tmp_meta = match fs.stat(CATALOG_TMP_REL).await {
        Ok(meta) => meta,
        Err(err) => {
            let _ = fs.remove(CATALOG_TMP_REL, false).await;
            return Err(AppError::message(format!(
                "verify staged remote catalog failed (remote catalog preserved intact; retry publishing): {err}"
            )));
        }
    };
    if tmp_meta.size != bytes.len() as u64 {
        let _ = fs.remove(CATALOG_TMP_REL, false).await;
        return Err(AppError::message(format!(
            "staged remote catalog size mismatch (expected {} bytes, got {}; remote catalog preserved intact; retry publishing)",
            bytes.len(),
            tmp_meta.size
        )));
    }
    if let Err(err) = fs.rename(CATALOG_TMP_REL, CATALOG_REL).await {
        let _ = fs.remove(CATALOG_TMP_REL, false).await;
        return Err(AppError::message(format!(
            "atomic remote catalog replace failed (remote catalog preserved intact; retry publishing): {err}"
        )));
    }
    Ok(())
}

/// Read a consistent, standalone SQLite image, including committed WAL pages.
/// VACUUM INTO reads through SQLite's snapshot isolation; reading the source
/// file (even after a checkpoint) would race active writers. The temporary
/// output is owned for this call and cleaned up on success or failure.
pub(super) fn snapshot_catalog(db: &Path) -> Result<Vec<u8>, AppError> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))?;
    let snapshot = tempfile::NamedTempFile::new()?;
    let path = snapshot
        .path()
        .to_str()
        .ok_or_else(|| AppError::message("catalog snapshot path is not valid UTF-8"))?;
    conn.execute("VACUUM INTO ?1", [path])?;
    let bytes = std::fs::read(snapshot.path())?;
    verify_sqlite_snapshot(snapshot.path(), &bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentero_core::features::paper::catalog::evict_catalog_conn;
    use agentero_core::fs::LocalFs;
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct MutatingFs {
        local: LocalFs,
        work: PathBuf,
    }

    #[async_trait::async_trait]
    impl VaultFs for MutatingFs {
        fn caps(&self) -> agentero_core::fs::FsCaps {
            self.local.caps()
        }
        async fn list(&self, p: &str) -> Result<Vec<agentero_core::fs::FsDirEntry>, AppError> {
            self.local.list(p).await
        }
        async fn stat(&self, p: &str) -> Result<FsFileMeta, AppError> {
            self.local.stat(p).await
        }
        async fn read(&self, p: &str) -> Result<Vec<u8>, AppError> {
            self.local.read(p).await
        }
        async fn write(&self, p: &str, bytes: &[u8], opts: WriteOpts) -> Result<(), AppError> {
            if p == "papers/x/metadata.json" {
                agentero_core::features::paper::catalog::papers::set_is_read(
                    &self.work, "papers/x", true,
                )?;
            }
            self.local.write(p, bytes, opts).await
        }
        async fn mkdir(&self, p: &str) -> Result<(), AppError> {
            self.local.mkdir(p).await
        }
        async fn rename(&self, a: &str, b: &str) -> Result<(), AppError> {
            self.local.rename(a, b).await
        }
        async fn remove(&self, p: &str, recursive: bool) -> Result<(), AppError> {
            self.local.remove(p, recursive).await
        }
    }

    #[tokio::test]
    async fn sidecar_and_catalog_share_snapshot_and_retry_inflight_changes() {
        use agentero_core::features::paper::catalog::papers;
        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mut mirror = CatalogMirror::checkout(
            fs.clone(),
            work.path(),
            CatalogSource::Local(remote.path().into()),
        )
        .await
        .unwrap();
        std::fs::create_dir_all(remote.path().join("papers/x")).unwrap();
        let row = papers::PaperRecord::local_pdf("x".into(), "X".into()).at_path("papers/x");
        papers::upsert_paper(work.path(), &row).unwrap();
        mirror.queue_sidecar(row.path.clone());
        let mutating: Arc<dyn VaultFs> = Arc::new(MutatingFs {
            local: LocalFs::new(remote.path()),
            work: work.path().into(),
        });
        assert!(mirror
            .push_for_disconnect(mutating)
            .await
            .unwrap_err()
            .to_string()
            .contains("retry disconnecting"));
        let read_published = || {
            let conn = Connection::open_with_flags(
                remote.path().join(CATALOG_REL),
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            let row = papers::list_all_conn(&conn).unwrap().remove(0);
            let sidecar: serde_json::Value = serde_json::from_slice(
                &std::fs::read(remote.path().join("papers/x/metadata.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(sidecar, serde_json::to_value(&row).unwrap());
            row
        };
        assert!(!read_published().is_read);
        assert!(mirror.pending_sidecars.contains("papers/x"));
        mirror.push(fs).await.unwrap();
        assert!(read_published().is_read);
        assert!(mirror.pending_sidecars.is_empty());
    }

    #[tokio::test]
    async fn catalog_conflict_does_not_touch_pending_sidecar() {
        use agentero_core::features::paper::catalog::papers;
        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mut mirror = CatalogMirror::checkout(
            fs.clone(),
            work.path(),
            CatalogSource::Local(remote.path().into()),
        )
        .await
        .unwrap();
        std::fs::create_dir_all(remote.path().join("papers/x")).unwrap();
        let sidecar = remote.path().join("papers/x/metadata.json");
        std::fs::write(&sidecar, b"remote version").unwrap();
        let row = papers::PaperRecord::local_pdf("x".into(), "X".into()).at_path("papers/x");
        papers::upsert_paper(work.path(), &row).unwrap();
        mirror.queue_sidecar(row.path);
        let conn = Connection::open(remote.path().join(CATALOG_REL)).unwrap();
        conn.execute_batch("CREATE TABLE conflicting_writer(value)")
            .unwrap();
        drop(conn);
        assert!(mirror
            .push(fs)
            .await
            .unwrap_err()
            .to_string()
            .contains("conflict"));
        assert_eq!(std::fs::read(sidecar).unwrap(), b"remote version");
        assert!(mirror.pending_sidecars.contains("papers/x"));
    }

    fn tmp() -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let p = std::env::temp_dir().join(format!("agentero-cmirror-{n}"));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[tokio::test]
    async fn checkout_and_refresh_read_remote_wal_and_protect_unpublished_writes() {
        let value = |conn: &Connection| {
            conn.query_row("SELECT value FROM _probe", [], |r| r.get::<_, String>(0))
                .unwrap()
        };
        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let writer = ensure_catalog(remote.path()).unwrap();
        writer
            .execute_batch(
                "PRAGMA wal_autocheckpoint=0;
            CREATE TABLE _probe(value); INSERT INTO _probe VALUES ('latest');",
            )
            .unwrap();
        let fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mut mirror = CatalogMirror::checkout(
            fs.clone(),
            work.path(),
            CatalogSource::Local(remote.path().into()),
        )
        .await
        .unwrap();
        assert_eq!(
            with_catalog(work.path(), |c| Ok(value(c))).unwrap(),
            "latest"
        );
        // Retain a reader in addition to the cached catalog connection.
        let reader = mirror.open().unwrap();
        writer
            .execute("UPDATE _probe SET value='refreshed'", [])
            .unwrap();
        mirror.refresh(fs.clone()).await.unwrap();
        assert_eq!(value(&reader), "refreshed");
        assert_eq!(
            with_catalog(work.path(), |c| Ok(value(c))).unwrap(),
            "refreshed"
        );
        let remote_wal = std::fs::read(remote.path().join(CATALOG_WAL_REL)).unwrap();
        mirror.push(fs.clone()).await.unwrap();
        assert_eq!(
            std::fs::read(remote.path().join(CATALOG_WAL_REL)).unwrap(),
            remote_wal
        );
        with_catalog(work.path(), |c| {
            c.execute("UPDATE _probe SET value='local'", [])?;
            Ok(())
        })
        .unwrap();
        assert!(mirror
            .push(fs.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("WAL remains"));
        writer
            .execute("UPDATE _probe SET value='remote'", [])
            .unwrap();
        assert!(mirror
            .refresh(fs)
            .await
            .unwrap_err()
            .to_string()
            .contains("unpublished"));
        assert_eq!(value(&reader), "local");
        assert_eq!(value(&writer), "remote");
        evict_catalog_conn(work.path());
    }

    #[tokio::test]
    async fn checkout_creates_and_push_roundtrip() {
        let remote_root = tmp();
        let work = tmp();
        let fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(&remote_root));

        let mut mirror =
            CatalogMirror::checkout(fs.clone(), &work, CatalogSource::Local(remote_root.clone()))
                .await
                .unwrap();
        assert!(mirror.work_db_path().is_file());
        let initial_remote = Connection::open_with_flags(
            remote_root.join(CATALOG_REL),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(schema_version(&initial_remote).unwrap(), SCHEMA_VERSION);
        drop(initial_remote);

        // Keep the WAL writer alive throughout both pushes: closing the last
        // connection would checkpoint and let a raw-main-file copy pass.
        let writer = mirror.open().unwrap();
        writer
            .execute_batch(
                "PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE _probe(x INTEGER);
             INSERT INTO _probe VALUES (1);",
            )
            .unwrap();
        let mode: String = writer
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        assert!(
            std::fs::metadata(work.join(".agentero/catalog.sqlite-wal"))
                .unwrap()
                .len()
                > 0
        );

        // A separate snapshot sees committed data, never the in-flight insert.
        writer
            .execute_batch("BEGIN IMMEDIATE; INSERT INTO _probe VALUES (2);")
            .unwrap();
        mirror.push(fs.clone()).await.unwrap();
        let pulled_work = tmp();
        let pulled = CatalogMirror::checkout(
            fs.clone(),
            &pulled_work,
            CatalogSource::Local(remote_root.clone()),
        )
        .await
        .unwrap();
        let reader = pulled.open().unwrap();
        assert_eq!(
            reader
                .query_row("SELECT sum(x) FROM _probe", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(schema_version(&reader).unwrap(), SCHEMA_VERSION);
        drop(reader);
        writer.execute_batch("COMMIT;").unwrap();

        mirror.push(fs.clone()).await.unwrap();
        let pulled_again_work = tmp();
        let pulled_again = CatalogMirror::checkout(
            fs.clone(),
            &pulled_again_work,
            CatalogSource::Local(remote_root.clone()),
        )
        .await
        .unwrap();
        let reader = pulled_again.open().unwrap();
        assert_eq!(
            reader
                .query_row("SELECT sum(x) FROM _probe", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            reader
                .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        drop(reader);
        drop(writer);

        // Conflict detection for a pending local write
        mirror
            .open()
            .unwrap()
            .execute("INSERT INTO _probe VALUES (4)", [])
            .unwrap();
        std::fs::write(
            remote_root.join(".agentero/catalog.sqlite"),
            b"not-a-real-db-but-different-size-xxxxxx",
        )
        .unwrap();
        // Fix size: write longer content
        let err = mirror.push(fs).await.unwrap_err();
        assert!(err.to_string().contains("conflict") || err.to_string().contains("changed"));

        let _ = std::fs::remove_dir_all(&remote_root);
        let _ = std::fs::remove_dir_all(&work);
        let _ = std::fs::remove_dir_all(&pulled_work);
        let _ = std::fs::remove_dir_all(&pulled_again_work);
    }

    #[tokio::test]
    async fn open_applies_standard_pragmas_including_busy_timeout_and_wal() {
        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mirror =
            CatalogMirror::checkout(fs, work.path(), CatalogSource::Local(remote.path().into()))
                .await
                .unwrap();

        let conn = mirror.open().unwrap();
        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(busy_timeout, 5000);
        assert_eq!(journal_mode, "wal");
        assert_eq!(foreign_keys, 1);
    }

    struct FaultInjectFs {
        local: LocalFs,
        fail_catalog_rename: std::sync::atomic::AtomicBool,
        truncate_catalog_tmp: std::sync::atomic::AtomicBool,
        direct_catalog_writes: std::sync::atomic::AtomicUsize,
        rename_attempts: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl VaultFs for FaultInjectFs {
        fn caps(&self) -> agentero_core::fs::FsCaps {
            self.local.caps()
        }
        async fn list(&self, p: &str) -> Result<Vec<agentero_core::fs::FsDirEntry>, AppError> {
            self.local.list(p).await
        }
        async fn stat(&self, p: &str) -> Result<FsFileMeta, AppError> {
            self.local.stat(p).await
        }
        async fn read(&self, p: &str) -> Result<Vec<u8>, AppError> {
            self.local.read(p).await
        }
        async fn write(&self, p: &str, bytes: &[u8], opts: WriteOpts) -> Result<(), AppError> {
            use std::sync::atomic::Ordering;
            if p == CATALOG_REL {
                self.direct_catalog_writes.fetch_add(1, Ordering::SeqCst);
            }
            if p == CATALOG_TMP_REL && self.truncate_catalog_tmp.load(Ordering::SeqCst) {
                let half = bytes.len() / 2;
                return self.local.write(p, &bytes[..half], opts).await;
            }
            self.local.write(p, bytes, opts).await
        }
        async fn mkdir(&self, p: &str) -> Result<(), AppError> {
            self.local.mkdir(p).await
        }
        async fn rename(&self, a: &str, b: &str) -> Result<(), AppError> {
            use std::sync::atomic::Ordering;
            if a == CATALOG_TMP_REL && b == CATALOG_REL {
                self.rename_attempts.fetch_add(1, Ordering::SeqCst);
                if self.fail_catalog_rename.load(Ordering::SeqCst) {
                    return Err(AppError::message("injected SFTP rename failure"));
                }
            }
            self.local.rename(a, b).await
        }
        async fn remove(&self, p: &str, recursive: bool) -> Result<(), AppError> {
            self.local.remove(p, recursive).await
        }
    }

    #[tokio::test]
    async fn push_rename_failure_fails_closed_preserves_remote_db_and_retries_cleanly() {
        use agentero_core::features::paper::catalog::papers;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let healthy_fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mut mirror = CatalogMirror::checkout(
            healthy_fs.clone(),
            work.path(),
            CatalogSource::Local(remote.path().into()),
        )
        .await
        .unwrap();

        // Publish an initial committed paper to remote so remote DB has known data.
        std::fs::create_dir_all(remote.path().join("papers/initial")).unwrap();
        let initial = papers::PaperRecord::local_pdf("init".into(), "Initial".into())
            .at_path("papers/initial");
        papers::upsert_paper(work.path(), &initial).unwrap();
        mirror.push(healthy_fs.clone()).await.unwrap();

        let original_remote_bytes = std::fs::read(remote.path().join(CATALOG_REL)).unwrap();

        // Mutate local work DB and queue sidecar, then fail rename mid-push.
        std::fs::create_dir_all(remote.path().join("papers/pending")).unwrap();
        let pending = papers::PaperRecord::local_pdf("pend".into(), "Pending".into())
            .at_path("papers/pending");
        papers::upsert_paper(work.path(), &pending).unwrap();
        mirror.queue_sidecar(pending.path.clone());

        let fault_fs = Arc::new(FaultInjectFs {
            local: LocalFs::new(remote.path()),
            fail_catalog_rename: AtomicBool::new(true),
            truncate_catalog_tmp: AtomicBool::new(false),
            direct_catalog_writes: AtomicUsize::new(0),
            rename_attempts: AtomicUsize::new(0),
        });
        let fault_dyn: Arc<dyn VaultFs> = fault_fs.clone();
        let err = mirror.push(fault_dyn.clone()).await.unwrap_err();
        assert!(
            err.to_string()
                .contains("atomic remote catalog replace failed")
                && err.to_string().contains("preserved intact"),
            "unexpected error: {err}"
        );

        // Must NEVER fall back to non-atomic direct overwrite of CATALOG_REL.
        assert_eq!(fault_fs.rename_attempts.load(Ordering::SeqCst), 1);
        assert_eq!(fault_fs.direct_catalog_writes.load(Ordering::SeqCst), 0);
        // Remote catalog.sqlite must be byte-for-byte intact and temp file cleaned up.
        assert_eq!(
            std::fs::read(remote.path().join(CATALOG_REL)).unwrap(),
            original_remote_bytes
        );
        assert!(!remote.path().join(CATALOG_TMP_REL).exists());
        // Local mirror must still be dirty (pending sidecar + unchanged local_digest).
        assert!(mirror.pending_sidecars.contains("papers/pending"));
        let remote_conn = Connection::open_with_flags(
            remote.path().join(CATALOG_REL),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(
            remote_conn
                .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        let paths: Vec<String> = papers::list_all_conn(&remote_conn)
            .unwrap()
            .into_iter()
            .map(|p| p.path)
            .collect();
        assert_eq!(paths, vec!["papers/initial"]);
        drop(remote_conn);

        // Clear fault and retry push: must succeed cleanly and publish the pending write.
        fault_fs.fail_catalog_rename.store(false, Ordering::SeqCst);
        mirror.push(fault_dyn).await.unwrap();
        assert_eq!(fault_fs.rename_attempts.load(Ordering::SeqCst), 2);
        assert_eq!(fault_fs.direct_catalog_writes.load(Ordering::SeqCst), 0);
        assert!(mirror.pending_sidecars.is_empty());

        let remote_conn = Connection::open_with_flags(
            remote.path().join(CATALOG_REL),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(
            remote_conn
                .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        let mut paths: Vec<String> = papers::list_all_conn(&remote_conn)
            .unwrap()
            .into_iter()
            .map(|p| p.path)
            .collect();
        paths.sort();
        assert_eq!(paths, vec!["papers/initial", "papers/pending"]);
        evict_catalog_conn(work.path());
    }

    #[tokio::test]
    async fn push_rejects_truncated_remote_temp_before_rename() {
        use agentero_core::features::paper::catalog::papers;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let remote = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let healthy_fs: Arc<dyn VaultFs> = Arc::new(LocalFs::new(remote.path()));
        let mut mirror = CatalogMirror::checkout(
            healthy_fs.clone(),
            work.path(),
            CatalogSource::Local(remote.path().into()),
        )
        .await
        .unwrap();
        let original_remote_bytes = std::fs::read(remote.path().join(CATALOG_REL)).unwrap();

        let row = papers::PaperRecord::local_pdf("t".into(), "Trunc".into()).at_path("papers/t");
        papers::upsert_paper(work.path(), &row).unwrap();

        let fault_fs = Arc::new(FaultInjectFs {
            local: LocalFs::new(remote.path()),
            fail_catalog_rename: AtomicBool::new(false),
            truncate_catalog_tmp: AtomicBool::new(true),
            direct_catalog_writes: AtomicUsize::new(0),
            rename_attempts: AtomicUsize::new(0),
        });
        let fault_dyn: Arc<dyn VaultFs> = fault_fs.clone();
        let err = mirror.push(fault_dyn).await.unwrap_err();
        assert!(
            err.to_string().contains("size mismatch"),
            "unexpected error: {err}"
        );
        assert_eq!(fault_fs.rename_attempts.load(Ordering::SeqCst), 0);
        assert_eq!(fault_fs.direct_catalog_writes.load(Ordering::SeqCst), 0);
        assert_eq!(
            std::fs::read(remote.path().join(CATALOG_REL)).unwrap(),
            original_remote_bytes
        );
        assert!(!remote.path().join(CATALOG_TMP_REL).exists());
        evict_catalog_conn(work.path());
    }
}
