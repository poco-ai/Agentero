//! A transfer commits its destination first. Source rows remain authoritative
//! until a verified copy and the destination transaction are durable. After
//! interruption we may have two copies, but never need to guess which to delete.

use crate::error::AppError;
use crate::features::vault::files;
use crate::fs::{json_store_with, AtomicOpts};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MOVES: &str = ".agentero/paper-moves";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Intent {
    from: String,
    destination_vault: PathBuf,
    to: String,
    papers: BTreeMap<String, String>,
    stage: PathBuf,
    digest: Option<[u8; 32]>,
    phase: Phase,
}

#[derive(Serialize, Deserialize)]
enum Phase {
    Copying,
    Published,
    DestinationCommitted,
    SourceRetired,
}

impl Intent {
    fn save(&self, dir: &Path) -> Result<(), AppError> {
        json_store_with(
            &dir.join("intent.json"),
            self,
            &AtomicOpts {
                sync_file: true,
                ..AtomicOpts::OWNER_ONLY
            },
        )?;
        sync_directory(dir)
    }
}

fn sync_directory(path: &Path) -> Result<(), AppError> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(super) fn publish(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(any(target_vendor = "apple", target_os = "linux", target_os = "android"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?;
        Ok(())
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
    {
        if to.try_exists()? {
            return Err(std::io::ErrorKind::AlreadyExists.into());
        }
        fs::rename(from, to)
    }
}

fn fingerprint(root: &Path) -> Result<[u8; 32], AppError> {
    let mut sum = Sha256::new();
    let mut buf = vec![0u8; 65536];
    for item in walkdir::WalkDir::new(root).sort_by_file_name() {
        let item = item.map_err(|e| AppError::message(e.to_string()))?;
        let path = item.path();
        let rel = path
            .strip_prefix(root)
            .map_err(|_| AppError::message("Unexpected transfer path"))?;
        let name = rel.as_os_str().as_encoded_bytes();
        sum.update((name.len() as u64).to_le_bytes());
        sum.update(name);
        if item.file_type().is_file() {
            sum.update(b"f");
            let mut file = fs::File::open(path)?;
            let mut hash = Sha256::new();
            loop {
                let n = file.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            sum.update(hash.finalize());
        } else if item.file_type().is_symlink() {
            sum.update(b"l");
            sum.update(Sha256::digest(
                fs::read_link(path)?.as_os_str().as_encoded_bytes(),
            ));
        } else if item.file_type().is_dir() {
            sum.update(b"d");
        } else {
            return Err(AppError::message("Unsupported entry in paper directory"));
        }
    }
    Ok(sum.finalize().into())
}

fn paper_ids(
    conn: &Connection,
    schema: &str,
    path: &str,
) -> Result<BTreeMap<String, String>, AppError> {
    let mut query = conn.prepare(&format!(
        "SELECT path,id FROM {schema}.papers WHERE path=?1 OR instr(path, ?1 || '/') = 1"
    ))?;
    let rows = query.query_map([path], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn recovery_error(dir: &Path, reason: impl std::fmt::Display) -> AppError {
    AppError::domain(
        "recovery_required",
        format!(
            "Paper transfer interrupted ({reason}). Check both Vaults and {}",
            dir.display()
        ),
    )
}

// The caller holds an immediate transaction on both databases. Write only
// the destination in it. Verify source ownership again before retirement.
pub(super) fn finish(
    tx: rusqlite::Transaction<'_>,
    conn: &Connection,
    source: &Path,
    from: &str,
    dest: &Path,
    to: &str,
) -> Result<(), AppError> {
    let path = source.join(from);
    files::require_canonical(&source.canonicalize()?, from, &path.canonicalize()?)?;
    let dest = dest.canonicalize()?;
    let target = files::contained_write_target(&dest, to)?;
    files::require_canonical(&dest, to, &target)?;
    let parent = target
        .parent()
        .ok_or_else(|| AppError::message("Missing target parent"))?;
    fs::create_dir_all(parent)?;
    if path.is_symlink() || parent.canonicalize()?.starts_with(path.canonicalize()?) {
        return Err(AppError::message("Invalid paper transfer path"));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let dir = source.join(MOVES).join(&id);
    let stage = parent.join(format!(".agentero-move-{id}"));
    let backup = dir.join("paper");
    for table in ["papers", "paper_reading_progress", "pdf_page_counts"] {
        tx.execute(&format!("CREATE TEMP TABLE prior_{table} AS SELECT * FROM origin.{table} WHERE path=?1 OR instr(path, ?1 || '/') = 1"),params![from])?;
    }

    let mut intent = Intent {
        from: from.to_owned(),
        destination_vault: dest,
        to: to.to_owned(),
        papers: paper_ids(&tx, "origin", from)?,
        stage: stage.clone(),
        digest: None,
        phase: Phase::Copying,
    };
    fs::create_dir_all(source.join(MOVES))?;
    if source.join(MOVES).canonicalize()? != source.canonicalize()?.join(MOVES) {
        return Err(AppError::message("Invalid paper move store"));
    }
    fs::create_dir(&dir)?;
    sync_directory(&source.join(MOVES))?;
    sync_directory(&source.join(".agentero"))?;
    let lock = fs::File::create_new(dir.join("lock"))?;
    lock.lock()?;
    intent.save(&dir)?;
    let result = (|| -> Result<(), AppError> {
        fs::create_dir(&stage)?;
        copy_dir_all(&path, &stage)?;
        let digest = fingerprint(&stage)?;
        if digest != fingerprint(&path)? {
            return Err(AppError::message("Paper changed during copy"));
        }
        publish(&stage, &target)?;
        for ancestor in parent
            .ancestors()
            .take_while(|p| p.starts_with(&intent.destination_vault))
        {
            sync_directory(ancestor)?;
        }
        intent.digest = Some(digest);
        intent.phase = Phase::Published;
        intent.save(&dir)?;
        tx.commit()?;
        intent.phase = Phase::DestinationCommitted;
        intent.save(&dir)?;
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        for table in ["papers", "paper_reading_progress", "pdf_page_counts"] {
            let changed: bool = tx.query_row(
                &format!(
                    "WITH current AS (
                SELECT * FROM origin.{table} WHERE path=?1 OR instr(path, ?1 || '/') = 1)
                SELECT EXISTS(SELECT * FROM prior_{table} EXCEPT SELECT * FROM current)
                    OR EXISTS(SELECT * FROM current EXCEPT SELECT * FROM prior_{table})"
                ),
                params![from],
                |row| row.get(0),
            )?;
            if changed {
                return Err(AppError::message("Paper metadata changed after copy"));
            }
        }
        if paper_ids(&tx, "main", to)?
            != intent
                .papers
                .iter()
                .map(|(path, id)| (format!("{to}{}", &path[from.len()..]), id.clone()))
                .collect()
            || fingerprint(&target)? != digest
        {
            return Err(AppError::message("Paper changed after copy"));
        }
        {
            let _guard = crate::fs::EDIT_COMMIT
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            publish(&path, &backup)?;
        }
        sync_directory(&dir)?;
        sync_directory(path.parent().expect("paper path under Vault"))?;
        if fingerprint(&backup)? != digest {
            return Err(AppError::message("Source changed after copy"));
        }
        for table in ["paper_reading_progress", "pdf_page_counts", "papers"] {
            tx.execute(
                &format!(
                    "DELETE FROM origin.{table} WHERE path IN (SELECT path FROM prior_papers)"
                ),
                [],
            )?;
        }
        tx.commit()?;
        intent.phase = Phase::SourceRetired;
        intent.save(&dir)?;
        // A non-cooperating editor can still modify an already-open file.
        // Leave a changed backup intact even if the catalog commit succeeded.
        if fingerprint(&target)? != digest || fingerprint(&backup)? != digest {
            return Err(AppError::message("Files changed before backup cleanup"));
        }
        fs::remove_dir_all(&backup)?;
        Ok(())
    })();
    if let Err(error) = result {
        if backup.exists() && matches!(intent.phase, Phase::DestinationCommitted) {
            let _ = publish(&backup, &path);
        }
        return Err(recovery_error(&dir, error));
    }
    drop(lock);
    fs::remove_file(dir.join("intent.json"))?;
    fs::remove_file(dir.join("lock"))?;
    fs::remove_dir(&dir)?;
    Ok(())
}

// Never follow paths into a second Vault from a file supplied by a Vault.
// Restore only a verified local backup whose original catalog rows remain.
pub(super) fn recover(vault: &Path, conn: &Connection) -> Result<(), AppError> {
    let root = vault.join(MOVES);
    if !root.try_exists()? {
        return Ok(());
    }
    let vault = vault.canonicalize()?;
    if root.canonicalize()? != vault.join(MOVES) {
        return Err(recovery_error(&root, "invalid store"));
    }
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        let dir = entry.path();
        if !entry.file_type()?.is_dir()
            || uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err()
        {
            continue;
        }
        let record = dir.join("intent.json");
        if !record.is_file() || record.is_symlink() {
            continue;
        }
        if dir.join("lock").is_symlink() {
            continue;
        }
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.join("lock"))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => continue,
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        let intent: Intent = serde_json::from_slice(&fs::read(record)?)?;
        let backup = dir.join("paper");
        let from = files::relative_path(&intent.from)?;
        files::reject_segments(&from)?;
        if from.starts_with("papers/")
            && matches!(intent.phase, Phase::DestinationCommitted)
            && backup.is_dir()
            && !backup.is_symlink()
            && !vault.join(&from).try_exists()?
            && !intent.papers.is_empty()
            && paper_ids(conn, "main", &from)? == intent.papers
            && Some(fingerprint(&backup)?) == intent.digest
        {
            let target = files::contained_write_target(&vault, &from)?;
            files::require_canonical(&vault, &from, &target)?;
            publish(&backup, &target)?;
        }
        log::warn!(target:"agentero::catalog","{}",recovery_error(&dir,"check duplicate copies"));
    }
    Ok(())
}
fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), AppError> {
    if !src.is_dir() {
        return Err(AppError::message(format!(
            "source is not a directory: {}",
            src.display()
        )));
    }
    std::fs::create_dir_all(dst)?;
    for entry in walkdir::WalkDir::new(src).contents_first(true) {
        let entry = entry.map_err(|e| AppError::message(e.to_string()))?;
        let rel = entry
            .path()
            .strip_prefix(src)
            .map_err(|_| AppError::message("walkdir entry outside source"))?;
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            std::fs::create_dir_all(&target)?;
            sync_directory(&target)?;
        } else if entry.file_type().is_file() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = fs::File::create_new(&target)?;
            std::io::copy(&mut fs::File::open(entry.path())?, &mut file)?;
            file.set_permissions(fs::metadata(entry.path())?.permissions())?;
            file.sync_all()?;
        } else if entry.file_type().is_symlink() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::symlink;
                let link_target = std::fs::read_link(entry.path())?;
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                symlink(link_target, &target)?;
            }
            #[cfg(not(unix))]
            {
                return Err(AppError::domain("unsupported_link","Cannot migrate a paper containing symbolic links across volumes on this platform"));
            }
        }
    }
    Ok(())
}
