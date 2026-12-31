//! One filtered discussion per local paper. Never recreate a paper folder
//! after a move, and never accept a cache filename from the renderer.
use super::{AppError, OpenReviewForum, OpenReviewResult};
use crate::features::paper::{catalog::papers, publication::PaperTarget, source};
use crate::fs::{atomic_write_with, resolve_paper_dir, safe_relative_path, AtomicOpts};
use chrono::{DateTime, Duration, Utc};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

mod legacy;
pub(super) mod preview;

const MAX_BYTES: u64 = 2 * 1024 * 1024;
const CACHE_FILE: &str = "openreview/reviews.json";

#[derive(Clone)]
pub(super) struct PaperCache {
    vault: PathBuf,
    rel: String,
    target: PaperTarget,
    id: String,
}

pub(super) fn resolve(vault: &Path, rel: &str) -> Option<(String, PaperTarget)> {
    let rel = rel.replace('\\', "/");
    if !safe_relative_path(&rel) || !rel.starts_with("papers/") {
        return None;
    }
    let (dir, _) = resolve_paper_dir(vault, &rel).ok()?;
    // An in-vault collection link and its target are the same paper.
    let dir = dir.canonicalize().ok()?;
    let rel = dir.strip_prefix(vault).ok()?.to_str()?.replace('\\', "/");
    if !rel.starts_with("papers/") {
        return None;
    }
    Some((rel, PaperTarget::capture(&dir).ok()?))
}

pub(super) fn record_id(paper: &papers::PaperRecord) -> Option<String> {
    // Mirror paperLinkTargets, including manually linked discussions and
    // older records that only have an attachment URL.
    [
        paper.openreview_url.as_deref(),
        paper.source_url.as_deref(),
        paper.html_url.as_deref(),
        paper.pdf_url.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find_map(|link| {
        let link = link.trim();
        let mut url = url::Url::parse(link)
            .or_else(|_| url::Url::parse(&format!("https://{link}")))
            .ok()?;
        if matches!(url.path(), "/attachment" | "/notes/edits/attachment") {
            url.set_path("/forum");
        }
        super::forum_url(url.as_str()).map(|(id, _)| id)
    })
}

impl PaperCache {
    pub(super) async fn capture(paper: Option<(PathBuf, String)>, id: &str) -> Option<Self> {
        let (vault, rel) = paper?;
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || {
            let vault = vault.canonicalize().ok()?;
            let (rel, target) = resolve(&vault, &rel)?;
            let cache = Self {
                vault,
                rel,
                target,
                id,
            };
            cache.linked().then_some(cache)
        })
        .await
        .ok()
        .flatten()
    }

    fn linked(&self) -> bool {
        let Ok(Some(paper)) = papers::get_by_path(&self.vault, &self.rel) else {
            return false;
        };
        record_id(&paper).is_some_and(|id| id == self.id)
    }

    // Only hold the publication guard for the local read or commit. Recheck
    // the forum as well as the directory after a long-running request.
    fn with_file<T>(&self, create: bool, op: impl FnOnce(&Path) -> Option<T>) -> Option<T> {
        let _guard = self.target.begin(None).ok()?;
        if !self.linked() {
            return None;
        }
        op(&file_for(&self.target, create)?)
    }
}

fn file_for(target: &PaperTarget, create: bool) -> Option<PathBuf> {
    let path = target.dir().join(CACHE_FILE);
    let dir = path.parent()?;
    if create && fs::create_dir(dir).is_err_and(|e| e.kind() != ErrorKind::AlreadyExists) {
        return None;
    }
    if !valid_dir(dir) {
        return None;
    }
    Some(path)
}

fn valid_dir(dir: &Path) -> bool {
    dir.symlink_metadata().is_ok_and(|m| m.is_dir()) && dir.canonicalize().is_ok_and(|p| p == dir)
}

// The list is read-only. Do not create directories, migrate files or start a
// network request merely because a library or a folder became visible.
pub(super) fn cached_for_list(vault: &Path, path: &str) -> Option<OpenReviewForum> {
    let (rel, target) = resolve(vault, path)?;
    let _guard = target.begin(None).ok()?;
    let file = target.dir().join(CACHE_FILE);
    if !valid_dir(file.parent()?) {
        return None;
    }
    let paper = papers::get_by_path(vault, &rel).ok()??;
    read(&file, &record_id(&paper)?)
}

// If a previously cached file cannot be removed, an empty tombstone blocks
// its reuse across restarts. No review text or paper path is stored there.
static INVALID: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);

