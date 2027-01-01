//! CLI handlers for `workflow` and `job` commands forwarded to Agentero desktop.

use crate::commands::desktop;
use crate::error::{CliError, ExitCode};
use crate::resolve::GlobalOpts;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub(crate) fn preview_text(preview: &Value) -> String {
    let data = &preview["result"];
    let field = |key: &str| data[key].as_str().unwrap_or_default();
    format!(
        "{}\nAgent: {} ({}) · Model: {}\nFocus: {}\n\n{}\n\n{}\n--confirm {}",
        preview["target"].as_str().unwrap_or_default(),
        field("agent_name"),
        field("agent_id"),
        data["model_id"].as_str().unwrap_or("agent default"),
        field("focus"),
        field("manuscript"),
        field("warning"),
        field("confirmation")
    )
}

pub(crate) async fn review(args: &Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let mut body = json!({"target":args["target"], "agent":args["agent"], "focus":args["focus"]});
    if args["preview"] == true {
        body["preview"] = json!(true);
        return desktop::run("workflow review", body, globals).await;
    }
    if let Some(code) = args["confirm"].as_str() {
        body["confirm"] = json!(code);
    } else {
        if !crate::prompt::allows_interactive(globals) {
            return Err(CliError::needs_confirmation(
                "Review may use a cloud model. Check the masked manuscript and agent with --preview, then pass --confirm <confirmation>.",
            ));
        }
        let mut request = body.clone();
        request["preview"] = json!(true);
        let preview = desktop::run("workflow review", request, globals).await?;
        eprintln!("{}", preview_text(&preview));
        if !crate::prompt::confirm(
            globals,
            "Send this manuscript to the agent shown above?",
            false,
        )? {
            return Err(CliError::needs_confirmation(
                "Review cancelled. Nothing was sent.",
            ));
        }
        body["confirm"] = preview["result"]["confirmation"].clone();
    }
    submit(
        "workflow review",
        body,
        args["async"] == true,
        args["timeout"].as_u64(),
        globals,
    )
    .await
}

fn is_terminal_state(state: &str) -> bool {
    matches!(state, "succeeded" | "failed" | "cancelled" | "skipped")
}

/// Submit a workflow job via Desktop IPC. Returns immediately when `is_async`
/// is true; otherwise delegates to [`wait_job`] using the returned job id.
pub(crate) async fn submit(
    route: &str,
    args: Value,
    is_async: bool,
    timeout_secs: Option<u64>,
    globals: &GlobalOpts,
) -> Result<Value, CliError> {
    let snapshot = desktop::run(route, args, globals).await?;
    if is_async {
        return Ok(snapshot);
    }
    let id = snapshot["id"]
        .as_str()
        .ok_or_else(|| CliError::message("desktop returned a workflow job without an id"))?;
    wait_job(id, timeout_secs, globals).await
}

/// Poll `job status` until the job reaches a terminal state or `timeout_secs`
/// elapses. Timing out leaves the desktop job running.
pub(crate) async fn wait_job(
    id: &str,
    timeout_secs: Option<u64>,
    globals: &GlobalOpts,
) -> Result<Value, CliError> {
    let deadline = timeout_secs.map(|s| Instant::now() + Duration::from_secs(s));
    let mut interval = Duration::from_millis(200);
    let mut last_seq: Option<u64> = None;
    let mut last_phase: Option<String> = None;
    let mut last_progress: Option<u64> = None;

    loop {
        let snapshot = desktop::run("job status", json!({ "id": id }), globals).await?;
        let state = snapshot["state"].as_str().unwrap_or("");
        let seq = snapshot["seq"].as_u64();
        let phase = snapshot["phase"].as_str().map(str::to_owned);
        let progress = snapshot["progress"].as_u64();

        if globals.format == crate::output::OutputFormat::Text
            && !globals.quiet
            && !is_terminal_state(state)
            && (seq != last_seq || phase != last_phase || progress != last_progress)
        {
            let pct = progress.map(|p| format!(" {p}%")).unwrap_or_default();
            let detail = phase.as_deref().unwrap_or(state);
            eprintln!("{state}{pct}  {detail}");
            last_seq = seq;
            last_phase = phase;
            last_progress = progress;
        }

        if is_terminal_state(state) {
            return settle_exit(snapshot);
        }

        if let Some(limit) = deadline {
            if Instant::now() >= limit {
                return Err(CliError::with_details(
                    "job_wait_timeout",
                    format!(
                        "timed out waiting for job '{id}' (still {state}); the desktop job continues running"
                    ),
                    json!({
                        "id": snapshot["id"],
                        "workflow": snapshot["workflow"],
                        "state": snapshot["state"],
                        "phase": snapshot["phase"],
                        "progress": snapshot["progress"],
                    }),
                    ExitCode::Business,
                ));
            }
            let remaining = limit.saturating_duration_since(Instant::now());
            tokio::time::sleep(interval.min(remaining)).await;
        } else {
            tokio::time::sleep(interval).await;
        }
        if interval < Duration::from_millis(500) {
            interval = Duration::from_millis(500);
        }
    }
}

