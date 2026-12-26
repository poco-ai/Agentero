//! `agentero writing sync *` — configure and run per-project GitHub sync
//! stored in `agentero.project.json` (`githubSync`), matching the desktop app.

use crate::dispatch::{required, string};
use crate::error::{CliError, ExitCode};
use crate::prompt;
use crate::resolve::{resolve_vault, GlobalOpts};
use agentero_core::features::writing::{
    manifest::{
        self, WritingGitHubSyncConfig, WritingProjectEntry, WritingProjectLookup, WritingSyncMode,
        DEFAULT_WRITING_SYNC_BRANCH, DEFAULT_WRITING_SYNC_INTERVAL_MINUTES,
    },
    sync as writing_sync,
};
use serde_json::{json, Value};
use std::path::Path;

fn project_payload(entry: &WritingProjectEntry) -> Value {
    let github_sync = entry.github_sync.as_ref().map(|cfg| {
        json!({
            "remote": cfg.remote,
            "branch": cfg.branch,
            "mode": cfg.mode.as_str(),
            "intervalMinutes": cfg.interval_minutes,
        })
    });
    json!({
        "path": entry.path,
        "project_id": entry.project_id,
        "name": entry.name,
        "main_file": entry.main_file,
        "compiler": entry.compiler,
        "github_sync": github_sync,
    })
}

fn writing_sync_not_configured(path: &str) -> CliError {
    CliError::new(
        "writing_sync_not_configured",
        format!("writing project '{path}' has no GitHub sync repository configured (run `agentero writing sync connect {path} <github-url>`)"),
        ExitCode::Business,
    )
}

fn looks_like_legacy_project(vault: &Path, selector: &str) -> bool {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return false;
    }
    let rel = if Path::new(trimmed).is_absolute() {
        let vault_canon = agentero_core::fs::canonicalize_best_effort(vault);
        let abs = agentero_core::fs::canonicalize_best_effort(Path::new(trimmed));
        let Ok(stripped) = abs.strip_prefix(&vault_canon) else {
            return false;
        };
        stripped.to_string_lossy().replace('\\', "/")
    } else {
        trimmed
            .replace('\\', "/")
            .trim_start_matches("./")
            .trim_end_matches('/')
            .to_string()
    };
    let candidate = if rel.starts_with("thesis/") || rel == "thesis" {
        vault.join(&rel)
    } else {
        vault.join("thesis").join(&rel)
    };
    candidate.is_dir() && !candidate.join(manifest::WRITING_MANIFEST).exists()
}

fn resolve_entry(
    vault: &Path,
    selector: &str,
    for_update: bool,
) -> Result<WritingProjectEntry, CliError> {
    let lookup = if for_update {
        manifest::resolve_project_for_update(vault, selector)?
    } else {
        manifest::resolve_project(vault, selector)?
    };
    match lookup {
        WritingProjectLookup::Found(entry) => Ok(entry),
        WritingProjectLookup::Ambiguous(candidates) => Err(CliError::with_details(
            "ambiguous",
            format!(
                "Multiple writing projects match '{selector}'. Retry with a vault-relative path from candidates (e.g. {})",
                candidates.first().map(String::as_str).unwrap_or("thesis/<project>")
            ),
            json!({ "candidates": candidates }),
            ExitCode::Conflict,
        )),
        WritingProjectLookup::NotFound => {
            if looks_like_legacy_project(vault, selector) {
                Err(CliError::new(
                    "writing_project_manifest_missing",
                    format!(
                        "writing project '{selector}' has no {} file; create or migrate it as a declared project under thesis/ first",
                        manifest::WRITING_MANIFEST
                    ),
                    ExitCode::Business,
                ))
            } else {
                Err(CliError::new(
                    "writing_project_not_found",
                    format!("No writing project matches '{selector}' under thesis/"),
                    ExitCode::Vault,
                ))
            }
        }
    }
}

fn status(vault: &Path, selector: Option<&str>) -> Result<Value, CliError> {
    if let Some(selector) = selector {
        let entry = resolve_entry(vault, selector, false)?;
        return Ok(project_payload(&entry));
    }
    let items: Vec<Value> = manifest::list_projects(vault)?
        .iter()
        .map(project_payload)
        .collect();
    Ok(json!({ "items": items }))
}