fn marker(path: &Path) -> PathBuf {
    let dir = crate::paths::agentero_data_dir().join("openreview/invalid-v1");
    if let Some(file) = path.file_name().filter(|file| *file != "reviews.json") {
        // The v1 cache used unique filenames as the invalidation key.
        return dir.join(file).with_extension("invalid");
    }
    let key = hex::encode(Sha256::digest(path.as_os_str().as_encoded_bytes()));
    dir.join(format!("paper-{key}.invalid"))
}

fn blocked(path: &Path) -> bool {
    INVALID.lock().map_or(true, |set| set.contains(path))
        || marker(path).try_exists().unwrap_or(true)
}

fn clear_invalid(path: &Path) {
    INVALID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(path);
    let _ = fs::remove_file(marker(path));
}

fn invalidate(path: &Path) {
    let failed = fs::remove_file(path).is_err_and(|e| e.kind() != ErrorKind::NotFound);
    if !failed {
        clear_invalid(path);
        return;
    }
    INVALID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(path.to_owned());
    let file = marker(path);
    if let Some(dir) = file.parent() {
        let _ = fs::create_dir_all(dir)
            .and_then(|()| atomic_write_with(&file, &[], &AtomicOpts::OWNER_ONLY));
    }
}

// A pre-existing file may belong to the user. Only replace or delete our own
// typed data. A symlink, unrelated JSON or an oversized file is off limits.
fn snapshot(path: &Path) -> Option<OpenReviewForum> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let forum: OpenReviewForum = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let (id, _) = super::forum_url(&forum.url)?;
    (forum.url == format!("https://openreview.net/forum?id={id}")).then_some(forum)
}

fn read(path: &Path, id: &str) -> Option<OpenReviewForum> {
    if blocked(path) {
        return None;
    }
    let forum = snapshot(path)?;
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
    let (age, ttl) = age_and_ttl(&forum)?;
    (Duration::zero()..ttl).contains(&age).then_some(forum)
}

fn age_and_ttl(forum: &OpenReviewForum) -> Option<(Duration, Duration)> {
    let fetched = DateTime::parse_from_rfc3339(&forum.fetched_at).ok()?;
    let age = Utc::now().signed_duration_since(fetched);
    // New reviews can arrive while the reader waits for a conference release.
    let ttl = if forum.notes.is_empty() {
        Duration::minutes(15)
    } else {
        Duration::hours(24)
    };
    Some((age, ttl))
}

fn save(path: &Path, forum: &OpenReviewForum) -> Option<String> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Ok(_) if snapshot(path).is_some() => {}
        _ => return None,
    }
    let bytes = serde_json::to_vec_pretty(forum).ok()?;
    if bytes.len() as u64 > MAX_BYTES
        || atomic_write_with(path, &bytes, &AtomicOpts::OWNER_ONLY).is_err()
    {
        invalidate(path);
        return None;
    }
    clear_invalid(path);
    Some(path.to_str()?.to_owned())
}

pub(super) async fn load(
    cache: Option<PaperCache>,
    reuse: bool,
    fetch: impl std::future::Future<Output = Result<OpenReviewForum, AppError>>,
) -> Result<OpenReviewResult, AppError> {
    let Some(cache) = cache else {
        return Ok(OpenReviewResult {
            forum: fetch.await?,
            cached: false,
            cache_path: None,
        });
    };
    // Concurrent opens of the same paper share a read, even across windows.
    let _guard = source::lock(&cache.target.dir().join(CACHE_FILE), None).await?;
    if reuse {
        let local = cache.clone();
        let hit = tokio::task::spawn_blocking(move || {
            let hit = local.with_file(false, |path| {
                Some(OpenReviewResult {
                    forum: read(path, &local.id)?,
                    cached: true,
                    cache_path: Some(path.to_str()?.to_owned()),
                })
            });
            hit.or_else(|| legacy::migrate(&local))
        })
        .await;
        if let Ok(Some(hit)) = hit {
            return Ok(hit);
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
                let _ = tokio::task::spawn_blocking(move || {
                    legacy::retire(&cache.id);
                    cache.with_file(false, |path| {
                        if snapshot(path)?.url
                            == format!("https://openreview.net/forum?id={}", cache.id)
                        {
                            invalidate(path);
                        }
                        Some(())
                    })
                })
                .await;
            }
            return Err(error);
        }
    };
    tokio::task::spawn_blocking(move || {
        let cache_path = cache.with_file(true, |path| save(path, &forum));
        if cache_path.is_some() {
            legacy::retire(&cache.id);
        }
        OpenReviewResult {
            cache_path,
            forum,
            cached: false,
        }
    })
    .await
    .map_err(|_| super::unavailable())
}
