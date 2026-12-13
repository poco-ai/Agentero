use super::{
    blob_key, local,
    progress::{emit_throttled, map_file_bytes, ProgressThrottle, PROGRESS_EMIT_INTERVAL},
    snapshot, AppError, FileEntry, MergePlan, Progress, ProgressSample, RemoteStore, SyncOutcome,
};
use flate2::read::GzDecoder;
use futures_util::stream::{self, StreamExt, TryStreamExt};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::{Read, Write};
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::{collections::BTreeMap, fs};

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
        let bytes_total: u64 = plan.downloads.iter().map(|(_, entry)| entry.size).sum();
        let done = AtomicUsize::new(0);
        let bytes_done = AtomicU64::new(0);
        let throttle = Mutex::new(ProgressThrottle::new(PROGRESS_EMIT_INTERVAL));
        let fetched = stream::iter(plan.downloads.iter().cloned())
            .map(|(rel, entry)| {
                fetch_boxed(
                    client,
                    vault,
                    progress,
                    &done,
                    total,
                    &bytes_done,
                    bytes_total,
                    &throttle,
                    rel,
                    entry,
                )
            })
            .buffer_unordered(DOWNLOAD_CONCURRENCY)
            .try_collect::<Vec<_>>()
            .await?;
        writes.extend(fetched);
    }
    Ok(PreparedLocal { writes })
}

/// Box the generic fetch future into a trait object so the stream pipeline
/// sees one concrete item type.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
fn fetch_boxed<'a, S: RemoteStore>(
    client: &'a S,
    vault: &'a Path,
    progress: Progress<'a>,
    done: &'a AtomicUsize,
    total: usize,
    bytes_done: &'a AtomicU64,
    bytes_total: u64,
    throttle: &'a Mutex<ProgressThrottle>,
    rel: String,
    entry: FileEntry,
) -> Pin<Box<dyn Future<Output = Result<(String, tempfile::TempPath), AppError>> + Send + 'a>> {
    Box::pin(fetch_and_stage(
        client,
        vault,
        progress,
        done,
        total,
        bytes_done,
        bytes_total,
        throttle,
        rel,
        entry,
    ))
}

/// One entry of the download pipeline: reuse the resume cache when it already
/// holds this blob (a previously interrupted pass), otherwise stream the
/// compressed object to a temp file — reporting network bytes — then gunzip +
/// hash-verify into the staged file on the blocking pool, record the verified
/// bytes for resumption, and keep the staged raw file for the apply step.
#[allow(clippy::too_many_arguments)]
async fn fetch_and_stage<S: RemoteStore>(
    client: &S,
    vault: &Path,
    progress: Progress<'_>,
    done: &AtomicUsize,
    total: usize,
    bytes_done: &AtomicU64,
    bytes_total: u64,
    throttle: &Mutex<ProgressThrottle>,
    rel: String,
    entry: FileEntry,
) -> Result<(String, tempfile::TempPath), AppError> {
    let report = |current: usize, done_bytes: u64, force: bool| {
        emit_throttled(
            progress,
            throttle,
            ProgressSample::bytes("download", current, total, done_bytes, bytes_total),
            force,
        );
    };
    let cached = local::download_cache_file(vault, &entry.hash);
    // Close the creation handle before reopening the path: Windows may not
    // permit a second create/truncate while the tempfile handle is open.
    let staged = local::stage_file(vault)?.into_temp_path();
    let cached_ok = {
        let cached = cached.clone();
        let staged_path = staged.to_path_buf();
        let entry = entry.clone();
        tokio::task::spawn_blocking(move || verify_and_copy_cache(&cached, &staged_path, &entry))
            .await
            .map_err(|e| AppError::message(format!("cache worker: {e}")))??
    };
    if cached_ok {
        let aggregated = bytes_done.fetch_add(entry.size, Ordering::Relaxed) + entry.size;
        let current = done.fetch_add(1, Ordering::Relaxed) + 1;
        report(current, aggregated, true);
        return Ok((rel, staged));
    }

    let compressed = local::stage_file(vault)?.into_temp_path();
    let file_reported = AtomicU64::new(0);
    let file_size = entry.size;
    let on_bytes = |net_done: u64, net_total: Option<u64>| {
        let mapped = map_file_bytes(file_size, net_done, net_total);
        let previous = file_reported.swap(mapped, Ordering::Relaxed);
        let aggregated = if mapped > previous {
            bytes_done.fetch_add(mapped - previous, Ordering::Relaxed) + (mapped - previous)
        } else {
            bytes_done.load(Ordering::Relaxed)
        };
        report(done.load(Ordering::Relaxed), aggregated, false);
    };
    let found = client
        .get_to_file_with_progress(&blob_key(&entry.hash), &compressed, &on_bytes)
        .await?;
    if found.is_none() {
        return Err(AppError::message(format!("blob missing for {rel}")));
    }

    let compressed_path = compressed.to_path_buf();
    let staged_path = staged.to_path_buf();
    let decode_path = staged_path.clone();
    let entry_for_decode = entry.clone();
    let rel_for_decode = rel.clone();
    tokio::task::spawn_blocking(move || {
        decode_into_file(
            &compressed_path,
            &decode_path,
            &entry_for_decode,
            &rel_for_decode,
        )
    })
    .await
    .map_err(|e| AppError::message(format!("download worker: {e}")))??;
    local::store_download_file(vault, &entry.hash, &staged_path)?;

    let previous = file_reported.swap(entry.size, Ordering::Relaxed);
    let aggregated = if entry.size > previous {
        bytes_done.fetch_add(entry.size - previous, Ordering::Relaxed) + (entry.size - previous)
    } else {
        bytes_done.load(Ordering::Relaxed)
    };
    let current = done.fetch_add(1, Ordering::Relaxed) + 1;
    report(current, aggregated, true);
    Ok((rel, staged))
}

