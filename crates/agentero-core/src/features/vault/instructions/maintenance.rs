use super::*;
use crate::features::sync::lock::SyncLock;
use crate::fs::{json_store_with, AtomicOpts};
use std::collections::BTreeSet;

const JOURNAL: &str = ".agentero/instructions/pending.json";
const OPTIONS: AtomicOpts = AtomicOpts {
    sync_file: true,
    ..AtomicOpts::OWNER_ONLY
};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Backup {
    before: Bundle,
    after: Bundle,
    baseline: Bundle,
    targets: Files,
}

#[derive(Serialize, Deserialize)]
struct Journal {
    changes: Backup,
    committed_hash: String,
}

#[derive(Serialize, Deserialize, specta::Type, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstructionAction {
    Inspect,
    Preview,
    Apply,
    Merge,
    Skip,
    Keep,
    Manage,
    Undo,
    Automatic,
    Manual,
    OnOpen,
}

#[derive(Serialize, Deserialize, specta::Type, Debug, Clone)]
pub struct InstructionRequest {
    pub action: InstructionAction,
    pub ids: Vec<String>,
    pub digest: String,
}

#[derive(Serialize, Deserialize, specta::Type)]
pub struct InstructionDiff {
    pub path: String,
    pub local: Option<String>,
    pub update: String,
    pub merge: Option<String>,
    pub conflict: bool,
}

fn stale() -> AppError {
    AppError::domain(
        "revision_conflict",
        "Instructions changed. Refresh the preview.",
    )
}

pub(super) fn snapshot(root: &Path, state: &State) -> Plan {
    let mut plan = compare(state, |id| local(root, id));
    let ids = bundle();
    if let Some(b) = &state.undo {
        for (id, after) in &b.after {
            plan.undo.push(id.clone());
            if !ids.contains_key(id) || local(root, id).ok().flatten().as_ref() != Some(after) {
                plan.edited.push(id.clone());
            }
        }
    }
    plan.digest = hash(serde_json::to_vec(&(&plan.digest, state)).unwrap());
    plan
}

fn validate(set: &Bundle) -> Result<(), AppError> {
    let official = bundle();
    for (id, files) in set {
        if !official.contains_key(id) {
            return Err(stale());
        }
        for path in files.keys() {
            if path.contains(['\\', ':'])
                || path
                    .split('/')
                    .any(|p| p.is_empty() || p == ".." || p == ".")
                || if id.ends_with(".md") {
                    path != id
                } else {
                    !path.starts_with(&format!("{}/", location(id)))
                }
            {
                return Err(stale());
            }
        }
    }
    Ok(())
}

// The journal is a complete, durable staging image. Store data in JSON, never
// as discoverable SKILL.md files. Publish dependencies before entry points.
fn paths(before: &Bundle, after: &Bundle) -> Vec<(String, Option<String>, Option<String>)> {
    let flatten = |b: &Bundle| {
        b.values()
            .flatten()
            .map(|(p, v)| (p.clone(), v.clone()))
            .collect::<Files>()
    };
    let old = flatten(before);
    let new = flatten(after);
    let mut paths = old
        .keys()
        .chain(new.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|p| old.get(*p) != new.get(*p))
        .map(|p| (p.clone(), old.get(p).cloned(), new.get(p).cloned()))
        .collect::<Vec<_>>();
    paths.sort_by_key(|(p, _, _)| {
        if p == "AGENTS.md" {
            2
        } else {
            u8::from(p.ends_with("/SKILL.md"))
        }
    });
    paths
}

fn replace(
    root: &Path,
    rel: &str,
    expected: Option<&str>,
    new: Option<&str>,
) -> Result<(), AppError> {
    let path = checked(root, rel)?;
    let parent = path.parent().ok_or_else(stale)?;
    fs::create_dir_all(parent)?;
    let mut stage = tempfile::Builder::new()
        .suffix(".tmp")
        .tempfile_in(parent)?;
    if let Some(text) = new {
        stage.write_all(text.as_bytes())?;
        stage.as_file().sync_all()?;
    }
    // Move the old inode into private storage, then recheck it. An editor
    // racing the publish wins the destination; it is never truncated.
    if let Some(text) = expected {
        let saved = checked(
            root,
            &format!(".agentero/instructions/retained/{}", uuid::Uuid::new_v4()),
        )?;
        fs::create_dir_all(saved.parent().unwrap())?;
        if fs::read(&path)? != text.as_bytes() {
            return Err(stale());
        }
        fs::rename(&path, &saved)?;
        if fs::read(&saved)? != text.as_bytes() {
            let _ = fs::hard_link(&saved, &path);
            return Err(stale());
        }
        if new.is_some() {
            stage
                .as_file()
                .set_permissions(fs::metadata(&saved)?.permissions())?;
        }
    }
    if new.is_some() {
        stage.persist_noclobber(&path).map_err(|e| e.error)?;
    }
    Ok(())
}

