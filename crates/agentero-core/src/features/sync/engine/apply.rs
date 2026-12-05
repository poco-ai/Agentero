use super::{
    blob_key, gunzip_limited, local, snapshot, AppError, FileEntry, MergePlan, Progress,
    RemoteStore, SyncOutcome,
};
use futures_util::stream::{self, StreamExt, TryStreamExt};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{collections::BTreeMap, fs, io::Write, path::Path};

/// Concurrent blob GETs per pass. Object stores (R2/S3) and the official
/// cloud scale fine, and the request count is unchanged — only the network
/// round-trips overlap.
const DOWNLOAD_CONCURRENCY: usize = 16;

pub(super) struct PreparedLocal {
    /// Staged files are closed as soon as their bytes land (`TempPath`), so a
    /// large download plan does not keep one descriptor open per file; the
    /// process limit on macOS GUI apps is 256.
    writes: Vec<(String, tempfile::TempPath)>,
}

pub(super) async fn prepare_local<S: RemoteStore>(
    vault: &Path,
    client: &S,
    plan: &MergePlan,
    scanned: &BTreeMap<String, FileEntry>,
    progress: Progress<'_>,
) -> Result<PreparedLocal, AppError> {
    let mut writes = Vec::new();
    for (from, to) in &plan.preserve_local {
        verify_local_unchanged(vault, from, scanned.get(from))?;
        let staged = local::stage_file(vault)?;
        fs::copy(vault.join(from), staged.path())?;
        if snapshot::hash_file(staged.path())? != plan.merged[to].hash {
            return Err(AppError::message(format!("{from} changed during sync")));
        }
        writes.push((to.clone(), staged.into_temp_path()));
    }
    if !plan.downloads.is_empty() {
        // Sliding window via the standard `buffer_unordered`: exactly
        // DOWNLOAD_CONCURRENCY fetches are in flight at any moment and one
        // slow blob never idles the other slots. Each slot carries only the
        // network GET — as soon as bytes land, gunzip + hash verification run
        // on the blocking pool and staging happens locally, so CPU work never
        // holds a download slot. Verified bytes also go into the
        // hash-addressed download cache, so a pass that dies mid-download
        // resumes from what already landed instead of re-fetching. The first
        // failure cancels the pass: nothing is published or applied.
        //
        // The stream yields owned entries and the closure captures the store
        // by shared reference, so its boxed future's lifetime is the
        // function's own — a closure parameter borrowing the entry would
        // force a higher-ranked obligation that rustc's release check
        // rejects (`FnOnce is not general enough`).
        let total = plan.downloads.len();
        let done = AtomicUsize::new(0);
        let fetched = stream::iter(plan.downloads.iter().cloned())
            .map(|(rel, entry)| fetch_boxed(client, vault, progress, &done, total, rel, entry))
            .buffer_unordered(DOWNLOAD_CONCURRENCY)
            .try_collect::<Vec<_>>()
            .await?;
        writes.extend(fetched);
    }
    Ok(PreparedLocal { writes })
}

/// Box the generic fetch future into a trait object so the stream pipeline
/// sees one concrete item type.
#[allow(clippy::type_complexity)]
fn fetch_boxed<'a, S: RemoteStore>(
    client: &'a S,
    vault: &'a Path,
    progress: Progress<'a>,
    done: &'a AtomicUsize,
    total: usize,
    rel: String,
    entry: FileEntry,
) -> Pin<Box<dyn Future<Output = Result<(String, tempfile::TempPath), AppError>> + Send + 'a>> {
    Box::pin(fetch_and_stage(
        client, vault, progress, done, total, rel, entry,
    ))
}

