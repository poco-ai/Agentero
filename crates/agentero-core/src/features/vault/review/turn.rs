//! Tool-scoped observations share the review blob store, never its pending list.
use super::*;
use crate::features::vault::files::contained_write_target;

use std::sync::Weak;
use std::time::Duration;

// An ACP command can already have finished by the time its first notification
// arrives. Keep one cursor per path for overlapping turns, including writes by
// other sessions. The cursor supplies a preimage, never a list of changed files.
type Cursors = Mutex<HashMap<String, Cursor>>;
static LIVE: LazyLock<Mutex<HashMap<PathBuf, Weak<Cursors>>>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct Cursor {
    // None means a cancelled, unreadable or ambiguous version. A missing
    // file has an explicit EMPTY_SNAPSHOT_ID just like a review diff.
    snapshot: Option<String>,
    active: usize,
    ambiguous: bool,
}

fn live(root: &Path) -> Option<Arc<Cursors>> {
    LIVE.lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(root)?
        .upgrade()
}

fn checkpoint(root: &Path, dir: &Path, state: &ReviewStoreState) -> Arc<Cursors> {
    // Called with the vault lock held. Reuse review blobs for unchanged
    // files and snapshot pending edits once, before the first prompt.
    if let Some(shared) = live(root) {
        return shared;
    }
    let mut cursors = HashMap::new();
    for (rel, meta) in walk_tracked_files(root) {
        let snapshot = match state.baselines.get(&rel) {
            Some(base)
                if base.mtime_ms > 0
                    && base.mtime_ms == meta.mtime_ms
                    && base.size == meta.size =>
            {
                Some(base.snapshot_id.clone())
            }
            _ => read_tracked_text(&meta.abs_path)
                .and_then(|(text, _, _)| store_blob(dir, &text).ok()),
        };
        cursors.insert(
            rel,
            Cursor {
                snapshot,
                ..Default::default()
            },
        );
    }
    let shared = Arc::new(Mutex::new(cursors));
    let mut live = LIVE.lock().unwrap_or_else(|e| e.into_inner());
    live.retain(|_, entry| entry.strong_count() != 0);
    live.insert(root.to_owned(), Arc::downgrade(&shared));
    shared
}

fn save(dir: &Path, text: Option<&str>) -> Option<String> {
    match text {
        Some(text) => store_blob(dir, text).ok(),
        None => Some(EMPTY_SNAPSHOT_ID.to_owned()),
    }
}

pub(super) fn mark_user_write(root: &Path, rel: &str, text: Option<&str>) {
    let root = crate::fs::canonicalize_best_effort(root);
    if let Some(shared) = live(&root) {
        let mut files = shared.lock().unwrap_or_else(|e| e.into_inner());
        let cursor = files.entry(rel.to_owned()).or_default();
        cursor.ambiguous |= cursor.active > 0;
        cursor.snapshot = save(&review_vault_dir(&root), text);
    }
}

// Debounced file events advance the cursor for outside edits. The tool
// observer owns the path until its terminal update, even on a long command.
pub fn note_disk_changes(root: &Path, paths: &[String]) {
    let root = crate::fs::canonicalize_best_effort(root);
    let Some(shared) = live(&root) else { return };
    let dir = review_vault_dir(&root);
    for raw in paths {
        let Some(rel) = rel_path_from_vault(&root, Path::new(raw)) else {
            continue;
        };
        if !is_tracked_rel_path(&rel) {
            continue;
        }
        let Ok(path) = contained_write_target(&root, &rel) else {
            continue;
        };
        let mut files = shared.lock().unwrap_or_else(|e| e.into_inner());
        let cursor = files.entry(rel).or_default();
        if cursor.active == 0 {
            cursor.snapshot = version(&path).ok().and_then(|s| save(&dir, s.as_deref()));
        }
    }
}

// Only bridge transport latency, never reach back across the turn. Moves
// preserve file mtime, and removal leaves only the parent directory timestamp.
fn recent_write(path: &Path, start: SystemTime, directory_change: bool) -> bool {
    let recent = |p: &Path| {
        p.metadata().and_then(|m| m.modified()).is_ok_and(|t| {
            t >= start
                && t.elapsed()
                    .is_ok_and(|age| age <= Duration::from_millis(250))
        })
    };
    recent(path) || (directory_change && path.parent().is_some_and(recent))
}

struct Interval {
    before: String,
    after: String,
}

#[derive(Clone)]
pub struct TurnWrites {
    root: PathBuf,
    dir: PathBuf,
    cursors: Arc<Cursors>,
    start: SystemTime,
    edits: Arc<Mutex<BTreeMap<String, Vec<Interval>>>>,
}

pub struct ObservedFile {
    turn: TurnWrites,
    path: PathBuf,
    rel: String,
    before: Option<String>,
}

impl Drop for ObservedFile {
    fn drop(&mut self) {
        let mut files = self.turn.cursors.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cursor) = files.get_mut(&self.rel) {
            cursor.active -= 1;
            if cursor.active == 0 {
                cursor.ambiguous = false;
            }
        }
    }
}

