//! Transparent process-tree guard for ACP agents.
//!
//! The ACP SDK spawns one process and, on Windows, terminates only that direct
//! child. Agents are commonly started through a launcher (an npm `.cmd` shim, or
//! the `cmd` cwd wrapper the Windows launch policy adds for some templates), so
//! the real agent is a grandchild that survives the connection. The desktop
//! therefore runs Windows agents as
//!
//! ```text
//! agentero-cli --acp-wrap -- <agent command> <args…>
//! ```
//!
//! and this wrapper places the agent in a kill-on-close Job Object. Three ways
//! the tree ends:
//!
//! * the SDK kills this process (session teardown, cancel, pool shutdown) —
//!   closing the last job handle kills every member;
//! * the desktop closes our stdin (graceful shutdown, or the app died) — we
//!   close the agent's stdin, then kill the tree if it has not exited;
//! * the agent exits by itself — we exit with its status and the job closes.
//!
//! On non-Windows hosts this is a plain stdio proxy: nothing needs the job
//! there, and the wrapper is only installed on Windows.

use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::process::{ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// Hidden flag, intercepted before argument parsing so it never shows up in
/// help and cannot collide with a user command.
pub const FLAG: &str = agentero_core::process::ACP_WRAP_FLAG;

/// Answer the desktop's capability probe with this line and exit 0. The host
/// runs `agentero --acp-wrap --probe` before wrapping a launch: a sidecar that
/// predates this wrapper answers with a clap error instead, and the host keeps
/// launching agents directly rather than breaking them.
pub const PROBE_FLAG: &str = agentero_core::process::ACP_WRAP_PROBE_FLAG;
pub const PROBE_LINE: &str = agentero_core::process::ACP_WRAP_PROBE_LINE;

/// How long the agent gets to exit after its stdin closes before we kill it.
const STDIN_CLOSE_GRACE: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(40);

/// Run the wrapper when `argv` starts with [`FLAG`]; `None` means "not ours".
pub fn try_run(argv: &[OsString]) -> Option<i32> {
    if argv.first().and_then(|arg| arg.to_str()) != Some(FLAG) {
        return None;
    }
    let rest = &argv[1..];
    if rest.first().and_then(|arg| arg.to_str()) == Some(PROBE_FLAG) {
        println!("{PROBE_LINE}");
        return Some(0);
    }
    Some(run(rest))
}

fn run(args: &[OsString]) -> i32 {
    // `--` keeps a following `-h`/`--flag` from being read as our own option.
    if args.first().and_then(|arg| arg.to_str()) != Some("--") || args.len() < 2 {
        eprintln!("acp-wrap: expected -- <program> [args...]");
        return 2;
    }
    let program = &args[1];
    let agent_args = &args[2..];

    let mut command = std::process::Command::new(program);
    command
        .args(agent_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    // Windows: the child is created suspended, assigned to a fresh
    // kill-on-close job, then resumed, so nothing it spawns can escape the job.
    let mut tree = match agentero_core::process::BlockingProcessTree::spawn(&mut command) {
        Ok(tree) => tree,
        Err(error) => {
            // Never break a launch over the guard: the agent still works, it
            // just keeps the platform's weaker cleanup.
            eprintln!("acp-wrap: falling back to an unguarded launch: {error}");
            match std::process::Command::new(program)
                .args(agent_args)
                .stdin(Stdio::piped())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .spawn()
            {
                Ok(mut child) => {
                    let stdin = child.stdin.take();
                    let closed = forward_stdin(stdin);
                    return finish_unguarded(&mut child, closed);
                }
                Err(error) => {
                    eprintln!(
                        "acp-wrap: cannot start {}: {error}",
                        program.to_string_lossy()
                    );
                    return 127;
                }
            }
        }
    };

    let stdin = tree.take_stdin();
    let closed = forward_stdin(stdin);

    let mut closed_at: Option<Instant> = None;
    loop {
        match tree.try_wait() {
            Ok(Some(status)) => return exit_code(status),
            Ok(None) => {}
            Err(error) => {
                eprintln!("acp-wrap: cannot poll the agent: {error}");
                let _ = tree.kill();
                return 1;
            }
        }
        if closed_at.is_none() && closed.try_recv().is_ok() {
            closed_at = Some(Instant::now());
        }
        if closed_at.is_some_and(|at| at.elapsed() >= STDIN_CLOSE_GRACE) {
            // Closing the handle kills the direct child and every descendant.
            let _ = tree.kill();
            return tree.wait().map(exit_code).unwrap_or(1);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// Forward this process's stdin to the agent. Returns a receiver that fires
/// once our input reached EOF, which means the desktop closed the pipe.
fn forward_stdin(mut sink: Option<std::process::ChildStdin>) -> mpsc::Receiver<()> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut source = io::stdin().lock();
        let mut buffer = [0_u8; 8192];
        loop {
            match source.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    let Some(writer) = sink.as_mut() else {
                        break;
                    };
                    if writer.write_all(&buffer[..read]).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
            }
        }
        // EOF for the agent: a well-behaved ACP agent exits on its own.
        drop(sink);
        let _ = tx.send(());
    });
    rx
}

fn finish_unguarded(child: &mut std::process::Child, closed: mpsc::Receiver<()>) -> i32 {
    let mut closed_at: Option<Instant> = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return exit_code(status),
            Ok(None) => {}
            Err(_) => return 1,
        }
        if closed_at.is_none() && closed.try_recv().is_ok() {
            closed_at = Some(Instant::now());
        }
        if closed_at.is_some_and(|at| at.elapsed() >= STDIN_CLOSE_GRACE) {
            let _ = child.kill();
            return child.wait().map(exit_code).unwrap_or(1);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

fn exit_code(status: ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}
