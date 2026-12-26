//! Portable writing-project manifest (`agentero.project.json`) discovery and
//! GitHub sync configuration, matching `src/lib/vault/writing-manifest.ts` and
//! `src/lib/vault/writing-sync-config.ts`.

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const WRITING_MANIFEST: &str = "agentero.project.json";
pub const WRITING_SYNC_INTERVALS: &[u32] = &[5, 15, 30, 60];
pub const DEFAULT_WRITING_SYNC_BRANCH: &str = "main";
pub const DEFAULT_WRITING_SYNC_INTERVAL_MINUTES: u32 = 15;
const WRITING_COMPILERS: &[&str] = &["pdflatex", "xelatex", "lualatex"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WritingSyncMode {
    Manual,
    #[default]
    OnCompile,
    Interval,
}

impl WritingSyncMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::OnCompile => "onCompile",
            Self::Interval => "interval",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim() {
            "manual" => Ok(Self::Manual),
            "onCompile" => Ok(Self::OnCompile),
            "interval" => Ok(Self::Interval),
            other => Err(AppError::domain(
                "usage",
                format!(
                    "invalid writing sync mode '{other}' (expected manual, onCompile, or interval)"
                ),
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingGitHubSyncConfig {
    pub remote: String,
    pub branch: String,
    pub mode: WritingSyncMode,
    pub interval_minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WritingProjectEntry {
    pub path: String,
    pub directory: PathBuf,
    pub project_id: String,
    pub name: String,
    pub main_file: String,
    pub compiler: String,
    pub github_sync: Option<WritingGitHubSyncConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WritingProjectLookup {
    Found(WritingProjectEntry),
    NotFound,
    Ambiguous(Vec<String>),
}

fn has_control_chars(name: &str) -> bool {
    name.chars().any(|ch| (ch as u32) < 32)
}

fn is_writing_path_segment(name: &str) -> bool {
    if name.is_empty()
        || name.starts_with('.')
        || name.trim() != name
        || name.ends_with('.')
        || name.eq_ignore_ascii_case(WRITING_MANIFEST)
        || has_control_chars(name)
        || name
            .chars()
            .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") {
        return false;
    }
    if let Some(rest) = stem
        .strip_prefix("com")
        .or_else(|| stem.strip_prefix("lpt"))
    {
        if rest.len() == 1 && matches!(rest.as_bytes()[0], b'1'..=b'9') {
            return false;
        }
    }
    true
}

pub fn validate_github_sync(
    remote: &str,
    branch: &str,
    mode: WritingSyncMode,
    interval_minutes: u32,
) -> Result<WritingGitHubSyncConfig, AppError> {
    let remote = super::sync::normalize_github_remote(remote).ok_or_else(|| {
        AppError::domain(
            "writing_sync_invalid",
            "repository must be a GitHub URL (https://github.com/owner/repo, git@github.com:owner/repo.git, or github.com/owner/repo)",
        )
    })?;
    let branch = super::sync::normalize_branch(branch).ok_or_else(|| {
        AppError::domain(
            "writing_sync_invalid",
            format!("invalid Git branch name: {branch}"),
        )
    })?;
    if !WRITING_SYNC_INTERVALS.contains(&interval_minutes) {
        return Err(AppError::domain(
            "writing_sync_invalid",
            format!("interval must be one of 5, 15, 30, or 60 minutes (got {interval_minutes})"),
        ));
    }
    Ok(WritingGitHubSyncConfig {
        remote,
        branch,
        mode,
        interval_minutes,
    })
}

fn parse_github_sync_value(value: &Value) -> Result<WritingGitHubSyncConfig, AppError> {
    let obj = value.as_object().ok_or_else(|| {
        AppError::domain("writing_invalid_project", "githubSync must be an object")
    })?;
    let remote = obj.get("remote").and_then(Value::as_str).ok_or_else(|| {
        AppError::domain(
            "writing_invalid_project",
            "githubSync.remote must be a string",
        )
    })?;
    let branch = obj.get("branch").and_then(Value::as_str).ok_or_else(|| {
        AppError::domain(
            "writing_invalid_project",
            "githubSync.branch must be a string",
        )
    })?;
    let mode = match obj.get("mode") {
        None => WritingSyncMode::OnCompile,
        Some(raw) => WritingSyncMode::parse(raw.as_str().ok_or_else(|| {
            AppError::domain(
                "writing_invalid_project",
                "githubSync.mode must be a string",
            )
        })?)
        .map_err(|_| {
            AppError::domain(
                "writing_invalid_project",
                "githubSync.mode must be manual, onCompile, or interval",
            )
        })?,
    };
    let interval_minutes = match obj.get("intervalMinutes") {
        None => DEFAULT_WRITING_SYNC_INTERVAL_MINUTES,
        Some(raw) => u32::try_from(raw.as_u64().ok_or_else(|| {
            AppError::domain(
                "writing_invalid_project",
                "githubSync.intervalMinutes must be an integer",
            )
        })?)
        .map_err(|_| {
            AppError::domain(
                "writing_invalid_project",
                "githubSync.intervalMinutes must be 5, 15, 30, or 60",
            )
        })?,
    };
    validate_github_sync(remote, branch, mode, interval_minutes)
        .map_err(|e| AppError::domain("writing_invalid_project", e.to_string()))
}

fn read_manifest_map(project_dir: &Path) -> Result<(PathBuf, Map<String, Value>), AppError> {
    let marker = project_dir.join(WRITING_MANIFEST);
    let meta = marker.symlink_metadata().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::domain(
                "writing_project_manifest_missing",
                format!("missing {WRITING_MANIFEST} in {}", project_dir.display()),
            )
        } else {
            AppError::from(err)
        }
    })?;
    if !meta.is_file() {
        return Err(AppError::domain(
            "writing_invalid_project",
            format!("{WRITING_MANIFEST} must be a regular file"),
        ));
    }
    let bytes = std::fs::read(&marker)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|err| {
        AppError::domain(
            "writing_invalid_project",
            format!("invalid {WRITING_MANIFEST}: {err}"),
        )
    })?;
    let map = value.as_object().cloned().ok_or_else(|| {
        AppError::domain(
            "writing_invalid_project",
            format!("{WRITING_MANIFEST} must contain a JSON object"),
        )
    })?;
    Ok((marker, map))
}

fn parse_manifest_fields(
    project_dir: &Path,
    rel_path: String,
    map: &Map<String, Value>,
    strict_sync: bool,
) -> Result<WritingProjectEntry, AppError> {
    let invalid = |msg: &str| {
        AppError::domain(
            "writing_invalid_project",
            format!("invalid {WRITING_MANIFEST} in {rel_path}: {msg}"),
        )
    };
    if map.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(invalid("schemaVersion must be 1"));
    }
    let project_id_raw = map
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("projectId must be a UUID string"))?;
    let project_id = uuid::Uuid::parse_str(project_id_raw)
        .map_err(|_| invalid("projectId must be a valid UUID"))?
        .to_string();
    let name = map
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid("name must be a non-empty string"))?
        .to_string();
    let main_file = map
        .get("mainFile")
        .and_then(Value::as_str)
        .filter(|s| {
            s.to_ascii_lowercase().ends_with(".tex") && s.split('/').all(is_writing_path_segment)
        })
        .ok_or_else(|| invalid("mainFile must be a valid relative .tex path"))?
        .to_string();
    let compiler = map
        .get("compiler")
        .and_then(Value::as_str)
        .filter(|s| WRITING_COMPILERS.contains(s))
        .ok_or_else(|| invalid("compiler must be pdflatex, xelatex, or lualatex"))?
        .to_string();
    let github_sync = match map.get("githubSync") {
        None => None,
        Some(value) if strict_sync => Some(parse_github_sync_value(value)?),
        Some(value) => parse_github_sync_value(value).ok(),
    };
    Ok(WritingProjectEntry {
        path: rel_path,
        directory: project_dir.to_path_buf(),
        project_id,
        name,
        main_file,
        compiler,
        github_sync,
    })
}

