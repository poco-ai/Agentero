//! `bash`: run a shell command in the working directory.
//!
//! Commands run non-interactively (stdin closed) with a timeout, in their own
//! process group on Unix so a timeout or cancel kills the whole tree; on
//! Windows the core `ProcessTree` job object does the same. Output is
//! captured (stdout then stderr) and head/tail truncated.
//!
//! Isolation: non-unrestricted sessions wrap commands in Seatbelt
//! (`sandbox-exec`) on macOS, Bubblewrap (`bwrap`) on Linux, and Job-Object +
//! PowerShell hardening + preflight `.git/hooks` guards on Windows (see
//! [`super::sandbox`]), while scrubbing harness API keys from child processes.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
/// Per-stream capture cap; beyond it only the tail is kept.
const MAX_CAPTURE_BYTES: usize = 2 * 1024 * 1024;

pub struct BashTool;

/// Shell program and the flag that introduces a command string.
fn shell_command() -> (PathBuf, &'static str) {
    #[cfg(windows)]
    {
        if let Some(bash) = agentero_core::process::resolve_command("bash") {
            return (bash, "-c");
        }
        (PathBuf::from("powershell.exe"), "-Command")
    }
    #[cfg(not(windows))]
    {
        for candidate in ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"] {
            let p = PathBuf::from(candidate);
            if p.exists() {
                return (p, "-c");
            }
        }
        (PathBuf::from("/bin/sh"), "-c")
    }
}

/// Human name of the shell, for the system prompt.
pub fn shell_name() -> String {
    let (path, _) = shell_command();
    path.file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "sh".into())
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    progress: Option<super::ProgressCallback>,
) -> (Vec<u8>, usize) {
    let mut kept: Vec<u8> = Vec::new();
    let mut dropped = 0usize;
    let mut buf = [0u8; 8192];
    let mut last_emit = Instant::now()
        .checked_sub(Duration::from_secs(1))
        .unwrap_or_else(Instant::now);
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                kept.extend_from_slice(&buf[..n]);
                if kept.len() > MAX_CAPTURE_BYTES {
                    let excess = kept.len() - MAX_CAPTURE_BYTES;
                    kept.drain(..excess);
                    dropped += excess;
                }
                if let Some(cb) = &progress {
                    if last_emit.elapsed() >= Duration::from_millis(250) {
                        last_emit = Instant::now();
                        let preview_start = kept.len().saturating_sub(4096);
                        let tail = String::from_utf8_lossy(&kept[preview_start..]);
                        cb(&tail);
                    }
                }
            }
        }
    }
    (kept, dropped)
}

