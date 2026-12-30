//! One device-local copy per forum. Only the filtered, typed result crosses
//! this boundary. Account responses and translated text never go to disk here.
use super::{AppError, OpenReviewForum, OpenReviewResult};
use crate::features::paper::source;
use crate::fs::{atomic_write_with, AtomicOpts};
use chrono::{DateTime, Duration, Utc};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 128;

// If a cache volume becomes read-only, keep an empty marker on the app data
// volume. The in-memory set covers a failure to write there as well.
static INVALID: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);

fn marker(path: &Path) -> Option<PathBuf> {
    Some(
        crate::paths::agentero_data_dir()
            .join("openreview/invalid-v1")
            .join(path.file_name()?)
            .with_extension("invalid"),
    )
}

fn clear_invalid(path: &Path) {
    INVALID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(path);
    if let Some(file) = marker(path) {
        let _ = std::fs::remove_file(file);
    }
}

fn invalidate(path: &Path) {
    let failed =
        std::fs::remove_file(path).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound);
    if !failed {
        clear_invalid(path);
        return;
    }
    INVALID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(path.to_owned());
    if let Some(file) = marker(path) {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir)
                .and_then(|()| atomic_write_with(&file, &[], &AtomicOpts::OWNER_ONLY));
        }
    }
}

fn read(path: &Path, id: &str) -> Option<OpenReviewForum> {
    if INVALID.lock().ok()?.contains(path) || marker(path)?.try_exists().ok()? {
        return None;
    }
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let forum: OpenReviewForum = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let mut ids = HashSet::new();
    if forum.url != format!("https://openreview.net/forum?id={id}")
        || forum
            .notes
            .iter()
            .any(|note| !super::valid_note_id(&note.id, id) || !ids.insert(&note.id))
        || forum.notes.iter().any(|note| {
            note.reply_to
                .as_ref()
                .is_some_and(|parent| parent == &note.id || !ids.contains(parent))
        })
    {
        return None;
    }
    let fetched = DateTime::parse_from_rfc3339(&forum.fetched_at).ok()?;
    let age = Utc::now().signed_duration_since(fetched);
    // New reviews can arrive while the reader waits for a conference release.
    let ttl = if forum.notes.is_empty() {
        Duration::minutes(15)
    } else {
        Duration::hours(24)
    };
    (Duration::zero()..ttl).contains(&age).then_some(forum)
}

fn save(path: &Path, forum: &OpenReviewForum) -> Option<String> {
    let dir = path.parent()?;
    let bytes = serde_json::to_vec_pretty(forum).ok()?;
    if bytes.len() as u64 > MAX_BYTES
        || std::fs::create_dir_all(dir).is_err()
        || atomic_write_with(path, &bytes, &AtomicOpts::OWNER_ONLY).is_err()
    {
        invalidate(path);
        return None;
    }
    clear_invalid(path);
    prune(dir, path);
    Some(path.to_str()?.to_owned())
}

fn prune(dir: &Path, current: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut older: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let key = path.file_stem()?.to_str()?.strip_prefix("forum-")?;
            if path == current
                || path.extension()? != "json"
                || key.is_empty()
                || hex::decode(key).is_err()
                || !entry.file_type().ok()?.is_file()
            {
                return None;
            }
            Some((entry.metadata().ok()?.modified().ok()?, path))
        })
        .collect();
    older.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.0));
    for (_, path) in older.into_iter().skip(MAX_FILES - 1) {
        if std::fs::remove_file(&path).is_ok() {
            clear_invalid(&path);
        }
    }
}

pub(super) async fn load(
    id: &str,
    reuse: bool,
    fetch: impl std::future::Future<Output = Result<OpenReviewForum, AppError>>,
) -> Result<OpenReviewResult, AppError> {
    // The ids are case-sensitive even on case-insensitive filesystems.
    let path = crate::paths::agentero_cache_dir()
        .join("openreview/v1")
        .join(format!("forum-{}.json", hex::encode(id)));
    // Coalesce concurrent opens of this forum across windows. Verification
    // happens before this lock, so a user prompt never blocks the cache.
    let _guard = source::lock(&path, None).await?;
    if reuse {
        let file = path.clone();
        let key = id.to_owned();
        if let Ok(Some(forum)) = tokio::task::spawn_blocking(move || read(&file, &key)).await {
            return Ok(OpenReviewResult {
                forum,
                cached: true,
                cache_path: path.to_str().map(str::to_owned),
            });
        }
    }
    let forum = match fetch.await {
        Ok(forum) => forum,
        Err(error) => {
            if matches!(
                error.code(),
                "openreview_not_public"
                    | "openreview_access_required"
                    | "openreview_verification_required"
            ) {
                let _ = tokio::task::spawn_blocking(move || invalidate(&path)).await;
            }
            return Err(error);
        }
    };
    // A full or read-only cache must not block reading the freshly loaded data.
    tokio::task::spawn_blocking(move || OpenReviewResult {
        cache_path: save(&path, &forum),
        forum,
        cached: false,
    })
    .await
    .map_err(|_| super::unavailable())
}