// Remove only empty directories belonging to packages that were absent
// before this install. Preserve unrelated files, even after an interruption.
fn prune_new_packages(root: &Path, installed: &Bundle, restored: &Bundle) -> Result<(), AppError> {
    for (id, files) in installed {
        if id.ends_with(".md") || !restored.get(id).is_some_and(Files::is_empty) {
            continue;
        }
        let base = checked(root, &location(id))?;
        for rel in files.keys() {
            let path = checked(root, rel)?;
            for dir in path
                .ancestors()
                .skip(1)
                .take_while(|p| p.starts_with(&base))
            {
                if let Err(e) = fs::remove_dir(dir) {
                    match e.kind() {
                        std::io::ErrorKind::NotFound => continue,
                        std::io::ErrorKind::DirectoryNotEmpty => break,
                        _ => return Err(e.into()),
                    }
                }
            }
        }
    }
    Ok(())
}

fn recover(root: &Path) -> Result<(), AppError> {
    let path = checked(root, JOURNAL)?;
    if !path.try_exists()? {
        return Ok(());
    }
    let j: Journal = serde_json::from_slice(&fs::read(&path)?)?;
    let changes = j.changes;
    validate(&changes.before)?;
    validate(&changes.after)?;
    if hash(serde_json::to_vec(&load(root)?)?) != j.committed_hash {
        for (rel, old, new) in paths(&changes.before, &changes.after) {
            let dest = checked(root, &rel)?;
            let current = if dest.try_exists()? {
                Some(fs::read_to_string(&dest)?)
            } else {
                None
            };
            if current == old {
                continue;
            }
            // Preserve concurrent changes and keep a copy of both transaction images.
            if current.is_some() && current != new {
                let conflict = checked(
                    root,
                    &format!(
                        ".agentero/instructions/conflict-{}.json",
                        uuid::Uuid::new_v4()
                    ),
                )?;
                json_store_with(&conflict, &changes, &OPTIONS)?;
                continue;
            }
            replace(root, &rel, current.as_deref(), old.as_deref())?;
        }
        prune_new_packages(root, &changes.after, &changes.before)?;
    } else {
        prune_new_packages(root, &changes.before, &changes.after)?;
    }
    fs::remove_file(path)?;
    Ok(())
}

fn commit(root: &Path, state: &State, changes: Backup) -> Result<(), AppError> {
    validate(&changes.before)?;
    validate(&changes.after)?;
    let journal = checked(root, JOURNAL)?;
    let j = Journal {
        changes,
        committed_hash: hash(serde_json::to_vec(state)?),
    };
    json_store_with(&journal, &j, &OPTIONS)?;
    let result = (|| -> Result<(), AppError> {
        for (path, before, after) in paths(&j.changes.before, &j.changes.after) {
            replace(root, &path, before.as_deref(), after.as_deref())?;
        }
        for (id, expected) in &j.changes.after {
            if &local(root, id)?.unwrap_or_default() != expected {
                return Err(stale());
            }
        }
        json_store_with(&checked(root, STATE)?, state, &OPTIONS)?;
        Ok(())
    })();
    recover(root)?;
    result
}

// Never guess a base from an integer. Preserve extra files and refuse to
// resurrect a locally deleted dependency as part of a merge.
pub(super) fn propose(old: Option<&Files>, local: &Files, new: &Files, plan: &mut Plan) -> Files {
    let mut merged = Files::new();
    for path in local
        .keys()
        .chain(new.keys())
        .chain(old.into_iter().flat_map(Files::keys))
        .collect::<BTreeSet<_>>()
    {
        let a = old.and_then(|m| m.get(path));
        let b = local.get(path);
        let c = new.get(path);
        let patch = |x: Option<&String>, y: Option<&String>| {
            diffy::create_patch(x.map_or("", String::as_str), y.map_or("", String::as_str))
                .to_string()
        };
        let (text, conflict) = if b == c || a == c {
            (b.cloned(), false)
        } else if a == b {
            (c.cloned(), false)
        } else if let (Some(base), Some(user), Some(next)) = (a, b, c) {
            match diffy::merge(base, user, next) {
                Ok(v) => (Some(v), false),
                Err(v) => (Some(v), true),
            }
        } else {
            (None, true)
        };
        if b != c || b != a && old.is_some() {
            plan.diffs.push(InstructionDiff {
                path: path.clone(),
                local: old.filter(|_| b != a).map(|_| patch(a, b)),
                update: patch(b, c),
                merge: old
                    .filter(|_| b != a && b != c)
                    .map(|_| patch(b, text.as_ref())),
                conflict: old.is_some() && conflict,
            });
        }
        if let Some(v) = text {
            merged.insert(path.clone(), v);
        }
    }
    merged
}

pub fn bundle_id() -> String {
    hash(serde_json::to_vec(&bundle()).unwrap())
}