fn rel_for_project(vault: &Path, project_dir: &Path) -> Result<String, AppError> {
    let vault_canon = crate::fs::canonicalize_best_effort(vault);
    let project_canon = crate::fs::canonicalize_best_effort(project_dir);
    let rel = project_canon.strip_prefix(&vault_canon).map_err(|_| {
        AppError::domain(
            "writing_invalid_project",
            "writing project must be inside the vault",
        )
    })?;
    let rel_str = rel
        .to_str()
        .ok_or_else(|| AppError::domain("writing_invalid_project", "non-UTF-8 project path"))?
        .replace('\\', "/");
    Ok(rel_str)
}

/// List all declared writing projects (`agentero.project.json`) under `vault/thesis/`.
pub fn list_projects(vault: &Path) -> Result<Vec<WritingProjectEntry>, AppError> {
    list_projects_with_mode(vault, true)
}

fn list_projects_with_mode(
    vault: &Path,
    strict_sync: bool,
) -> Result<Vec<WritingProjectEntry>, AppError> {
    let shelf = vault.join("thesis");
    let shelf_meta = match shelf.symlink_metadata() {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    if !shelf_meta.is_dir() {
        return Err(AppError::domain(
            "writing_invalid_project",
            "thesis must be a directory",
        ));
    }
    let shelf_canon = shelf.canonicalize()?;
    let mut projects = Vec::new();
    let mut pending = vec![(shelf_canon.clone(), "thesis".to_string())];
    while let Some((dir, rel)) = pending.pop() {
        let mut marker_match: Option<String> = None;
        let mut subdirs = Vec::new();
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let kind = entry.file_type()?;
            if name.eq_ignore_ascii_case(WRITING_MANIFEST) {
                if marker_match.is_some() || name != WRITING_MANIFEST || !kind.is_file() {
                    return Err(AppError::domain(
                        "writing_invalid_project",
                        format!("invalid {WRITING_MANIFEST} in {rel}"),
                    ));
                }
                marker_match = Some(name.to_string());
                continue;
            }
            if kind.is_dir() && is_writing_path_segment(name) {
                subdirs.push((entry.path(), format!("{rel}/{name}")));
            }
        }
        if marker_match.is_some() {
            if dir == shelf_canon {
                return Err(AppError::domain(
                    "writing_invalid_project",
                    format!("{WRITING_MANIFEST} cannot be placed directly in thesis/"),
                ));
            }
            let (_, map) = read_manifest_map(&dir)?;
            projects.push(parse_manifest_fields(&dir, rel, &map, strict_sync)?);
            continue;
        }
        pending.extend(subdirs);
    }
    projects.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(projects)
}

