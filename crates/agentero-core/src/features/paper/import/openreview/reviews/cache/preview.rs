//! Hand a recent public preview to the confirmed library record. Never
//! accept review contents from the renderer or write an unconfirmed choice.
use super::{OpenReviewForum, PaperTarget, Path, PathBuf, MAX_BYTES};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

struct Preview {
    paper: (PathBuf, String),
    url: String,
    created: Instant,
    data: Vec<u8>,
}

// Bound both memory and reuse. A cancelled picker, a moved paper or an
// unavailable preview can always fall back to the ordinary reader.
static PENDING: LazyLock<Mutex<Vec<Preview>>> = LazyLock::new(Default::default);

pub(in super::super) fn remember(paper: (PathBuf, String), forum: &OpenReviewForum) {
    let Ok(data) = serde_json::to_vec(forum) else {
        return;
    };
    if data.len() as u64 > MAX_BYTES {
        return;
    }
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    pending.retain(|item| item.paper != paper && item.fresh());
    if pending.len() >= 4 {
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

// The caller still holds the same paper publication guard as the catalog
// mutation. Cache failure must not roll back a valid association.
pub(in super::super) fn commit(
    vault: &Path,
    rel: &str,
    target: &PaperTarget,
    id: &str,
) -> Option<()> {
    let url = format!("https://openreview.net/forum?id={id}");
    let data = {
        let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let index = pending.iter().position(|item| {
            item.paper.0 == vault && item.paper.1 == rel && item.url == url && item.fresh()
        })?;
        pending.remove(index).data
    };
    let forum: OpenReviewForum = serde_json::from_slice(&data).ok()?;
    let path = super::file_for(target, true)?;
    if super::read(&path, id).is_none_or(|old| old.fetched_at < forum.fetched_at) {
        super::save(&path, &forum)?;
        super::legacy::retire(id);
    }
    Some(())
}
