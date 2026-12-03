//! Experiment commands: submit/cancel route to the desktop host over the
//! workspace mailbox (tunnel lives there); list/status read the local vault
//! mirror the host keeps current.

use crate::commands::desktop;
use crate::error::{CliError, ExitCode};
use crate::interface::Operation;
use crate::resolve::{resolve_vault, GlobalOpts};
use agentero_core::features::tasks::TaskVaultStore;
use serde_json::{json, Value};

pub async fn run(op: &Operation, args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    match op.path {
        "experiment submit" => submit(op, args, globals).await,
        "experiment cancel" => cancel(op, args, globals).await,
        "experiment list" => list(args, globals).await,
        "experiment status" => status(args, globals).await,
        other => Err(CliError::usage(format!(
            "unknown experiment command: {other}"
        ))),
    }
}

/// Best-effort local vault of the caller (for the board mirror).
fn mirror_vault(globals: &GlobalOpts) -> Option<String> {
    resolve_vault(globals)
        .ok()
        .map(|p| p.to_string_lossy().to_string())
}

async fn submit(_op: &Operation, mut args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    // Prompt comes from --input (file or stdin), like `delegate run`.
    if !args["prompt"].is_string() {
        let input = args["input"]
            .as_str()
            .ok_or_else(|| CliError::usage("provide --input FILE or --input -"))?;
        let prompt = if input == "-" {
            use std::io::Read;
            let mut body = String::new();
            std::io::stdin().lock().read_to_string(&mut body)?;
            body
        } else {
            std::fs::read_to_string(input)?
        };
        args["prompt"] = json!(prompt);
    }
    if args["request_id"].is_null() {
        args["request_id"] = json!(uuid::Uuid::new_v4().to_string());
    }
    if args["vault"].is_null() {
        if let Some(vault) = mirror_vault(globals) {
            args["vault"] = json!(vault);
        }
    }
    desktop::run("experiment submit", args, globals).await
}

async fn cancel(_op: &Operation, mut args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    if args["id"].is_null() {
        return Err(CliError::usage("experiment cancel requires a task id"));
    }
    if args["vault"].is_null() {
        if let Some(vault) = mirror_vault(globals) {
            args["vault"] = json!(vault);
        }
    }
    desktop::run("experiment cancel", args, globals).await
}

async fn store(globals: &GlobalOpts, args: &Value) -> Result<TaskVaultStore, CliError> {
    // The store is vault-scoped: prefer the command's --vault, then the
    // usual resolution chain.
    if let Some(vault) = args["vault"].as_str() {
        let path = crate::resolve::named_vault(std::path::Path::new(vault))?;
        return Ok(TaskVaultStore::new(path));
    }
    let vault = resolve_vault(globals)?;
    Ok(TaskVaultStore::new(vault))
}

async fn list(args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let store = store(globals, &args).await?;
    let records = tokio::task::spawn_blocking(move || store.list_records())
        .await
        .map_err(|e| CliError::message(e.to_string()))??;
    let rows: Vec<Value> = records
        .iter()
        .map(|record| {
            json!({
                "id": record.id.as_str(),
                "title": record.title,
                "status": record.status.as_str(),
                "statusReason": record.status_reason,
                "agent": record.agent_label,
                "node": record.node.destination,
                "submittedAt": record.timestamps.submitted_at,
                "endedAt": record.timestamps.ended_at,
            })
        })
        .collect();
    Ok(json!({"tasks": rows}))
}

async fn status(args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let id = args["id"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| CliError::usage("experiment status requires a task id"))?;
    let store = store(globals, &args).await?;
    let lookup = id.clone();
    let (record, events) = tokio::task::spawn_blocking(move || {
        let record = store.load_record(&lookup)?;
        let events = store.events_after(&lookup, 0)?;
        Ok::<_, agentero_core::error::AppError>((record, events))
    })
    .await
    .map_err(|e| CliError::message(e.to_string()))?
    .map_err(|e| CliError::new("task_not_found", format!("{}: {e}", id), ExitCode::Vault))?;
    Ok(json!({"task": record, "events": events}))
}
