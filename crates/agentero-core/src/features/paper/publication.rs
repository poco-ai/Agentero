//! Local paper writes may finish long after the initiating lookup. Invalidate
//! their destinations before moving a paper (or a whole collection). The
//! per-directory guard covers only the final filesystem/catalog commit.

use crate::error::AppError;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, Weak};

#[derive(Default)]
struct Targets {
    active: HashMap<PathBuf, Weak<Mutex<bool>>>,
    moving: Vec<PathBuf>,
}

static TARGETS: LazyLock<Mutex<Targets>> = LazyLock::new(Mutex::default);

#[derive(Clone)]
pub(crate) struct PaperTarget {
    path: PathBuf,
    live: Arc<Mutex<bool>>,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(not(unix))]
    identity: Option<std::time::SystemTime>,
}

#[cfg(unix)]
fn identity(meta: &std::fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(not(unix))]
fn identity(meta: &std::fs::Metadata) -> Option<std::time::SystemTime> {
    meta.created().ok()
}

fn stale() -> AppError {
    AppError::domain("paper_changed", "paper moved or removed during processing")
}

impl PaperTarget {
    pub(crate) fn capture(dir: &Path) -> Result<Self, AppError> {
        let key = crate::fs::canonicalize_best_effort(dir);
        let mut targets = TARGETS.lock().unwrap_or_else(|e| e.into_inner());
        if targets.moving.iter().any(|root| key.starts_with(root)) {
            return Err(stale());
        }
        let meta = dir.metadata()?;
        if !meta.is_dir() {
            return Err(stale());
        }
        targets.active.retain(|_, live| live.strong_count() > 0);
        let slot = targets.active.entry(key).or_default();
        let live = slot.upgrade().unwrap_or_else(|| Arc::new(Mutex::new(true)));
        *slot = Arc::downgrade(&live);
        Ok(Self {
            path: dir.to_owned(),
            live,
            identity: identity(&meta),
        })
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.path
    }

    /// Distinguish in-flight computations even if a removed path is reused.
    pub(crate) fn generation(&self) -> usize {
        Arc::as_ptr(&self.live) as usize
    }

    pub(crate) fn begin(&self, task_id: Option<&str>) -> Result<MutexGuard<'_, bool>, AppError> {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        super::import::check_task_not_cancelled(task_id)?;
        if !*live || identity(&self.path.metadata()?) != self.identity {
            return Err(stale());
        }
        Ok(live)
    }
}

/// Bind a short renderer commit to the same directory it started reading.
/// The opaque identity includes creation time to distinguish recycled inodes.
pub fn with_paper_target<T>(
    dir: &Path,
    expected: Option<&str>,
    commit: impl FnOnce(String) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let target = PaperTarget::capture(dir)?;
    let _guard = target.begin(None)?;
    let identity = format!("{:?}:{:?}", target.identity, dir.metadata()?.created().ok());
    if expected.is_some_and(|old| old != identity) {
        return Err(stale());
    }
    commit(identity)
}

pub(crate) struct Moving(PathBuf);

/// Reject new publishers before waiting for any current commits. The registry
/// lock is never held while a commit finishes or during the move itself.
pub(crate) fn moving(path: &Path) -> Moving {
    let root = crate::fs::canonicalize_best_effort(path);
    let mut targets = TARGETS.lock().unwrap_or_else(|e| e.into_inner());
    targets.moving.push(root.clone());
    let mut pending = Vec::new();
    targets.active.retain(|dir, slot| {
        let Some(live) = slot.upgrade() else {
            return false;
        };
        if dir.starts_with(&root) {
            pending.push(live);
        }
        true
    });
    drop(targets);
    for live in pending {
        *live.lock().unwrap_or_else(|e| e.into_inner()) = false;
    }
    TARGETS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .active
        .retain(|path, _| !path.starts_with(&root));
    Moving(root)
}

impl Drop for Moving {
    fn drop(&mut self) {
        let mut targets = TARGETS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = targets.moving.iter().position(|p| p == &self.0) {
            targets.moving.swap_remove(i);
        }
    }
}