/// Resolve a writing project by vault-relative path (`thesis/...`), path inside
/// `thesis/`, absolute path, UUID `projectId`, directory name, or manifest name.
pub fn resolve_project(vault: &Path, selector: &str) -> Result<WritingProjectLookup, AppError> {
    resolve_project_with_mode(vault, selector, true)
}

/// Resolve a project while tolerating a malformed `githubSync` entry so callers
/// can repair or disconnect it.
pub fn resolve_project_for_update(
    vault: &Path,
    selector: &str,
) -> Result<WritingProjectLookup, AppError> {
    resolve_project_with_mode(vault, selector, false)
}

/// True when `agentero.project.json` currently contains a `githubSync` key,
/// even if its value is malformed.
pub fn has_github_sync_field(project_dir: &Path) -> Result<bool, AppError> {
    let (_, map) = read_manifest_map(project_dir)?;
    Ok(map.contains_key("githubSync"))
}

fn resolve_project_with_mode(
    vault: &Path,
    selector: &str,
    strict_sync: bool,
) -> Result<WritingProjectLookup, AppError> {
    let raw = selector.trim();
    if raw.is_empty() {
        return Err(AppError::domain(
            "usage",
            "writing project selector is required",
        ));
    }
    let projects = list_projects_with_mode(vault, strict_sync)?;
    if projects.is_empty() {
        return Ok(WritingProjectLookup::NotFound);
    }
    let vault_canon = crate::fs::canonicalize_best_effort(vault);
    let candidate_rel = if Path::new(raw).is_absolute() {
        let abs = crate::fs::canonicalize_best_effort(Path::new(raw));
        abs.strip_prefix(&vault_canon)
            .ok()
            .and_then(|p| p.to_str())
            .map(|s| s.replace('\\', "/"))
    } else {
        let mut s = raw.replace('\\', "/");
        while let Some(stripped) = s.strip_prefix("./") {
            s = stripped.to_string();
        }
        Some(s.trim_end_matches('/').to_string())
    };

    if let Some(rel) = candidate_rel.as_deref() {
        if let Some(found) = projects.iter().find(|p| p.path == rel) {
            return Ok(WritingProjectLookup::Found(found.clone()));
        }
        let under_shelf = format!("thesis/{rel}");
        if let Some(found) = projects.iter().find(|p| p.path == under_shelf) {
            return Ok(WritingProjectLookup::Found(found.clone()));
        }
    }

    if let Some(found) = projects
        .iter()
        .find(|p| p.project_id.eq_ignore_ascii_case(raw))
    {
        return Ok(WritingProjectLookup::Found(found.clone()));
    }

    let matches: Vec<&WritingProjectEntry> = projects
        .iter()
        .filter(|p| {
            p.directory
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n == raw)
                || p.name == raw
        })
        .collect();
    match matches.len() {
        0 => Ok(WritingProjectLookup::NotFound),
        1 => Ok(WritingProjectLookup::Found(matches[0].clone())),
        _ => Ok(WritingProjectLookup::Ambiguous(
            matches.into_iter().map(|p| p.path.clone()).collect(),
        )),
    }
}

