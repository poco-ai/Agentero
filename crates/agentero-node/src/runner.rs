//! Experiment process runner: launch, line-to-event adaptation, and
//! process-group termination.
//!
//! The runner is agent-agnostic: the desktop resolves which agent binary to
//! run and submits a plain `program + args + env` launch spec. Stdout lines
//! become events either raw (any process) or parsed when the child emits
//! OpenCode's headless JSON stream (`opencode run --format json`), which the
//! adapter detects on the first parsable line. Termination targets the whole
//! process group so agent children cannot outlive a cancelled task.

use agentero_core::error::AppError;
use agentero_core::features::tasks::LaunchSpec;
use std::path::Path;

/// One adapted stdout line: the event type constant, optional text, optional
/// structured payload.
#[derive(Debug, Clone, PartialEq)]
pub struct LineEvent {
    pub kind: &'static str,
    pub text: Option<String>,
    pub payload: Option<serde_json::Value>,
}

/// Stateful stdout-line adapter. Auto-detects OpenCode's JSON stream on the
/// first parsable line; everything else is passed through as raw stdout.
#[derive(Debug, Default)]
pub struct LineAdapter {
    json_mode: Option<bool>,
}

impl LineAdapter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adapt one stdout line. `None` drops the line (e.g. JSON control noise).
    pub fn adapt(&mut self, line: &str) -> Option<LineEvent> {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return None;
        }
        if self.json_mode.is_none() {
            self.json_mode = Some(line.starts_with('{') && looks_like_opencode_json(line));
        }
        if self.json_mode == Some(true) {
            adapt_opencode_json(line)
        } else {
            Some(LineEvent {
                kind: agentero_core::features::tasks::event_type::STDOUT,
                text: Some(line.to_string()),
                payload: None,
            })
        }
    }
}

/// Cheap pre-check before the full JSON parse: a JSON object with a `type`.
fn looks_like_opencode_json(line: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(line)
        .map(|value| value.get("type").is_some())
        .unwrap_or(false)
}

/// Map one OpenCode headless JSON line to an event.
fn adapt_opencode_json(line: &str) -> Option<LineEvent> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let kind = value.get("type")?.as_str()?;
    match kind {
        "text" => {
            let text = value
                .pointer("/part/text")
                .and_then(serde_json::Value::as_str)?
                .to_string();
            Some(LineEvent {
                kind: agentero_core::features::tasks::event_type::STDOUT,
                text: Some(text),
                payload: None,
            })
        }
        "step_start" => Some(LineEvent {
            kind: agentero_core::features::tasks::event_type::LOG,
            text: Some("step start".to_string()),
            payload: None,
        }),
        "step_finish" => {
            let part = value.get("part").cloned().unwrap_or_default();
            let reason = part.get("reason").and_then(serde_json::Value::as_str);
            Some(LineEvent {
                kind: agentero_core::features::tasks::event_type::LOG,
                text: Some(format!(
                    "step finish{}",
                    reason.map(|r| format!(": {r}")).unwrap_or_default()
                )),
                payload: Some(serde_json::json!({
                    "cost": part.get("cost").cloned().unwrap_or_default(),
                    "tokens": part.get("tokens").cloned().unwrap_or_default(),
                })),
            })
        }
        _ => Some(LineEvent {
            kind: agentero_core::features::tasks::event_type::LOG,
            text: Some(format!("agent: {kind}")),
            payload: None,
        }),
    }
}

/// A live experiment process.
pub struct SpawnedRun {
    pub child: tokio::process::Child,
    /// Process-group leader id (the child's pid).
    pub pid: u32,
}

