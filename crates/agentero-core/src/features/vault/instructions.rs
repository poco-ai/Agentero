//! Package-level comparison. Never infer ownership from a version number.
use super::{
    parse_skill_frontmatter_version, AGENTS_DIR_README, AGENTS_MD_TEMPLATE, BUNDLED_SKILL_FILES,
    SKILLS_DIR_README,
};
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

mod maintenance;
pub mod remote;
use maintenance::Backup;
pub use maintenance::{
    bundle_id, maintain, InstructionAction, InstructionDiff, InstructionRequest,
};

const STATE: &str = ".agentero/instructions/state.json";
type Files = BTreeMap<String, String>;
type Bundle = BTreeMap<String, Files>;

pub fn files() -> impl Iterator<Item = (&'static str, &'static str)> {
    [
        ("AGENTS.md", AGENTS_MD_TEMPLATE),
        (".agents/README.md", AGENTS_DIR_README),
        (".agents/skills/README.md", SKILLS_DIR_README),
    ]
    .into_iter()
    .chain(BUNDLED_SKILL_FILES.iter().copied())
}

fn bundle() -> Bundle {
    let mut result = Bundle::new();
    for (path, content) in files() {
        let id = path
            .strip_prefix(".agents/skills/")
            .and_then(|s| s.split_once('/'))
            .map_or(path, |(id, _)| id);
        result
            .entry(id.into())
            .or_default()
            .insert(path.into(), content.into());
    }
    result
}

fn hash(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

// history.json contains hashes of sorted {vault-relative path: sha256(content)}
// maps from v0.20.1, v0.20.4 and 677b987ac, including both CLI platforms.
fn fingerprint(files: &Files) -> String {
    let hashes: BTreeMap<_, _> = files
        .iter()
        .map(|(path, text)| (path, hash(text)))
        .collect();
    hash(serde_json::to_vec(&hashes).unwrap())
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    installed: Bundle,
    #[serde(default)]
    skipped: Files,
    #[serde(default)]
    unmanaged: Vec<String>,
    #[serde(default)]
    automatic: bool,
    #[serde(default)]
    undo: Option<Backup>,
}

#[derive(Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct InstructionPackage {
    pub id: String,
    pub status: String,
    pub current: Option<u32>,
    pub version: Option<u32>,
    pub digest: String,
    pub target: String,
    pub managed: bool,
}

#[derive(Serialize, Deserialize, specta::Type)]
pub struct InstructionPlan {
    pub undo: Vec<String>,
    pub edited: Vec<String>,
    pub since: Vec<InstructionDiff>,
    pub diffs: Vec<InstructionDiff>,
    pub changed: Vec<String>,
    pub readonly: bool,
    pub packages: Vec<InstructionPackage>,
    pub digest: String,
    pub automatic: bool,
}

pub type Plan = InstructionPlan;

fn checked(root: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let mut p = root.to_owned();
    for part in Path::new(rel).components() {
        let Component::Normal(name) = part else {
            return Err(AppError::message("Invalid template path"));
        };
        p.push(name);
        match fs::symlink_metadata(&p) {
            Ok(m) if m.is_symlink() => {
                return Err(AppError::message(format!("Linked instruction path: {rel}")))
            }
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    Ok(p)
}

fn load(root: &Path) -> Result<State, AppError> {
    let path = checked(root, STATE)?;
    if !path.try_exists()? {
        return Ok(State::default());
    }
    serde_json::from_slice(&fs::read(path)?).map_err(|e| AppError::message(e.to_string()))
}

fn initial_state() -> State {
    State {
        installed: bundle(),
        ..Default::default()
    }
}

pub(super) fn bootstrap(root: &Path, created: &mut Vec<String>) -> Result<(), AppError> {
    for (rel, content) in files() {
        let path = checked(root, rel)?;
        fs::create_dir_all(path.parent().unwrap())?;
        fs::File::create_new(path)?.write_all(content.as_bytes())?;
        created.push(rel.into());
    }
    let path = checked(root, STATE)?;
    fs::create_dir_all(path.parent().unwrap())?;
    crate::fs::json_store_with(&path, &initial_state(), &crate::fs::AtomicOpts::OWNER_ONLY)?;
    Ok(())
}

fn location(id: &str) -> String {
    if id.ends_with(".md") {
        id.into()
    } else {
        format!(".agents/skills/{id}")
    }
}

fn local(root: &Path, id: &str) -> Result<Option<Files>, AppError> {
    let dir = checked(root, &location(id))?;
    if !dir.try_exists()? {
        return Ok(None);
    }
    if id.ends_with(".md") != dir.is_file() {
        return Err(AppError::message("Unexpected instruction type"));
    }
    let mut result = Files::new();
    let mut size = 0;
    for entry in walkdir::WalkDir::new(dir).follow_root_links(false) {
        let entry = entry.map_err(|e| AppError::message(e.to_string()))?;
        if entry.file_type().is_dir() {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .unwrap()
            .to_str()
            .ok_or_else(|| AppError::message("Invalid file name"))?
            .replace(std::path::MAIN_SEPARATOR, "/");
        if !entry.file_type().is_file() || result.len() >= 512 {
            return Err(AppError::message("Unsupported skill resource"));
        }
        let path = checked(root, &rel)?;
        size += fs::metadata(&path)?.len();
        if size > 8 * 1024 * 1024 {
            return Err(AppError::message("Oversized skill package"));
        }
        result.insert(rel, fs::read_to_string(path)?);
    }
    Ok(Some(result))
}

fn version(files: &Files) -> Option<u32> {
    files
        .iter()
        .find(|(path, _)| path.ends_with("/SKILL.md") || *path == "AGENTS.md")
        .and_then(|(_, text)| parse_skill_frontmatter_version(text))
}

fn compare(state: &State, mut read: impl FnMut(&str) -> Result<Option<Files>, AppError>) -> Plan {
    let history: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("history.json")).unwrap();
    let mut packages = Vec::new();
    for (id, new) in bundle() {
        let old = state.installed.get(&id);
        let result = read(&id);
        let blocked = result.is_err();
        let local = result.unwrap_or_default();
        let absent = local.is_none();
        let local = local.unwrap_or_default();
        let digest = fingerprint(&local);
        let target = fingerprint(&new);
        let current = version(&local);
        let next = version(&new);
        let known = history.get(&id).is_some_and(|v| v.contains(&digest));
        let status = if blocked {
            "blocked"
        } else if state.unmanaged.contains(&id) {
            "unmanaged"
        } else if local == new {
            "current"
        } else if state.skipped.get(&id) == Some(&target) {
            "skipped"
        } else if absent && old.is_some() {
            "removed"
        } else if absent && !history.contains_key(&id) {
            "new"
        } else if absent {
            "missing"
        } else if next.is_some() && current >= next {
            "modified"
        } else if old == Some(&local) || known {
            "update"
        } else {
            "modified"
        };
        packages.push(InstructionPackage {
            id,
            status: status.into(),
            current,
            version: next,
            digest,
            target,
            managed: old.is_some(),
        });
    }
    let digest = hash(serde_json::to_vec(&packages).unwrap());
    Plan {
        undo: vec![],
        edited: vec![],
        since: vec![],
        diffs: vec![],
        changed: vec![],
        readonly: false,
        packages,
        digest,
        automatic: state.automatic,
    }
}

pub fn inspect(root: &Path) -> Result<Plan, AppError> {
    let state = load(root)?;
    Ok(maintenance::snapshot(root, &state))
}