/// Update `githubSync` inside `agentero.project.json`, preserving all other fields.
pub fn set_github_sync(
    vault: &Path,
    project_dir: &Path,
    config: &WritingGitHubSyncConfig,
) -> Result<WritingProjectEntry, AppError> {
    let validated = validate_github_sync(
        &config.remote,
        &config.branch,
        config.mode,
        config.interval_minutes,
    )?;
    let dir = project_dir.canonicalize()?;
    if !super::sync::writing_project_dir_ok(&dir) {
        return Err(AppError::domain(
            "writing_invalid_project",
            "project must be an isolated writing project under thesis/ with no nested projects",
        ));
    }
    super::cloud::check_project_git_write(&dir)?;
    let rel = rel_for_project(vault, &dir)?;
    let (marker, mut map) = read_manifest_map(&dir)?;
    let _ = parse_manifest_fields(&dir, rel.clone(), &map, false)?;
    map.insert("githubSync".into(), serde_json::to_value(&validated)?);
    let mut rendered = serde_json::to_string_pretty(&Value::Object(map.clone()))?;
    rendered.push('\n');
    crate::fs::atomic_write(&marker, rendered.as_bytes())?;
    parse_manifest_fields(&dir, rel, &map, true)
}

/// Remove `githubSync` from `agentero.project.json`, preserving all other fields.
/// Returns `(updated_entry, removed)`.
pub fn clear_github_sync(
    vault: &Path,
    project_dir: &Path,
) -> Result<(WritingProjectEntry, bool), AppError> {
    let dir = project_dir.canonicalize()?;
    if !super::sync::writing_project_dir_ok(&dir) {
        return Err(AppError::domain(
            "writing_invalid_project",
            "project must be an isolated writing project under thesis/ with no nested projects",
        ));
    }
    let rel = rel_for_project(vault, &dir)?;
    let (marker, mut map) = read_manifest_map(&dir)?;
    let _ = parse_manifest_fields(&dir, rel.clone(), &map, false)?;
    let removed = map.remove("githubSync").is_some();
    if removed {
        let mut rendered = serde_json::to_string_pretty(&Value::Object(map.clone()))?;
        rendered.push('\n');
        crate::fs::atomic_write(&marker, rendered.as_bytes())?;
    }
    let entry = parse_manifest_fields(&dir, rel, &map, true)?;
    Ok((entry, removed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write_manifest(dir: &Path, json: Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join(WRITING_MANIFEST),
            format!("{}\n", serde_json::to_string_pretty(&json).unwrap()),
        )
        .unwrap();
    }

    fn sample_manifest(id: &str, name: &str) -> Value {
        serde_json::json!({
            "schemaVersion": 1,
            "projectId": id,
            "name": name,
            "mainFile": "main.tex",
            "compiler": "xelatex",
            "futureField": { "keep": true }
        })
    }

    #[test]
    fn list_and_resolve_projects_support_paths_ids_and_detect_ambiguity() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let id1 = "11111111-1111-4111-8111-111111111111";
        let id2 = "22222222-2222-4222-8222-222222222222";
        write_manifest(
            &vault.join("thesis/a/paper"),
            sample_manifest(id1, "Paper One"),
        );
        write_manifest(
            &vault.join("thesis/b/paper"),
            sample_manifest(id2, "Paper Two"),
        );
        // Non-declared folder should be ignored.
        fs::create_dir_all(vault.join("thesis/legacy")).unwrap();

        let listed = list_projects(vault).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].path, "thesis/a/paper");
        assert_eq!(listed[1].path, "thesis/b/paper");

        assert!(matches!(
            resolve_project(vault, "thesis/a/paper").unwrap(),
            WritingProjectLookup::Found(p) if p.project_id == id1
        ));
        assert!(matches!(
            resolve_project(vault, "b/paper").unwrap(),
            WritingProjectLookup::Found(p) if p.project_id == id2
        ));
        assert!(matches!(
            resolve_project(vault, &id1.to_uppercase()).unwrap(),
            WritingProjectLookup::Found(p) if p.path == "thesis/a/paper"
        ));
        assert!(matches!(
            resolve_project(vault, &vault.join("thesis/a/paper").to_string_lossy()).unwrap(),
            WritingProjectLookup::Found(p) if p.project_id == id1
        ));
        assert!(matches!(
            resolve_project(vault, "paper").unwrap(),
            WritingProjectLookup::Ambiguous(paths) if paths == ["thesis/a/paper", "thesis/b/paper"]
        ));
        assert!(matches!(
            resolve_project(vault, "missing").unwrap(),
            WritingProjectLookup::NotFound
        ));
    }

    #[test]
    fn set_and_clear_github_sync_preserve_manifest_and_normalize_fields() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let dir = vault.join("thesis/my-paper");
        let id = "33333333-3333-4333-8333-333333333333";
        write_manifest(&dir, sample_manifest(id, "My Paper"));

        let cfg = WritingGitHubSyncConfig {
            remote: "git@github.com:ada/my-paper.git".into(),
            branch: "draft".into(),
            mode: WritingSyncMode::Interval,
            interval_minutes: 30,
        };
        let updated = set_github_sync(vault, &dir, &cfg).unwrap();
        assert_eq!(
            updated.github_sync,
            Some(WritingGitHubSyncConfig {
                remote: "https://github.com/ada/my-paper.git".into(),
                branch: "draft".into(),
                mode: WritingSyncMode::Interval,
                interval_minutes: 30,
            })
        );

        let raw: Value =
            serde_json::from_slice(&fs::read(dir.join(WRITING_MANIFEST)).unwrap()).unwrap();
        assert_eq!(raw["futureField"]["keep"], true);
        assert_eq!(raw["githubSync"]["mode"], "interval");
        assert_eq!(raw["githubSync"]["intervalMinutes"], 30);

        let (cleared, removed) = clear_github_sync(vault, &dir).unwrap();
        assert!(removed);
        assert!(cleared.github_sync.is_none());
        let raw: Value =
            serde_json::from_slice(&fs::read(dir.join(WRITING_MANIFEST)).unwrap()).unwrap();
        assert!(raw.get("githubSync").is_none());
        assert_eq!(raw["futureField"]["keep"], true);

        let (_, removed_again) = clear_github_sync(vault, &dir).unwrap();
        assert!(!removed_again);
    }

    #[test]
    fn set_github_sync_rejects_invalid_options_nested_projects_and_shared_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let dir = vault.join("thesis/my-paper");
        let id = "44444444-4444-4444-8444-444444444444";
        write_manifest(&dir, sample_manifest(id, "My Paper"));

        let bad_remote = WritingGitHubSyncConfig {
            remote: "https://gitlab.com/ada/paper".into(),
            branch: "main".into(),
            mode: WritingSyncMode::Manual,
            interval_minutes: 15,
        };
        assert_eq!(
            set_github_sync(vault, &dir, &bad_remote)
                .unwrap_err()
                .code(),
            "writing_sync_invalid"
        );

        let bad_interval = WritingGitHubSyncConfig {
            remote: "https://github.com/ada/paper".into(),
            branch: "main".into(),
            mode: WritingSyncMode::Interval,
            interval_minutes: 10,
        };
        assert_eq!(
            set_github_sync(vault, &dir, &bad_interval)
                .unwrap_err()
                .code(),
            "writing_sync_invalid"
        );

        // Shared cloud writing project refuses GitHub sync binding.
        super::super::cloud::cloud_state(&vault.to_string_lossy(), id, Some("cp-1".into()))
            .unwrap();
        let valid = WritingGitHubSyncConfig {
            remote: "https://github.com/ada/paper".into(),
            branch: "main".into(),
            mode: WritingSyncMode::OnCompile,
            interval_minutes: 15,
        };
        assert_eq!(
            set_github_sync(vault, &dir, &valid).unwrap_err().code(),
            "writing_project_shared"
        );
        super::super::cloud::cloud_state(&vault.to_string_lossy(), id, Some(String::new()))
            .unwrap();

        // Nested manifest blocks binding.
        write_manifest(
            &dir.join("sub"),
            sample_manifest("55555555-5555-4555-8555-555555555555", "Nested"),
        );
        assert_eq!(
            set_github_sync(vault, &dir, &valid).unwrap_err().code(),
            "writing_invalid_project"
        );
    }

    #[test]
    fn set_github_sync_can_repair_malformed_existing_github_sync_field() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let dir = vault.join("thesis/my-paper");
        let id = "66666666-6666-4666-8666-666666666666";
        let mut manifest = sample_manifest(id, "My Paper");
        manifest["githubSync"] = serde_json::json!({ "remote": "not-github", "branch": "main" });
        write_manifest(&dir, manifest);

        let valid = WritingGitHubSyncConfig {
            remote: "github.com/ada/repaired".into(),
            branch: "main".into(),
            mode: WritingSyncMode::Manual,
            interval_minutes: 15,
        };
        let fixed = set_github_sync(vault, &dir, &valid).unwrap();
        assert_eq!(
            fixed.github_sync.unwrap().remote,
            "https://github.com/ada/repaired.git"
        );
    }
}