/// One entry of the download pipeline: reuse the resume cache when it already
/// holds this blob (a previously interrupted pass), otherwise GET the blob —
/// the concurrency slot is freed as soon as bytes land — then gunzip +
/// hash-verify on the blocking pool, record the verified bytes for resumption,
/// and stage to a temp file locally.
async fn fetch_and_stage<S: RemoteStore>(
    client: &S,
    vault: &Path,
    progress: Progress<'_>,
    done: &AtomicUsize,
    total: usize,
    rel: String,
    entry: FileEntry,
) -> Result<(String, tempfile::TempPath), AppError> {
    let advance = || progress("download", done.fetch_add(1, Ordering::Relaxed) + 1, total);
    let cached = local::download_cache_file(vault, &entry.hash);
    if let Some(raw) = read_cached(&cached, &entry).await? {
        let mut staged = local::stage_file(vault)?;
        staged.write_all(&raw)?;
        advance();
        return Ok((rel, staged.into_temp_path()));
    }
    let (bytes, _) = client
        .get(&blob_key(&entry.hash))
        .await?
        .ok_or_else(|| AppError::message(format!("blob missing for {rel}")))?;
    let size = entry.size;
    let hash = entry.hash.clone();
    let rel_corrupt = rel.clone();
    let decoded = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, AppError> {
        let raw = gunzip_limited(&bytes, size)?;
        if raw.len() as u64 != size || snapshot::hash_bytes(&raw) != hash {
            return Err(AppError::message(format!("blob corrupt for {rel_corrupt}")));
        }
        Ok(raw)
    })
    .await
    .map_err(|e| AppError::message(format!("download worker: {e}")))??;
    local::store_download(vault, &entry.hash, &decoded)?;
    let mut staged = local::stage_file(vault)?;
    staged.write_all(&decoded)?;
    advance();
    Ok((rel, staged.into_temp_path()))
}

/// Read and verify one cached download. `Ok(None)` means stale or corrupt
/// (the entry is dropped); the caller refetches.
async fn read_cached(path: &Path, entry: &FileEntry) -> Result<Option<Vec<u8>>, AppError> {
    if !path.exists() {
        return Ok(None);
    }
    let size = entry.size;
    let hash = entry.hash.clone();
    let path = path.to_path_buf();
    let verified = tokio::task::spawn_blocking(move || {
        let Ok(bytes) = fs::read(&path) else {
            return Ok(None);
        };
        if bytes.len() as u64 == size && snapshot::hash_bytes(&bytes) == hash {
            return Ok(Some(bytes));
        }
        // A stale entry can only come from external tampering with the cache;
        // drop it and let the fetch replace the file.
        let _ = fs::remove_file(&path);
        Ok::<_, AppError>(None)
    })
    .await
    .map_err(|e| AppError::message(format!("cache worker: {e}")))?;
    verified
}

impl PreparedLocal {
    pub(super) fn apply(
        self,
        vault: &Path,
        plan: &MergePlan,
        scanned: &BTreeMap<String, FileEntry>,
        outcome: &mut SyncOutcome,
    ) -> Result<(), AppError> {
        let mut dirs = std::collections::BTreeSet::new();
        for (rel, _) in &self.writes {
            check_parents(vault, rel)?;
            let target = vault.join(rel);
            if fs::symlink_metadata(&target).is_ok_and(|meta| meta.is_dir()) {
                for item in walkdir::WalkDir::new(&target).follow_root_links(false) {
                    let item = item.map_err(|e| AppError::message(e.to_string()))?;
                    if item.file_type().is_dir() {
                        dirs.insert(item.into_path());
                        continue;
                    }
                    let child = item
                        .path()
                        .strip_prefix(vault)
                        .expect("vault descendant")
                        .to_string_lossy()
                        .replace('\\', "/");
                    if !item.file_type().is_file()
                        || plan.delete_local.binary_search(&child).is_err()
                    {
                        return Err(AppError::message(format!(
                            "cannot replace {rel}: local item {child} must be kept"
                        )));
                    }
                }
            }
        }
        if !self.writes.is_empty() || !plan.delete_local.is_empty() {
            local::mark_catalog_dirty(vault)?;
        }
        for rel in &plan.delete_local {
            verify_local_unchanged(vault, rel, scanned.get(rel))?;
            fs::remove_file(vault.join(rel))?;
            outcome.deleted_local += 1;
        }
        for dir in dirs.iter().rev() {
            fs::remove_dir(dir)?;
        }
        for (rel, staged) in self.writes {
            verify_local_unchanged(vault, &rel, scanned.get(&rel))?;
            let target = vault.join(&rel);
            fs::create_dir_all(target.parent().expect("vault descendant"))?;
            if scanned.contains_key(&rel) {
                staged.persist(&target)
            } else {
                staged.persist_noclobber(&target)
            }
            .or_else(|error| {
                if error.error.kind() != std::io::ErrorKind::CrossesDevices {
                    return Err(error.error);
                }
                let sibling = tempfile::Builder::new()
                    .suffix(".tmp")
                    .tempfile_in(target.parent().expect("vault descendant"))?;
                fs::copy(&error.path, sibling.path())?;
                if scanned.contains_key(&rel) {
                    sibling.persist(&target)
                } else {
                    sibling.persist_noclobber(&target)
                }
                .map(|_| ())
                .map_err(|e| e.error)
            })?;
        }
        outcome.downloaded += plan.downloads.len();
        outcome
            .conflict_copies
            .extend_from_slice(&plan.conflict_copies);
        // Everything downloaded this pass is on disk now; the resume
        // checkpoint is spent. A failure above keeps it for the retry.
        if !plan.downloads.is_empty() {
            local::clear_download_cache(vault)?;
        }
        Ok(())
    }
}

