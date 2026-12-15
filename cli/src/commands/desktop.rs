//! Execute an acknowledged command in the desktop process that owns the workspace.
use crate::error::{CliError, ExitCode};
use crate::resolve::{resolve_vault, GlobalOpts};
use agentero_core::features::context::{CLI_GRANT_ENV, TURN_ENV};
use agentero_core::features::open_request::desktop::{
    active_endpoint, private_dir, write_packet, WorkspaceReply, WorkspaceRequest,
};
use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn unavailable(message: &str) -> CliError {
    CliError::new("host_unavailable", message, ExitCode::Unavailable)
}

fn turn_token() -> Option<String> {
    std::env::var(CLI_GRANT_ENV)
        .or_else(|_| std::env::var(TURN_ENV))
        .ok()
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
    let same = std::env::var(agentero_core::features::context::VAULT_ENV)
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
        turn_mailbox(globals)
    } else {
        None
    };
    let vault = if matches!(route, "app open" | "app split") || globals.vault_flag.is_some() {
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

pub async fn run_granted(name: &str, args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let token = std::env::var(CLI_GRANT_ENV).map_err(|_| {
        CliError::new(
            "scope_denied",
            "missing turn handle",
            ExitCode::NeedsConfirmation,
        )
    })?;
    let mailbox = turn_mailbox(globals);
    send(name, args, None, Some(token), globals, 0, mailbox).await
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
    let deadline = Instant::now() + Duration::from_secs(65 + wait);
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
            endpoint.ok_or_else(|| {
                // A hosted turn should have resolved its vault and used the
                // in-vault mailbox; landing here means the vault was unknown
                // (shell outside it, no AGENTERO_VAULT) and the config-dir
                // endpoint is unreachable — typical of an agent file sandbox.
                if token.is_some() {
                    unavailable(
                        "the desktop CLI endpoint is not reachable from this shell; \
                         set AGENTERO_VAULT to the vault root so calls use the vault mailbox",
                    )
                } else {
                    unavailable("open Agentero desktop and retry")
                }
            })?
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
    // Name the mailbox: a hosted call that timed out in the config dir means the
    // vault was not resolved (no AGENTERO_VAULT, cwd outside the vault), while a
    // timeout under `<vault>/.agentero/ipc` means the desktop never polled it.
    Err(unavailable(&format!(
        "desktop did not acknowledge the command before the timeout (mailbox: {})",
        dir.path().display()
    )))
}