pub fn maintain(root: &Path, req: InstructionRequest) -> Result<Plan, AppError> {
    use InstructionAction::*;
    let action = req.action;
    if !root.is_dir() {
        return Err(stale());
    }
    if action == Inspect
        || action == OnOpen && !checked(root, JOURNAL)?.try_exists()? && !load(root)?.automatic
    {
        return inspect(root);
    }
    let writing = action != Preview;
    let _lock = if writing {
        checked(root, ".agentero/sync/lock")?;
        let lock = SyncLock::acquire(root)?;
        recover(root)?;
        Some(lock)
    } else {
        None
    };
    let mut state = load(root)?;
    let mut plan = snapshot(root, &state);
    let on_open = action == OnOpen;
    if on_open && !state.automatic {
        return Ok(plan);
    }
    if !on_open && plan.digest != req.digest {
        return Err(stale());
    }
    let state_path = checked(root, STATE)?;
    if writing {
        fs::create_dir_all(state_path.parent().unwrap())?;
    }
    let official = bundle();
    let mut changes = Backup {
        before: Bundle::new(),
        after: Bundle::new(),
        baseline: Bundle::new(),
        targets: Files::new(),
    };
    match action {
        Automatic | Manual => state.automatic = action == Automatic,
        Undo => {
            if !plan.edited.is_empty() {
                return Err(stale());
            }
            let previous = state.undo.take().ok_or_else(stale)?;
            for id in previous.before.keys() {
                state.installed.remove(id);
                state.skipped.insert(
                    id.clone(),
                    previous.targets.get(id).ok_or_else(stale)?.clone(),
                );
            }
            state.installed.extend(previous.baseline);
            changes.before = previous.after;
            changes.after = previous.before;
        }
        _ => {
            let ids = if on_open {
                plan.packages
                    .iter()
                    .filter(|p| p.status == "update" && p.managed)
                    .map(|p| p.id.clone())
                    .collect()
            } else {
                req.ids
            };
            if ids.is_empty() && on_open {
                return Ok(plan);
            }
            if ids.is_empty() || ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
                return Err(stale());
            }
            for id in ids {
                let package = plan
                    .packages
                    .iter()
                    .find(|p| p.id == id)
                    .ok_or_else(stale)?;
                let status = package.status.as_str();
                let target = package.target.clone();
                let new = official.get(&id).ok_or_else(stale)?;
                match action {
                    Skip => {
                        state.skipped.insert(id, target);
                        continue;
                    }
                    Keep => {
                        if !state.unmanaged.contains(&id) {
                            state.unmanaged.push(id);
                        }
                        continue;
                    }
                    Manage => {
                        state.unmanaged.retain(|x| x != &id);
                        state.skipped.remove(&id);
                        if local(root, &id)?.as_ref() == Some(new) {
                            state.installed.insert(id, new.clone());
                        }
                        continue;
                    }
                    _ => {}
                }
                let current = local(root, &id)?.unwrap_or_default();
                if fingerprint(&current) != package.digest {
                    return Err(stale());
                }
                let base = state.installed.get(&id);
                if on_open && base != Some(&current) {
                    continue;
                }
                let merging = action == Merge;
                if merging
                    && (base.is_none()
                        || status != "modified"
                        || version(new).is_some()
                            && (version(&current).is_none() || version(&current) >= version(new)))
                {
                    return Err(stale());
                }
                if !merging
                    && action != Preview
                    && !matches!(status, "new" | "missing" | "removed" | "update")
                {
                    return Err(stale());
                }
                let proposed = propose(base, &current, new, &mut plan);
                if action == Preview {
                    if let Some(after) = state.undo.as_ref().and_then(|b| b.after.get(&id)) {
                        for (path, prev, now) in paths(
                            &Bundle::from([(id.clone(), after.clone())]),
                            &Bundle::from([(id.clone(), current.clone())]),
                        ) {
                            plan.since.push(InstructionDiff {
                                path,
                                local: None,
                                update: diffy::create_patch(
                                    prev.as_deref().unwrap_or(""),
                                    now.as_deref().unwrap_or(""),
                                )
                                .to_string(),
                                merge: None,
                                conflict: false,
                            });
                        }
                    }
                    continue;
                }
                if merging && plan.diffs.iter().any(|d| d.conflict) {
                    return Err(stale());
                }
                if let Some(base) = base {
                    changes.baseline.insert(id.clone(), base.clone());
                }
                changes.targets.insert(id.clone(), target);
                changes.before.insert(id.clone(), current);
                changes
                    .after
                    .insert(id.clone(), if merging { proposed } else { new.clone() });
                state.skipped.remove(&id);
                state.installed.insert(id, new.clone());
            }
            if !writing {
                return Ok(plan);
            }
            if !changes.before.is_empty() {
                state.undo = Some(changes.clone());
            }
        }
    }
    if inspect(root)?.digest != plan.digest {
        return Err(stale());
    }
    let changed: Vec<_> = changes.after.keys().cloned().collect();
    if changed.is_empty() {
        json_store_with(&state_path, &state, &OPTIONS)?;
    } else {
        commit(root, &state, changes)?;
    }
    plan = inspect(root)?;
    plan.changed = changed;
    Ok(plan)
}