fn check_parents(vault: &Path, rel: &str) -> Result<(), AppError> {
    for (offset, _) in rel.match_indices('/') {
        match fs::symlink_metadata(vault.join(&rel[..offset])) {
            Ok(meta) if meta.is_symlink() => {
                return Err(AppError::message(format!("symlink parent of {rel}")))
            }
            Ok(meta) if !meta.is_dir() => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
            _ => (),
        }
    }
    Ok(())
}

/// Recheck after network I/O before applying a plan based on the initial scan.
fn verify_local_unchanged(
    vault: &Path,
    rel: &str,
    scanned: Option<&FileEntry>,
) -> Result<(), AppError> {
    check_parents(vault, rel)?;
    let path = vault.join(rel);
    let unchanged = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => scanned.is_none(),
        Err(error) => return Err(error.into()),
        Ok(meta) => match scanned {
            Some(entry) if meta.is_file() && meta.len() == entry.size => {
                snapshot::hash_file(&path)? == entry.hash
            }
            _ => false,
        },
    };
    if unchanged {
        return Ok(());
    }
    Err(AppError::message(format!(
        "{rel} changed during sync; run sync again"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::sync::store::RemoteStore;
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicUsize;

    /// Store that only counts GETs; its bodies come from the caller.
    struct CountingStore {
        gets: AtomicUsize,
        blobs: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
    }

    impl CountingStore {
        fn new(blobs: BTreeMap<String, Vec<u8>>) -> Self {
            Self {
                gets: AtomicUsize::new(0),
                blobs: std::sync::Mutex::new(blobs),
            }
        }
    }

    impl RemoteStore for CountingStore {
        async fn ensure_root(&self) -> Result<(), AppError> {
            Ok(())
        }
        fn get(
            &self,
            key: &str,
        ) -> impl Future<Output = Result<Option<(Vec<u8>, String)>, AppError>> + Send {
            self.gets.fetch_add(1, Ordering::Relaxed);
            let blob = self.blobs.lock().unwrap().get(key).cloned();
            async move { Ok(blob.map(|body| (body, "etag".into()))) }
        }
        async fn put(
            &self,
            _key: &str,
            _body: Vec<u8>,
            _condition: super::super::PutCondition,
        ) -> Result<super::super::PutOutcome, AppError> {
            Ok(super::super::PutOutcome::Ok)
        }
        async fn probe_conditional_writes(&self) -> Result<bool, AppError> {
            Ok(true)
        }
    }

    fn entry_for(raw: &[u8]) -> FileEntry {
        FileEntry {
            hash: snapshot::hash_bytes(raw),
            size: raw.len() as u64,
            mtime_ms: 0,
        }
    }

    fn gzip(raw: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    fn tmp_vault(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentero-resume-{}-{}", tag, uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A pass interrupted mid-download leaves the cache behind; the retry
    /// resumes from it instead of re-fetching every blob.
    #[tokio::test]
    async fn cached_download_skips_the_network_fetch() {
        let vault = tmp_vault("hit");
        let raw = b"notes body".to_vec();
        let entry = entry_for(&raw);
        let blob_key = super::super::blob_key(&entry.hash);
        let store = CountingStore::new(BTreeMap::from([(blob_key.clone(), gzip(&raw))]));
        let plan = MergePlan {
            downloads: vec![("notes/a.md".to_string(), entry.clone())],
            ..Default::default()
        };
        // A previous pass already landed and verified this blob.
        local::store_download(&vault, &entry.hash, &raw).unwrap();

        let progress: &(dyn Fn(&str, usize, usize) + Send + Sync) = &|_, _, _| {};
        let prepared = prepare_local(&vault, &store, &plan, &BTreeMap::new(), progress)
            .await
            .unwrap();
        assert_eq!(store.gets.load(Ordering::Relaxed), 0);
        assert_eq!(prepared.writes.len(), 1);
        assert_eq!(prepared.writes[0].0, "notes/a.md");
        std::fs::read(&prepared.writes[0].1).unwrap();
        let _ = std::fs::remove_dir_all(&vault);
    }

    /// Without a cache the fetch goes to the store and records a checkpoint.
    #[tokio::test]
    async fn fetched_blob_lands_in_the_resume_cache() {
        let vault = tmp_vault("miss");
        let raw = b"paper body".to_vec();
        let entry = entry_for(&raw);
        let blob_key = super::super::blob_key(&entry.hash);
        let store = CountingStore::new(BTreeMap::from([(blob_key, gzip(&raw))]));
        let plan = MergePlan {
            downloads: vec![("papers/p/NOTES.md".to_string(), entry.clone())],
            ..Default::default()
        };

        let progress: &(dyn Fn(&str, usize, usize) + Send + Sync) = &|_, _, _| {};
        let prepared = prepare_local(&vault, &store, &plan, &BTreeMap::new(), progress)
            .await
            .unwrap();
        assert_eq!(store.gets.load(Ordering::Relaxed), 1);
        // The verified bytes are now resumable.
        assert_eq!(
            std::fs::read(local::download_cache_file(&vault, &entry.hash)).unwrap(),
            raw
        );
        // A second pass with the same plan (fresh store) hits the cache.
        let store2 = CountingStore::new(BTreeMap::new());
        prepare_local(&vault, &store2, &plan, &BTreeMap::new(), progress)
            .await
            .unwrap();
        assert_eq!(store2.gets.load(Ordering::Relaxed), 0);
        let _ = std::fs::remove_dir_all(&vault);
        let _ = prepared;
    }

    /// A stale (mismatched) cache entry is discarded and refetched.
    #[tokio::test]
    async fn stale_cache_entry_is_discarded() {
        let vault = tmp_vault("stale");
        let raw = b"fresh bytes".to_vec();
        let entry = entry_for(&raw);
        let blob_key = super::super::blob_key(&entry.hash);
        let store = CountingStore::new(BTreeMap::from([(blob_key, gzip(&raw))]));
        // Tampered cache content for the expected hash.
        local::store_download(&vault, &entry.hash, b"tampered".as_slice()).unwrap();

        let plan = MergePlan {
            downloads: vec![("notes/b.md".to_string(), entry.clone())],
            ..Default::default()
        };
        let progress: &(dyn Fn(&str, usize, usize) + Send + Sync) = &|_, _, _| {};
        prepare_local(&vault, &store, &plan, &BTreeMap::new(), progress)
            .await
            .unwrap();
        assert_eq!(store.gets.load(Ordering::Relaxed), 1);
        let _ = std::fs::remove_dir_all(&vault);
    }
}