fn connect(vault: &Path, args: &Value) -> Result<Value, CliError> {
    let selector = required(args, "project")?;
    let remote = required(args, "remote")?;
    let entry = resolve_entry(vault, selector, true)?;
    let existing = entry.github_sync.as_ref();

    let branch = string(args, "branch")
        .or_else(|| existing.map(|cfg| cfg.branch.as_str()))
        .unwrap_or(DEFAULT_WRITING_SYNC_BRANCH);
    let mode = match string(args, "mode") {
        Some(raw) => WritingSyncMode::parse(raw)?,
        None => existing.map(|cfg| cfg.mode).unwrap_or_default(),
    };
    let interval_minutes = match args.get("interval").and_then(Value::as_u64) {
        Some(raw) => u32::try_from(raw)
            .map_err(|_| CliError::usage("interval must be 5, 15, 30, or 60 minutes"))?,
        None => existing
            .map(|cfg| cfg.interval_minutes)
            .unwrap_or(DEFAULT_WRITING_SYNC_INTERVAL_MINUTES),
    };
    let cfg = WritingGitHubSyncConfig {
        remote: remote.to_string(),
        branch: branch.to_string(),
        mode,
        interval_minutes,
    };
    let updated = manifest::set_github_sync(vault, &entry.directory, &cfg)?;
    Ok(project_payload(&updated))
}

fn disconnect(vault: &Path, args: &Value, g: &GlobalOpts) -> Result<Value, CliError> {
    let selector = required(args, "project")?;
    let entry = resolve_entry(vault, selector, true)?;
    if !manifest::has_github_sync_field(&entry.directory)? {
        return Err(writing_sync_not_configured(&entry.path));
    }
    let message = format!(
        "Remove the GitHub sync binding from {} ({})? Local files and the remote repository stay untouched.",
        entry.path,
        manifest::WRITING_MANIFEST
    );
    if !prompt::confirm(g, &message, false)? {
        return Err(CliError::needs_confirmation("disconnect cancelled"));
    }
    let (updated, removed) = manifest::clear_github_sync(vault, &entry.directory)?;
    Ok(json!({
        "changed": removed,
        "preview": false,
        "items": [{
            "path": updated.path,
            "outcome": if removed { "disconnected" } else { "unchanged" },
        }],
    }))
}

async fn run(vault: &Path, args: &Value) -> Result<Value, CliError> {
    let selector = required(args, "project")?;
    let entry = resolve_entry(vault, selector, false)?;
    let cfg = entry
        .github_sync
        .as_ref()
        .ok_or_else(|| writing_sync_not_configured(&entry.path))?;
    let report = writing_sync::sync_project(&entry.directory, &cfg.remote, &cfg.branch).await?;
    match report.code.as_str() {
        "pushed" | "pulled" | "clean" => Ok(json!({
            "path": entry.path,
            "project_id": entry.project_id,
            "repository": cfg.remote,
            "branch": cfg.branch,
            "committed": report.committed,
            "pushed": report.pushed,
            "has_remote": report.remote,
            "code": report.code,
            "detail": report.detail,
        })),
        code => {
            let exit = match code {
                "conflict" => ExitCode::Conflict,
                "git_missing" => ExitCode::Unavailable,
                _ => ExitCode::Business,
            };
            let error_code = match code {
                "auth" => "auth_failed",
                other => other,
            };
            let message = if report.detail.trim().is_empty() {
                format!("writing sync failed ({code}) for {}", entry.path)
            } else {
                format!(
                    "writing sync failed ({code}) for {}: {}",
                    entry.path, report.detail
                )
            };
            Err(CliError::with_details(
                error_code,
                message,
                json!({
                    "path": entry.path,
                    "repository": cfg.remote,
                    "branch": cfg.branch,
                    "code": report.code,
                    "detail": report.detail,
                }),
                exit,
            ))
        }
    }
}

pub async fn dispatch(route: &str, a: &Value, g: &GlobalOpts) -> Result<Value, CliError> {
    let vault = resolve_vault(g)?;
    match route {
        "writing sync status" => status(&vault, string(a, "project")),
        "writing sync connect" => connect(&vault, a),
        "writing sync disconnect" => disconnect(&vault, a, g),
        "writing sync run" => run(&vault, a).await,
        _ => Err(CliError::usage("unknown writing operation")),
    }
}
