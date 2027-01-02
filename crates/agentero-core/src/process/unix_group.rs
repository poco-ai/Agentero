//! Unix process-group isolation and reaping.
//!
//! Every child spawned via [`super::ProcessTree`] or
//! [`super::BlockingProcessTree`] is placed into its own process group
//! (`pgid == child_pid`) via `Command::process_group(0)`. Dropping or killing
//! the guard signals `-pgid` directly via `libc::kill`, terminating the child
//! and every descendant in its group without spawning `/bin/kill`.

use std::io;
use std::os::unix::process::CommandExt as _;

/// Put `command` into its own process group (`pgid = child_pid`) and enable
/// Tokio's `kill_on_drop` so the direct child is also reaped if dropped early.
pub(super) fn prepare_tokio(command: &mut tokio::process::Command) {
    command.process_group(0);
    command.kill_on_drop(true);
}

/// Put `command` into its own process group (`pgid = child_pid`).
pub(super) fn prepare_std(command: &mut std::process::Command) {
    command.process_group(0);
}

/// RAII guard for a Unix process group (`pgid == child_pid`).
///
/// Declared before the `Child` field in both [`super::ProcessTree`] and
/// [`super::BlockingProcessTree`] so dropping the tree kills the entire group
/// before the direct child handle drops.
pub(super) struct ProcessGroup {
    pgid: Option<u32>,
}

impl ProcessGroup {
    pub(super) fn new(pgid: u32) -> Self {
        Self {
            pgid: (pgid > 0).then_some(pgid),
        }
    }

    pub(super) fn signal(&self, signal: libc::c_int) -> io::Result<()> {
        let Some(pgid) = self.pgid else {
            return Ok(());
        };
        signal_group(pgid, signal)
    }

    /// Immediately send `SIGKILL` to the entire process group and disarm Drop.
    pub(super) fn kill_now(&mut self) -> io::Result<()> {
        let Some(pgid) = self.pgid.take() else {
            return Ok(());
        };
        signal_group(pgid, libc::SIGKILL)
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        let _ = self.kill_now();
    }
}

/// Send `signal` to Unix process group `-pgid`.
///
/// Treating `ESRCH` as `Ok(())` keeps termination idempotent when the group
/// has already exited. Rejects `pgid == 0` or values that cannot fit in
/// `pid_t` so we can never accidentally signal our own group (`0`) or all
/// processes (`-1`).
pub(super) fn signal_group(pgid: u32, signal: libc::c_int) -> io::Result<()> {
    let Ok(pgid_i32) = libc::pid_t::try_from(pgid) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid process group id: {pgid}"),
        ));
    };
    if pgid_i32 <= 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid process group id: {pgid}"),
        ));
    }
    // SAFETY: `pgid_i32 > 0`, so `-pgid_i32` is strictly negative (and never -1
    // because pgid_i32 >= 1 and a child pid is never 1/init). `libc::kill` with
    // a negative pid signals only that process group.
    let rc = unsafe { libc::kill(-pgid_i32, signal) };
    if rc == 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        return Ok(());
    }
    Err(err)
}

/// Best-effort immediate kill of a process (and its process group if it is a
/// group leader, as with [`super::ProcessTree`] children).
pub(super) fn kill_pid_or_group_now(pid: u32) {
    let Ok(pid_i32) = libc::pid_t::try_from(pid) else {
        return;
    };
    if pid_i32 <= 1 {
        return;
    }
    let _ = signal_group(pid, libc::SIGKILL);
    // SAFETY: `pid_i32 > 1` targets only that single process as fallback if it
    // was not a process-group leader.
    unsafe {
        libc::kill(pid_i32, libc::SIGKILL);
    }
}