#[async_trait]
impl Tool for BashTool {
    fn name(&self) -> &str {
        "bash"
    }
    fn description(&self) -> String {
        format!(
            "Run a shell command ({}) in the working directory and return its output and exit code. \
             Non-interactive: stdin is closed, so avoid commands that prompt. Default timeout 120s \
             (max 600s via `timeout_ms`). Set `background: true` for long-running commands (servers, \
             training jobs, builds) to return a `job_id` immediately and inspect later with \
             `task_output` or stop with `task_stop`. Prefer the dedicated tools for reading, \
             searching and editing files.",
            shell_name()
        )
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "description": {"type": "string", "description": "5-10 word summary shown to the user."},
                "timeout_ms": {"type": "integer", "minimum": 1000, "maximum": MAX_TIMEOUT_MS},
                "background": {
                    "type": "boolean",
                    "description": "Run in the background and return a job_id immediately (inspect later with task_output, stop with task_stop)."
                }
            },
            "required": ["command"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Execute
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Exec
    }
    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        args.get("description")
            .and_then(Value::as_str)
            .filter(|d| !d.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let cmd = args.get("command").and_then(Value::as_str).unwrap_or("");
                let first: String = cmd.lines().next().unwrap_or("").chars().take(80).collect();
                format!("$ {first}")
            })
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(command) = args.get("command").and_then(Value::as_str) else {
            return ToolOutput::error("missing required argument `command`");
        };
        let background = args
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let timeout = Duration::from_millis(
            args.get("timeout_ms")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TIMEOUT_MS)
                .clamp(1_000, MAX_TIMEOUT_MS),
        );
        let (shell, flag) = shell_command();
        let prepared = super::sandbox::prepare_shell_command(ctx, &shell, flag, command);
        if !prepared.sandboxed {
            if let Err(reason) = super::sandbox::check_unsandboxed_policy(ctx, command) {
                return ToolOutput::error(reason);
            }
        }
        let mut cmd = tokio::process::Command::new(&prepared.program);
        cmd.args(&prepared.args)
            .current_dir(&ctx.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for secret_key in super::sandbox::SCRUBBED_ENV_VARS {
            cmd.env_remove(secret_key);
        }
        if let Some(env) = agentero_core::process::discover::login_shell_env() {
            if let Some(path) = env.get("PATH") {
                cmd.env("PATH", path);
            }
        }
        cmd.env("AGENTERO_AGENT", "1")
            .env("PAGER", "cat")
            .env("GIT_PAGER", "cat")
            .env("GIT_TERMINAL_PROMPT", "0");
        for (k, v) in &ctx.env {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        cmd.process_group(0);
        agentero_core::process::hide_console_window_tokio(&mut cmd);

        if background {
            let label = args
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|d| !d.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    command
                        .lines()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(80)
                        .collect()
                });
            return match ctx.background.start(cmd, label, ctx.cwd.clone()) {
                Ok(info) => {
                    let pid_part = info.pid.map(|p| format!(" (pid {p})")).unwrap_or_default();
                    ToolOutput::ok(format!(
                        "Started background job `{}`{pid_part}: {}\n\
                         Working directory: {}\n\
                         Use `task_output` with `job_id: \"{}\"` (optional `wait_seconds`, `tail_chars`, `incremental`) to inspect status/output, or `task_stop` with `job_id: \"{}\"` to terminate it.",
                        info.id,
                        info.label,
                        info.workdir.display(),
                        info.id,
                        info.id,
                    ))
                }
                Err(e) => ToolOutput::error(format!("failed to start background job: {e}")),
            };
        }

        let started = Instant::now();
        let mut child = match agentero_core::process::ProcessTree::spawn(&mut cmd) {
            Ok(c) => c,
            Err(e) => {
                return ToolOutput::error(format!("failed to start {}: {e}", shell.display()))
            }
        };
        let pid = child.id();
        let stdout = child.stdout().take();
        let stderr = child.stderr().take();
        let out_progress = ctx.progress.clone();
        let err_progress = ctx.progress.clone();
        let mut out_task = tokio::spawn(async move {
            match stdout {
                Some(s) => read_capped(s, out_progress).await,
                None => (Vec::new(), 0),
            }
        });
        let mut err_task = tokio::spawn(async move {
            match stderr {
                Some(s) => read_capped(s, err_progress).await,
                None => (Vec::new(), 0),
            }
        });

        enum End {
            Exited(std::io::Result<std::process::ExitStatus>),
            Timeout,
            Cancelled,
        }
        let end = tokio::select! {
            status = child.wait() => End::Exited(status),
            () = tokio::time::sleep(timeout) => End::Timeout,
            () = ctx.cancel.cancelled() => End::Cancelled,
        };
        if !matches!(end, End::Exited(_)) {
            super::background::kill_process_tree(pid);
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        // Grandchildren may hold the pipes open; bound both drains concurrently
        // and abort any hung reader task so it never leaks.
        let drain = Duration::from_secs(2);
        let ((out, out_dropped), (err, err_dropped)) = tokio::select! {
            res = async {
                let o = (&mut out_task).await.unwrap_or_default();
                let e = (&mut err_task).await.unwrap_or_default();
                (o, e)
            } => res,
            () = tokio::time::sleep(drain) => {
                out_task.abort();
                err_task.abort();
                ((Vec::new(), 0), (Vec::new(), 0))
            }
        };

        let mut text = String::new();
        if out_dropped > 0 {
            text.push_str(&format!(
                "[{out_dropped} earlier bytes of stdout dropped]\n"
            ));
        }
        text.push_str(&String::from_utf8_lossy(&out));
        if !err.is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str("[stderr]\n");
            if err_dropped > 0 {
                text.push_str(&format!("[{err_dropped} earlier bytes dropped]\n"));
            }
            text.push_str(&String::from_utf8_lossy(&err));
        }
        let elapsed = started.elapsed().as_secs_f32();
        let (footer, is_error) = match end {
            End::Exited(Ok(status)) => match status.code() {
                Some(0) => (format!("[exit code 0 · {elapsed:.1}s]"), false),
                Some(code) => (format!("[exit code {code} · {elapsed:.1}s]"), true),
                None => (format!("[terminated by signal · {elapsed:.1}s]"), true),
            },
            End::Exited(Err(e)) => (format!("[wait failed: {e}]"), true),
            End::Timeout => (
                format!("[timed out after {}s; process killed]", timeout.as_secs()),
                true,
            ),
            End::Cancelled => ("[cancelled by user; process killed]".to_string(), true),
        };
        let body = ctx.cap_tool_output("bash", text.trim_end(), MAX_TOOL_OUTPUT_CHARS);
        let latex_summary = {
            let cmd_lower = command.to_ascii_lowercase();
            let looks_like_latex = cmd_lower.contains("pdflatex")
                || cmd_lower.contains("xelatex")
                || cmd_lower.contains("lualatex")
                || cmd_lower.contains("latexmk")
                || cmd_lower.contains("tectonic")
                || cmd_lower.contains("bibtex")
                || cmd_lower.contains("biber");
            if looks_like_latex {
                let errs = super::diagnostics::extract_latex_log_errors(&text);
                if errs.is_empty() {
                    String::new()
                } else {
                    format!(
                        "\n<latex_log_summary>\n- {}\n</latex_log_summary>",
                        errs.join("\n- ")
                    )
                }
            } else {
                String::new()
            }
        };
        let content = if body.is_empty() {
            format!("{footer}{latex_summary}")
        } else {
            format!("{body}\n{footer}{latex_summary}")
        };
        ToolOutput {
            content,
            is_error,
            ..Default::default()
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_command_and_reports_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let out = BashTool
            .call(
                &ctx,
                json!({"command": "echo hello; echo oops 1>&2; exit 3"}),
            )
            .await;
        assert!(out.is_error);
        assert!(out.content.contains("hello"));
        assert!(out.content.contains("[stderr]\noops"));
        assert!(out.content.contains("exit code 3"));
    }

    #[tokio::test]
    async fn times_out_and_kills_tree() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let start = Instant::now();
        let out = BashTool
            .call(
                &ctx,
                json!({"command": "sleep 30 & sleep 30", "timeout_ms": 1000}),
            )
            .await;
        assert!(out.content.contains("timed out"), "{}", out.content);
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn cancellation_stops_command() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let cancel = ctx.cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            cancel.cancel();
        });
        let out = BashTool.call(&ctx, json!({"command": "sleep 30"})).await;
        assert!(out.content.contains("cancelled"));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn seatbelt_confines_writes_when_available() {
        if !crate::tools::sandbox::macos::seatbelt_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".git/hooks")).unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);

        // Workspace writes succeed.
        let ok = BashTool
            .call(&ctx, json!({"command": "echo allowed > inside.txt"}))
            .await;
        assert!(!ok.is_error, "{}", ok.content);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("inside.txt")).unwrap(),
            "allowed\n"
        );

        // `.git/hooks` inside the workspace is write-protected.
        let hook = BashTool
            .call(&ctx, json!({"command": "echo pwn > .git/hooks/pre-commit"}))
            .await;
        assert!(
            hook.is_error,
            "expected hook write to fail: {}",
            hook.content
        );
        assert!(!dir.path().join(".git/hooks/pre-commit").exists());

        // Paths outside workspace + temp directories (e.g. $HOME) are write-protected.
        if let Some(home) = dirs::home_dir() {
            let probe = home.join(format!(
                ".agentero-seatbelt-probe-{}",
                uuid::Uuid::new_v4().simple()
            ));
            assert!(!probe.exists());
            let denied = BashTool
                .call(
                    &ctx,
                    json!({"command": format!("touch '{}'", probe.display())}),
                )
                .await;
            let _ = std::fs::remove_file(&probe);
            assert!(
                denied.is_error,
                "expected write outside workspace to fail: {}",
                denied.content
            );
        }
    }
}