// Only ENOENT means absence. Unreadable, oversized or binary files must never
// turn into fabricated additions or deletions.
pub(super) fn version(path: &Path) -> std::io::Result<Option<String>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    read_tracked_text(path)
        .map(|(text, _, _)| Some(text))
        .ok_or(std::io::ErrorKind::InvalidData.into())
}

impl TurnWrites {
    pub fn new(vault: &Path) -> Result<Self, AppError> {
        let root = vault.canonicalize()?;
        let dir = review_vault_dir(&root);
        let lock = vault_lock(&vault_storage_key(&root));
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = load_state(&dir);
        ensure_initialized_locked(&root, &dir, &mut state)?;
        Ok(Self {
            cursors: checkpoint(&root, &dir, &state),
            start: SystemTime::now(),
            root,
            dir,
            edits: Default::default(),
        })
    }

    pub fn observe(&self, rel: &str) -> Option<ObservedFile> {
        self.observe_inner(rel, false)
    }

    pub fn observe_acp(&self, rel: &str) -> Option<ObservedFile> {
        self.observe_inner(rel, true)
    }

    fn observe_inner(&self, rel: &str, acp: bool) -> Option<ObservedFile> {
        let rel = normalize_rel_path(rel)?;
        if !is_tracked_rel_path(&rel) {
            return None;
        }
        let path = contained_write_target(&self.root, &rel).ok()?;
        let prior = {
            let mut files = self.cursors.lock().unwrap_or_else(|e| e.into_inner());
            let cursor = files.entry(rel.clone()).or_insert_with(|| Cursor {
                snapshot: Some(EMPTY_SNAPSHOT_ID.to_owned()),
                ..Default::default()
            });
            cursor.active += 1;
            cursor.ambiguous |= cursor.active > 1;
            cursor.snapshot.take()
        };
        let mut file = ObservedFile {
            turn: self.clone(),
            path,
            rel,
            before: None,
        };
        file.before = version(&file.path).ok()?;
        // The first ACP event can arrive between writes in one command.
        // Pin the preimage now, even if the command later restores it.
        if let Some(id) = prior.filter(|id| {
            acp && recent_write(
                &file.path,
                self.start,
                file.before.is_none() || id == EMPTY_SNAPSHOT_ID,
            )
        }) {
            file.before = if id == EMPTY_SNAPSHOT_ID {
                None
            } else {
                Some(load_blob(&self.dir, &id).ok()?)
            };
        }
        Some(file)
    }

    pub fn changes(&self) -> Result<Vec<TurnChangedFile>, AppError> {
        let mut changes = Vec::new();
        for (rel, intervals) in self.edits.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            for edit in intervals {
                if edit.before == edit.after {
                    continue;
                }
                let before = load_blob(&self.dir, &edit.before)?;
                let after = load_blob(&self.dir, &edit.after)?;
                let (added_lines, removed_lines) = compute_line_stats(&before, &after);
                let (added_words, removed_words) = compute_text_change_stats(&before, &after);
                changes.push(TurnChangedFile {
                    rel_path: rel.clone(),
                    status: if edit.before == EMPTY_SNAPSHOT_ID {
                        ReviewChangeStatus::Added
                    } else if edit.after == EMPTY_SNAPSHOT_ID {
                        ReviewChangeStatus::Deleted
                    } else {
                        ReviewChangeStatus::Modified
                    },
                    added_lines,
                    removed_lines,
                    added_words,
                    removed_words,
                    before_snapshot_id: edit.before.clone(),
                    after_snapshot_id: edit.after.clone(),
                });
            }
        }
        Ok(changes)
    }
}

impl ObservedFile {
    pub fn finish(self, applied: impl FnOnce(Option<&str>, Option<&str>) -> bool) {
        let Ok(path) = contained_write_target(&self.turn.root, &self.rel) else {
            return;
        };
        if path != self.path {
            return;
        }
        let Ok(after) = version(&path) else { return };
        let Some(after_id) = save(&self.turn.dir, after.as_deref()) else {
            return;
        };
        {
            let mut files = self.turn.cursors.lock().unwrap_or_else(|e| e.into_inner());
            let Some(cursor) = files.get_mut(&self.rel) else {
                return;
            };
            if cursor.ambiguous {
                return;
            }
            cursor.snapshot = Some(after_id.clone());
        }
        if self.before == after || !applied(self.before.as_deref(), after.as_deref()) {
            return;
        }
        let Some(before) = save(&self.turn.dir, self.before.as_deref()) else {
            return;
        };
        let after = after_id;
        let mut edits = self.turn.edits.lock().unwrap_or_else(|e| e.into_inner());
        let intervals = edits.entry(self.rel.clone()).or_default();
        // Another turn (or a user) may have written between these calls.
        match intervals.last_mut() {
            Some(last) if last.after == before => last.after = after,
            _ => intervals.push(Interval { before, after }),
        }
    }
}