/// Verify one cache entry while copying it into the staged file. A stale or
/// corrupt entry is dropped and the caller refetches.
fn verify_and_copy_cache(cache: &Path, dest: &Path, entry: &FileEntry) -> Result<bool, AppError> {
    if !cache.exists() {
        return Ok(false);
    }
    let Ok(mut source) = fs::File::open(cache) else {
        return Ok(false);
    };
    if source.metadata()?.len() != entry.size {
        let _ = fs::remove_file(cache);
        return Ok(false);
    }
    let mut target = fs::File::create(dest)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total = 0_u64;
    loop {
        let n = source.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
        target.write_all(&buf[..n])?;
    }
    if total != entry.size || hex::encode(hasher.finalize()) != entry.hash {
        let _ = fs::remove_file(cache);
        return Ok(false);
    }
    Ok(true)
}

/// Decompress a downloaded blob into the staged file while verifying the
/// declared size and content hash. `take(size + 1)` detects a stream that
/// would exceed the manifest's cap without allocating it.
fn decode_into_file(
    source: &Path,
    dest: &Path,
    entry: &FileEntry,
    rel: &str,
) -> Result<(), AppError> {
    let file = fs::File::open(source)?;
    let mut decoder = GzDecoder::new(file).take(entry.size.saturating_add(1));
    let mut target = fs::File::create(dest)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total = 0_u64;
    loop {
        let n = decoder.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
        target.write_all(&buf[..n])?;
    }
    target.flush()?;
    if total != entry.size || hex::encode(hasher.finalize()) != entry.hash {
        return Err(AppError::message(format!("blob corrupt for {rel}")));
    }
    Ok(())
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
    use crate::features::sync::engine::ByteTotals;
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

        let progress: Progress<'_> = &|_| {};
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

        let progress: Progress<'_> = &|_| {};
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
        let progress: Progress<'_> = &|_| {};
        prepare_local(&vault, &store, &plan, &BTreeMap::new(), progress)
            .await
            .unwrap();
        assert_eq!(store.gets.load(Ordering::Relaxed), 1);
        let _ = std::fs::remove_dir_all(&vault);
    }

    /// The download phase reports original-file bytes, not the compressed
    /// object size, and the final sample lands exactly on the manifest size.
    #[tokio::test]
    async fn download_reports_byte_progress() {
        let vault = tmp_vault("bytes");
        let raw = vec![7_u8; 120_000];
        let entry = entry_for(&raw);
        let blob_key = super::super::blob_key(&entry.hash);
        let store = CountingStore::new(BTreeMap::from([(blob_key, gzip(&raw))]));
        let plan = MergePlan {
            downloads: vec![("papers/big.pdf".to_string(), entry.clone())],
            ..Default::default()
        };
        let samples = Mutex::new(Vec::<(String, usize, usize, Option<ByteTotals>)>::new());
        let progress = |sample: ProgressSample<'_>| {
            samples.lock().unwrap().push((
                sample.phase.to_string(),
                sample.current,
                sample.total,
                sample.bytes,
            ));
        };
        let prepared = prepare_local(&vault, &store, &plan, &BTreeMap::new(), &progress)
            .await
            .unwrap();
        let samples = samples.lock().unwrap();
        let downloads: Vec<_> = samples
            .iter()
            .filter(|(phase, ..)| phase == "download")
            .collect();
        assert!(!downloads.is_empty());
        let last = downloads.last().unwrap();
        assert_eq!(last.1, 1);
        assert_eq!(last.2, 1);
        assert_eq!(
            last.3,
            Some(ByteTotals {
                done: entry.size,
                total: entry.size,
            })
        );
        drop(samples);
        drop(prepared);
        let _ = std::fs::remove_dir_all(&vault);
    }
}
