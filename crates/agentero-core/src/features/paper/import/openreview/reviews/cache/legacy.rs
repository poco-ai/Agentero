//! Upgrade the old device-wide v1 cache without scanning or guessing vaults.
//! A forum becomes owned only when the reader opens a matching local paper.
use super::{invalidate, read, save, snapshot, OpenReviewResult, PaperCache};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Once;

fn name(id: &str) -> String {
    format!("forum-{}.json", hex::encode(id))
}

fn path(id: &str) -> Option<PathBuf> {
    let root = crate::paths::agentero_cache_dir().join("openreview");
    let dir = root.join("v1");
    for part in [&root, &dir] {
        if !part.symlink_metadata().ok()?.is_dir() || crate::fs::is_linked_dir(part) {
            return None;
        }
    }
    static CLEAN: Once = Once::new();
    CLEAN.call_once(|| prune_expired(&dir));
    Some(dir.join(name(id)))
}

// Papers deleted before the upgrade will never be opened again. Reclaim
// expired originals only if both their contents and filename identify v1.
fn prune_expired(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(file) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !file.starts_with("forum-") || !file.ends_with(".json") {
            continue;
        }
        let Some(forum) = snapshot(&path) else {
            continue;
        };
        let Some((id, _)) = super::super::forum_url(&forum.url) else {
            continue;
        };
        if file == name(&id) && super::age_and_ttl(&forum).is_some_and(|(age, ttl)| age >= ttl) {
            invalidate(&path);
        }
    }
}

pub(super) fn migrate(paper: &PaperCache) -> Option<OpenReviewResult> {
    let old = path(&paper.id)?;
    let forum = read(&old, &paper.id)?;
    let saved = paper.with_file(true, |new| {
        // Never fall back over a newer, invalidated or unrelated local file.
        if new.symlink_metadata().err()?.kind() != ErrorKind::NotFound || super::blocked(new) {
            return None;
        }
        save(new, &forum)
    })?;
    invalidate(&old);
    Some(OpenReviewResult {
        forum,
        cached: true,
        cache_path: Some(saved),
    })
}

pub(super) fn retire(id: &str) {
    let Some(file) = path(id) else { return };
    if snapshot(&file)
        .is_some_and(|forum| forum.url == format!("https://openreview.net/forum?id={id}"))
    {
        invalidate(&file);
    }
}
