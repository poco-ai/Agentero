//! `agentero-cli --acp-wrap -- …`: the process-tree guard the desktop uses for
//! local ACP launches on Windows.
//!
//! The wrapper's whole point is that an agent started through a launcher (an npm
//! `.cmd` shim, or the `cmd` cwd wrapper) cannot outlive the connection, so the
//! Windows cases here run a real `cmd → powershell` tree and assert the
//! grandchild dies with the wrapper — with the process killed, and with its
//! stdin closed (the "desktop went away" case).

#[cfg(windows)]
use std::path::Path;
#[cfg(windows)]
use std::process::Child;
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::time::{Duration, Instant};
#[cfg(windows)]
use tempfile::tempdir;

fn wrapper() -> Command {
    Command::new(env!("CARGO_BIN_EXE_agentero-cli"))
}

#[test]
fn forwards_the_wrapped_program_and_its_exit_code() {
    let mut child = wrapper()
        .arg("--acp-wrap")
        .arg("--")
        .arg(if cfg!(windows) { "cmd" } else { "sh" })
        .args(if cfg!(windows) {
            ["/C", "echo wrapped-ok"]
        } else {
            ["-c", "echo wrapped-ok"]
        })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("wrapper starts");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wrapper exits");
    assert!(output.status.success(), "status {:?}", output.status);
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("wrapped-ok"),
        "stdout {:?}",
        String::from_utf8_lossy(&output.stdout)
    );
}

#[test]
fn answers_the_capability_probe() {
    // The desktop probes this before wrapping a launch, so a sidecar that
    // predates the wrapper degrades to an unguarded launch instead of breaking.
    let output = wrapper()
        .args(["--acp-wrap", "--probe"])
        .stdin(Stdio::null())
        .output()
        .expect("probe exits");
    assert!(output.status.success(), "status {:?}", output.status);
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "acp-wrap 1");
}

#[test]
fn rejects_a_missing_separator() {
    let output = wrapper()
        .arg("--acp-wrap")
        .arg("codebuddy")
        .stdin(Stdio::null())
        .output()
        .expect("wrapper exits");
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("expected --"));
}

#[test]
fn leaves_unrelated_commands_alone() {
    // Without the flag the CLI behaves like the normal CLI (usage error here).
    let output = wrapper()
        .arg("definitely-not-a-command")
        .stdin(Stdio::null())
        .output()
        .expect("cli exits");
    assert!(!String::from_utf8_lossy(&output.stderr).contains("acp-wrap"));
}

#[cfg(windows)]
mod windows {
    use super::*;

    /// A launcher (`cmd`) whose child (`powershell`) records its own PID and
    /// then sleeps. Killing the launcher alone leaves `powershell` behind — the
    /// orphan shape this wrapper exists to prevent.
    fn spawn_launched_agent(dir: &Path) -> (Child, u32) {
        let pid_file = dir.join("agent.pid");
        let script = dir.join("agent.cmd");
        std::fs::write(
            &script,
            format!(
                "@echo off\r\npowershell -NoProfile -Command \"$PID | Set-Content -Encoding ascii '{0}'; Start-Sleep -Seconds 120\"\r\n",
                pid_file.display()
            ),
        )
        .expect("write launcher script");
        let child = wrapper()
            .arg("--acp-wrap")
            .arg("--")
            .arg(&script)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("wrapper starts");
        (child, wait_for_pid(&pid_file))
    }

    fn wait_for_pid(pid_file: &Path) -> u32 {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if let Ok(text) = std::fs::read_to_string(pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    return pid;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the wrapped agent never wrote {}", pid_file.display());
    }

    fn alive(pid: u32) -> bool {
        let output = Command::new("tasklist")
            .args(["/NH", "/FI", &format!("PID eq {pid}")])
            .output()
            .expect("tasklist runs");
        String::from_utf8_lossy(&output.stdout).contains(&pid.to_string())
    }

    fn wait_until_gone(pid: u32) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if !alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("descendant {pid} survived the wrapper");
    }

    #[test]
    fn killing_the_wrapper_kills_the_launcher_and_its_child() {
        let dir = tempdir().expect("temp dir");
        let (mut wrapper, descendant) = spawn_launched_agent(dir.path());
        assert!(alive(descendant), "test setup: agent should be running");

        // What the ACP SDK does on teardown: terminate the direct child.
        wrapper.kill().expect("kill the wrapper");
        // Drain the child so the handle is released.
        let _ = wrapper.wait();

        wait_until_gone(descendant);
    }

    #[test]
    fn closing_the_wrapper_stdin_kills_the_launcher_and_its_child() {
        let dir = tempdir().expect("temp dir");
        let (mut wrapper, descendant) = spawn_launched_agent(dir.path());
        assert!(alive(descendant), "test setup: agent should be running");

        // What a disappearing desktop looks like: the pipe closes.
        drop(wrapper.stdin.take());

        wait_until_gone(descendant);
        let status = wrapper.wait().expect("wrapper exits");
        assert!(status.success() || status.code().is_some());
    }
}
