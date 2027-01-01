//! Execute an acknowledged command in the desktop process that owns the workspace.
use crate::error::{CliError, ExitCode};
use crate::resolve::{resolve_vault, GlobalOpts};
use agentero_core::features::context::{TURN_ENV, VAULT_ENV};
use agentero_core::features::open_request::desktop::{
    active_endpoint, private_dir, write_packet, WorkspaceReply, WorkspaceRequest,
};
use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn unavailable(message: &str) -> CliError {
    CliError::new("host_unavailable", message, ExitCode::Unavailable)
}

/// A hosted invocation must never reach standalone discovery or execution.
/// VAULT_ENV alone remains a supported standalone vault selector.
pub fn check_binding(required: bool) -> Result<(), CliError> {
    if !required && std::env::var_os(TURN_ENV).is_none() {
        return Ok(());
    }
    if turn_token().is_none_or(|token| token.trim().is_empty()) {
        return Err(unavailable("Missing desktop turn binding"));
    }
    if std::env::var(VAULT_ENV).map_or(true, |vault| vault.trim().is_empty()) {
        return Err(unavailable("Missing desktop vault binding"));
    }
    Ok(())
}

pub fn turn_token() -> Option<String> {
    std::env::var(TURN_ENV).ok()
}

/// A hosted turn drops requests into its vault's fixed mailbox, the only
/// location an agent file sandbox can write. User shells use the config-dir
/// endpoint, which also supports cold-starting the desktop.
fn turn_mailbox(globals: &GlobalOpts) -> Option<PathBuf> {
    let vault = resolve_vault(globals).ok()?;
    let dir = vault.join(".agentero").join("ipc");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Tolerate an explicit `--vault` flag only when it resolves to the exact vault
/// already bound by `AGENTERO_VAULT`; reject mismatches consistently.
pub fn validate_hosted_vault(globals: &GlobalOpts) -> Result<(), CliError> {
    let Some(flag) = globals.vault_flag.as_deref() else {
        return Ok(());
    };
    let same = std::env::var(VAULT_ENV)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .and_then(|bound| {
            let expected = crate::resolve::named_vault(std::path::Path::new(&bound)).ok()?;
            let provided = crate::resolve::named_vault(flag).ok()?;
            Some(expected == provided)
        })
        .unwrap_or(false);
    if same {
        Ok(())
    } else {
        Err(CliError::new(
            "context_scope",
            "a hosted turn selects its vault",
            ExitCode::NeedsConfirmation,
        ))
    }
}

pub async fn run(route: &str, args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let wait = args["wait"].as_u64().unwrap_or(0).min(300);
    let token = turn_token();
    if token.is_some() {
        validate_hosted_vault(globals)?;
    }
    let mailbox = if token.is_some() {
        Some(
            turn_mailbox(globals)
                .ok_or_else(|| unavailable("Desktop vault mailbox unavailable"))?,
        )
    } else {
        None
    };
    let vault = if token.is_some()
        || matches!(route, "app open" | "app split")
        || route.starts_with("job ")
        || route.starts_with("workflow ")
        || globals.vault_flag.is_some()
    {
        Some(resolve_vault(globals)?)
    } else {
        None
    };
    let limit = args["limit"].as_u64();
    let cursor = args["cursor"].as_str().map(str::to_owned);
    let result = send(route, args, vault, token, globals, wait, mailbox).await?;
    if route == "app views" {
        return paginate_views(result, limit, cursor.as_deref());
    }
    Ok(result)
}

fn paginate_views(
    mut result: Value,
    limit: Option<u64>,
    cursor: Option<&str>,
) -> Result<Value, CliError> {
    use agentero_core::features::evidence::content_revision;
    let items = result["items"].as_array().cloned().unwrap_or_default();
    let revision = content_revision(&serde_json::to_vec(&items)?);
    let offset = match cursor {
        None => 0,
        Some(c) => c
            .strip_prefix(&format!("{revision}:"))
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|n| *n <= items.len())
            .ok_or_else(|| {
                CliError::new(
                    "stale_cursor",
                    "desktop view list changed; start again",
                    ExitCode::Conflict,
                )
            })?,
    };
    let take = limit.unwrap_or(50).clamp(1, 200) as usize;
    let end = offset.saturating_add(take).min(items.len());
    result["items"] = serde_json::json!(&items[offset..end]);
    result["next_cursor"] =
        serde_json::json!((end < items.len()).then(|| format!("{revision}:{end}")));
    Ok(result)
}

async fn send(
    route: &str,
    args: Value,
    vault: Option<PathBuf>,
    token: Option<String>,
    globals: &GlobalOpts,
    wait: u64,
    mailbox: Option<PathBuf>,
) -> Result<Value, CliError> {
    // Cold desktop startup may load the PDF backend and restore a workspace.
    let timeout = if token.is_some() { 365 } else { 65 };
    let deadline = Instant::now() + Duration::from_secs(timeout + wait);
    let endpoint = match mailbox {
        Some(dir) => dir,
        None => {
            let mut endpoint = active_endpoint();
            if endpoint.is_none() && route == "app open" {
                let vault = vault
                    .as_deref()
                    .ok_or_else(|| CliError::usage("select a vault to open"))?;
                super::open::run(vault, globals)?;
                while endpoint.is_none() && Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    endpoint = active_endpoint();
                }
            }
            endpoint.ok_or_else(|| unavailable("open Agentero desktop and retry"))?
        }
    };
    let dir = private_dir(Some(&endpoint), "request-")?;
    let id = dir
        .path()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let req = WorkspaceRequest {
        id: id.clone(),
        route: route.to_owned(),
        vault: vault.map(|p| p.display().to_string()),
        token,
        args,
    };
    write_packet(dir.path(), "request", &req)?;
    while Instant::now() < deadline {
        match std::fs::File::open(dir.path().join("reply")) {
            Ok(file) => {
                let reply: WorkspaceReply = serde_json::from_reader(file)?;
                if reply.id != id {
                    return Err(CliError::message("unexpected desktop response"));
                }
                if let Some(error) = reply.error {
                    return Err(CliError::message(error));
                }
                if let Some(code) = reply.value["error_code"].as_str() {
                    return Err(CliError::domain(
                        code,
                        reply.value["message"].as_str().unwrap_or(code),
                        reply.value["details"].clone(),
                    ));
                }
                return Ok(reply.value);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Err(unavailable(&format!(
        "desktop did not acknowledge the command before the timeout (mailbox: {})",
        dir.path().display()
    )))
}