fn settle_exit(snapshot: Value) -> Result<Value, CliError> {
    let state = snapshot["state"].as_str().unwrap_or("");
    match state {
        "succeeded" => Ok(snapshot),
        "skipped" => {
            let phase = snapshot["phase"].as_str().unwrap_or("");
            if phase == "dependency failed" {
                return Err(CliError::with_details(
                    "dependency_failed",
                    snapshot["error"]["message"].as_str().unwrap_or(
                        "workflow skipped because a prerequisite job failed or was cancelled",
                    ),
                    json!({
                        "id": snapshot["id"],
                        "workflow": snapshot["workflow"],
                        "state": snapshot["state"],
                        "depends_on": snapshot["depends_on"],
                        "phase": snapshot["phase"],
                    }),
                    ExitCode::Business,
                ));
            }
            Ok(snapshot)
        }
        "cancelled" => {
            let msg = snapshot["error"]["message"]
                .as_str()
                .unwrap_or("workflow job cancelled")
                .to_owned();
            Err(CliError::with_details(
                "job_cancelled",
                msg,
                snapshot,
                ExitCode::Business,
            ))
        }
        _ => {
            let code = snapshot["error"]["code"]
                .as_str()
                .unwrap_or("job_failed")
                .to_owned();
            let msg = snapshot["error"]["message"]
                .as_str()
                .unwrap_or("workflow job failed")
                .to_owned();
            Err(CliError::with_details(
                &code,
                msg,
                snapshot,
                ExitCode::Business,
            ))
        }
    }
}

pub(crate) async fn job_list(args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    desktop::run("job list", args, globals).await
}

pub(crate) async fn job_status(args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    desktop::run("job status", args, globals).await
}

pub(crate) async fn job_cancel(args: Value, globals: &GlobalOpts) -> Result<Value, CliError> {
    let snapshot = desktop::run("job cancel", args, globals).await?;
    if globals.format == crate::output::OutputFormat::Text && !globals.quiet {
        eprintln!("Cancellation requested for the shared desktop job.");
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settle_exit_distinguishes_cache_skip_from_dependency_failure() {
        let cached = json!({
            "id": "j1",
            "workflow": "analyze",
            "state": "skipped",
            "phase": "cached",
            "depends_on": [],
            "result": { "from_cache": true },
            "error": null,
        });
        assert!(settle_exit(cached).is_ok());

        let dep_failed = json!({
            "id": "j2",
            "workflow": "translate",
            "state": "skipped",
            "phase": "dependency failed",
            "depends_on": ["j1"],
            "result": null,
            "error": null,
        });
        let err = settle_exit(dep_failed).unwrap_err();
        assert_eq!(err.code, "dependency_failed");
        assert_eq!(err.exit_code(), ExitCode::Business);
        assert_eq!(err.details["depends_on"], json!(["j1"]));
    }

    #[test]
    fn settle_exit_surfaces_failed_and_cancelled_errors() {
        let failed = json!({
            "id": "j3",
            "workflow": "deep-read",
            "state": "failed",
            "result": null,
            "error": { "code": "paper_read_failed", "message": "notes missing" },
        });
        let err = settle_exit(failed).unwrap_err();
        assert_eq!(err.code, "paper_read_failed");
        assert_eq!(err.message, "notes missing");
        assert_eq!(err.details["id"], "j3");

        let cancelled = json!({
            "id": "j4",
            "workflow": "scan-citing",
            "state": "cancelled",
            "result": null,
            "error": null,
        });
        let err = settle_exit(cancelled).unwrap_err();
        assert_eq!(err.code, "job_cancelled");
        assert_eq!(err.details["id"], "j4");
    }
}