/// Spawn the experiment process in `cwd` with the launch spec's env layered
/// over the daemon's environment (agents need PATH, HOME and model keys).
///
/// Unix children start as their own process group so cancellation can signal
/// the whole tree, matching the desktop's remote-agent semantics.
pub fn spawn(cwd: &Path, launch: &LaunchSpec) -> Result<SpawnedRun, AppError> {
    use tokio::process::Command;
    if launch.program.trim().is_empty() {
        return Err(AppError::message("launch program is empty"));
    }
    let mut command = Command::new(&launch.program);
    command
        .args(&launch.args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in &launch.env {
        if !key.is_empty() {
            command.env(key, value);
        }
    }
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let child = command
        .spawn()
        .map_err(|e| AppError::message(format!("spawn {}: {e}", launch.program)))?;
    let pid = child.id().ok_or_else(|| {
        // Reaped between spawn and id(); treat as an immediate failure.
        AppError::message("experiment process exited before spawn returned")
    })?;
    Ok(SpawnedRun { child, pid })
}

/// Signal the whole process group. Best-effort: the reader task still owns
/// the child and reaps it; failure here only means the signal did not
/// deliver (already-dead groups are common during cancellation races).
#[cfg(unix)]
pub fn terminate_group(pid: u32) {
    let pgid = pid as i32;
    // TERM first, then KILL: agents flush state on TERM.
    unsafe {
        libc::kill(-pgid, libc::SIGTERM);
    }
}

#[cfg(not(unix))]
pub fn terminate_group(_pid: u32) {}

/// Hard-stop the process group after a TERM grace period.
#[cfg(unix)]
pub fn kill_group(pid: u32) {
    let pgid = pid as i32;
    unsafe {
        libc::kill(-pgid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
pub fn kill_group(_pid: u32) {}

#[cfg(test)]
mod tests {
    use super::*;

    const STDOUT: &str = agentero_core::features::tasks::event_type::STDOUT;
    const LOG: &str = agentero_core::features::tasks::event_type::LOG;

    #[test]
    fn raw_lines_pass_through_and_blank_lines_drop() {
        let mut adapter = LineAdapter::new();
        assert_eq!(
            adapter.adapt("epoch 1 loss 0.5\n").unwrap().text.unwrap(),
            "epoch 1 loss 0.5"
        );
        assert!(adapter.adapt("\n").is_none());
        assert!(adapter.adapt("").is_none());
    }

    #[test]
    fn opencode_json_stream_is_detected_and_mapped() {
        let mut adapter = LineAdapter::new();
        // Real captured shapes from `opencode run --format json`.
        let start = r#"{"type":"step_start","timestamp":1796270076064,"sessionID":"ses_1","part":{"id":"prt_1","type":"step-start"}}"#;
        let text = r#"{"type":"text","timestamp":1796270076388,"sessionID":"ses_1","part":{"id":"prt_2","type":"text","text":"PROBE_OK","time":{"start":1,"end":2}}}"#;
        let finish = r#"{"type":"step_finish","timestamp":1796270076390,"sessionID":"ses_1","part":{"id":"prt_3","type":"step-finish","reason":"stop","cost":0,"tokens":{"input":13843,"output":6}}}"#;

        let adapted = adapter.adapt(start).unwrap();
        assert_eq!(adapted.kind, LOG);
        let adapted = adapter.adapt(text).unwrap();
        assert_eq!(adapted.kind, STDOUT);
        assert_eq!(adapted.text.unwrap(), "PROBE_OK");
        let adapted = adapter.adapt(finish).unwrap();
        assert_eq!(adapted.kind, LOG);
        assert_eq!(adapted.text.unwrap(), "step finish: stop");
        assert_eq!(adapted.payload.unwrap()["tokens"]["input"], 13843);

        // Once detected, plain-looking JSON without a known shape still maps
        // instead of leaking raw JSON to the board.
        let unknown = r#"{"type":"tool","part":{"tool":"bash"}}"#;
        assert_eq!(adapter.adapt(unknown).unwrap().text.unwrap(), "agent: tool");
    }

    #[test]
    fn json_object_without_type_falls_back_to_raw() {
        let mut adapter = LineAdapter::new();
        let adapted = adapter.adapt(r#"{"plain":"object"}"#).unwrap();
        assert_eq!(adapted.kind, STDOUT);
        assert!(adapter
            .adapt("later raw line")
            .unwrap()
            .text
            .unwrap()
            .starts_with("later"));
    }

    #[tokio::test]
    async fn spawn_runs_the_program_in_cwd_and_streams_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let launch = LaunchSpec {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "pwd > out.txt".to_string()],
            env: Default::default(),
        };
        let mut run = spawn(dir.path(), &launch).unwrap();
        let status = run.child.wait().await.unwrap();
        assert!(status.success());
        let out = std::fs::read_to_string(dir.path().join("out.txt")).unwrap();
        // `pwd` resolves symlinks (`/var` → `/private/var` on macOS).
        let canonical = dir
            .path()
            .canonicalize()
            .unwrap_or_else(|_| dir.path().to_path_buf());
        assert!(out.starts_with(canonical.as_os_str().to_string_lossy().as_ref()));
    }

    #[test]
    fn spawn_rejects_empty_program() {
        assert!(spawn(Path::new("/tmp"), &LaunchSpec::default()).is_err());
    }
}
