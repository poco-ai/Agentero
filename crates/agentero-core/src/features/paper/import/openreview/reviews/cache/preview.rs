//! Hand a recent public preview to the confirmed library record. Never
//! accept review contents from the renderer or write an unconfirmed choice.
use super::super::ReviewLocation;
use super::{OpenReviewForum, PaperTarget, Path, MAX_BYTES};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

struct Preview {
    paper: ReviewLocation,
    url: String,
    created: Instant,
    data: Vec<u8>,
}

// Bound both memory and reuse. A cancelled picker, a moved paper or an
// unavailable preview can always fall back to the ordinary reader.
static PENDING: LazyLock<Mutex<Vec<Preview>>> = LazyLock::new(Default::default);

pub(in super::super) fn remember(paper: ReviewLocation, forum: &OpenReviewForum) {
    let Ok(data) = serde_json::to_vec(forum) else {
        return;
    };
    if data.len() as u64 > MAX_BYTES {
        return;
    }
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    pending.retain(|item| {
        let same = item.paper == paper && (paper.path.is_some() || item.url == forum.url);
        !same && item.fresh()
    });
    // One page of public submissions, at most 8 × 2 MiB.
    if pending.len() >= 8 {
        pending.remove(0);
    }
    pending.push(Preview {
        paper,
        url: forum.url.clone(),
        created: Instant::now(),
        data,
    });
}

impl Preview {
    fn fresh(&self) -> bool {
        self.created.elapsed() < Duration::from_secs(300)
    }
}

pub(in super::super) fn forget(url: &str) {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    pending.retain(|item| item.url != url && item.fresh());
}

fn take(vault: &Path, rel: Option<&str>, id: &str) -> Option<Vec<u8>> {
    let url = format!("https://openreview.net/forum?id={id}");
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let index = pending.iter().position(|item| {
        item.paper.vault == vault
            && item.paper.path.as_deref() == rel
            && item.url == url
            && item.fresh()
    })?;
    Some(pending.remove(index).data)
}

fn persist(path: &Path, id: &str, data: &[u8]) -> Option<()> {
    let forum: OpenReviewForum = serde_json::from_slice(data).ok()?;
    if super::read(path, id).is_none_or(|old| old.fetched_at < forum.fetched_at) {
        super::save(path, &forum)?;
        super::legacy::retire(id);
    }
    Some(())
}

// The caller still holds the same paper publication guard as the catalog
// mutation. Cache failure must not roll back a valid association.
pub(in super::super) fn commit(
    vault: &Path,
    rel: &str,
    target: &PaperTarget,
    id: &str,
) -> Option<()> {
    let data = take(vault, Some(rel), id)?;
    persist(&super::file_for(target, true)?, id, &data)
}

// Import already committed the catalog entry. Revalidate the actual owner
// and its forum, even if the PDF import was delayed by site verification.
pub(crate) async fn attach_import(vault: &Path, path: &str, id: &str) {
    if PENDING.lock().unwrap_or_else(|e| e.into_inner()).is_empty() {
        return;
    }
    let owner = (vault.to_owned(), path.to_owned());
    let Some(cache) = super::PaperCache::capture(Some(owner), id).await else {
        return;
    };
    let Some(data) = take(&cache.vault, None, id) else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        cache.with_file(true, |file| persist(file, &cache.id, &data))
    })
    .await;
}
