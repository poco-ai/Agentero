//! Cohesive process-execution specification and bounded output runners.
//!
//! Centralizes the defaults every subprocess call in Agentero should inherit:
//! closed stdin (`Stdio::null()`), hidden Windows console window, stripped
//! AppImage loader overrides, full process-tree isolation (`ProcessTree` /
//! `BlockingProcessTree`), and bounded timeouts with full tree termination.

use super::{
    hide_console_window, hide_console_window_tokio, read_pipe, BlockingProcessTree, ProcessTree,
    SanitizeAppImageEnv, SpawnInAgentScratchDir,
};
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// Default graceful-termination window before escalating to `SIGKILL` on Unix.
pub const DEFAULT_TERMINATE_GRACE: Duration = Duration::from_millis(200);

/// Failure returned by bounded process runners.
#[derive(Debug)]
pub enum ProcessError {
    Spawn { program: String, source: io::Error },
    Io { program: String, source: io::Error },
    TimedOut { program: String, timeout: Duration },
}

impl fmt::Display for ProcessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn { program, source } => write!(f, "failed to spawn `{program}`: {source}"),
            Self::Io { program, source } => write!(f, "process `{program}` I/O failed: {source}"),
            Self::TimedOut { program, timeout } => write!(
                f,
                "process `{program}` timed out after {:.1}s",
                timeout.as_secs_f64()
            ),
        }
    }
}

impl std::error::Error for ProcessError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Spawn { source, .. } | Self::Io { source, .. } => Some(source),
            Self::TimedOut { .. } => None,
        }
    }
}

impl From<ProcessError> for io::Error {
    fn from(err: ProcessError) -> Self {
        match err {
            ProcessError::Spawn { source, .. } | ProcessError::Io { source, .. } => source,
            ProcessError::TimedOut { .. } => io::Error::new(io::ErrorKind::TimedOut, err),
        }
    }
}

/// Declarative subprocess builder with Agentero's safe-by-default policies.
///
/// Defaults:
/// - `stdin(Stdio::null())`
/// - `hide_console_window` enabled on Windows
/// - `sanitize_appimage_env` enabled
/// - `grace` set to [`DEFAULT_TERMINATE_GRACE`]
#[derive(Clone, Debug)]
pub struct ProcessSpec {
    program: OsString,
    args: Vec<OsString>,
    cwd: Option<PathBuf>,
    use_agent_scratch_dir: bool,
    env_clear: bool,
    env_set: Vec<(OsString, OsString)>,
    env_remove: Vec<OsString>,
    sanitize_appimage: bool,
    hide_console: bool,
    timeout: Option<Duration>,
    grace: Duration,
}

impl ProcessSpec {
    pub fn new(program: impl AsRef<OsStr>) -> Self {
        Self {
            program: program.as_ref().to_os_string(),
            args: Vec::new(),
            cwd: None,
            use_agent_scratch_dir: false,
            env_clear: false,
            env_set: Vec::new(),
            env_remove: Vec::new(),
            sanitize_appimage: true,
            hide_console: true,
            timeout: None,
            grace: DEFAULT_TERMINATE_GRACE,
        }
    }

    pub fn arg(mut self, arg: impl AsRef<OsStr>) -> Self {
        self.args.push(arg.as_ref().to_os_string());
        self
    }

    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.args
            .extend(args.into_iter().map(|a| a.as_ref().to_os_string()));
        self
    }

    pub fn current_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.cwd = Some(dir.as_ref().to_path_buf());
        self.use_agent_scratch_dir = false;
        self
    }

    /// Run inside Agentero's private agent scratch directory instead of
    /// inheriting LaunchServices' `/`.
    pub fn in_agent_scratch_dir(mut self) -> Self {
        self.use_agent_scratch_dir = true;
        self.cwd = None;
        self
    }

    pub fn env_clear(mut self) -> Self {
        self.env_clear = true;
        self
    }

    pub fn env(mut self, key: impl AsRef<OsStr>, val: impl AsRef<OsStr>) -> Self {
        self.env_set
            .push((key.as_ref().to_os_string(), val.as_ref().to_os_string()));
        self
    }

    pub fn envs<I, K, V>(mut self, vars: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        self.env_set.extend(
            vars.into_iter()
                .map(|(k, v)| (k.as_ref().to_os_string(), v.as_ref().to_os_string())),
        );
        self
    }

    pub fn env_remove(mut self, key: impl AsRef<OsStr>) -> Self {
        self.env_remove.push(key.as_ref().to_os_string());
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    pub fn grace(mut self, grace: Duration) -> Self {
        self.grace = grace;
        self
    }

    pub fn program_display(&self) -> String {
        self.program.to_string_lossy().into_owned()
    }

    /// Build a configured `std::process::Command` with `stdin(Stdio::null())`,
    /// hidden console window, and sanitized AppImage env.
    pub fn build_std(&self) -> std::process::Command {
        let mut cmd = std::process::Command::new(&self.program);
        cmd.args(&self.args).stdin(Stdio::null());
        if let Some(cwd) = &self.cwd {
            cmd.current_dir(cwd);
        } else if self.use_agent_scratch_dir {
            cmd.spawn_in_agent_scratch_dir();
        }
        if self.env_clear {
            cmd.env_clear();
        }
        for key in &self.env_remove {
            cmd.env_remove(key);
        }
        for (key, val) in &self.env_set {
            cmd.env(key, val);
        }
        if self.sanitize_appimage {
            cmd.sanitize_appimage_env();
        }
        if self.hide_console {
            hide_console_window(&mut cmd);
        }
        cmd
    }

    /// Build a configured `tokio::process::Command` with `stdin(Stdio::null())`,
    /// hidden console window, and sanitized AppImage env.
    pub fn build_tokio(&self) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.program);
        cmd.args(&self.args).stdin(Stdio::null());
        if let Some(cwd) = &self.cwd {
            cmd.current_dir(cwd);
        } else if self.use_agent_scratch_dir {
            cmd.spawn_in_agent_scratch_dir();
        }
        if self.env_clear {
            cmd.env_clear();
        }
        for key in &self.env_remove {
            cmd.env_remove(key);
        }
        for (key, val) in &self.env_set {
            cmd.env(key, val);
        }
        if self.sanitize_appimage {
            cmd.sanitize_appimage_env();
        }
        if self.hide_console {
            hide_console_window_tokio(&mut cmd);
        }
        cmd
    }

    /// Spawn a supervised synchronous process tree with piped stdout/stderr.
    pub fn spawn_blocking_piped(&self) -> Result<BlockingProcessTree, ProcessError> {
        let mut cmd = self.build_std();
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        BlockingProcessTree::spawn(&mut cmd).map_err(|source| ProcessError::Spawn {
            program: self.program_display(),
            source,
        })
    }

    /// Spawn a supervised async process tree with piped stdout/stderr.
    pub fn spawn_async_piped(&self) -> Result<ProcessTree, ProcessError> {
        let mut cmd = self.build_tokio();
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        ProcessTree::spawn(&mut cmd).map_err(|source| ProcessError::Spawn {
            program: self.program_display(),
            source,
        })
    }

    /// Run synchronously, capturing stdout/stderr, enforcing `self.timeout`
    /// (if set) with full process-tree termination on timeout.
    pub fn run_output(&self) -> Result<Output, ProcessError> {
        match self.timeout {
            Some(timeout) => run_output_bounded(self, timeout),
            None => run_output_blocking_inner(self, None),
        }
    }

    /// Run asynchronously, capturing stdout/stderr, enforcing `self.timeout`
    /// (if set) with full process-tree termination on timeout or drop.
    pub async fn run_output_async(&self) -> Result<Output, ProcessError> {
        match self.timeout {
            Some(timeout) => run_output_bounded_async(self, timeout).await,
            None => {
                let tree = self.spawn_async_piped()?;
                tree.wait_with_output()
                    .await
                    .map_err(|source| ProcessError::Io {
                        program: self.program_display(),
                        source,
                    })
            }
        }
    }
}

/// Run `spec` synchronously and capture stdout/stderr within `timeout`.
///
/// If `timeout` expires, the entire process tree is terminated (`SIGTERM` with
/// `spec.grace` then `SIGKILL` on Unix; Job Object close on Windows), reaped,
/// and `Err(ProcessError::TimedOut)` is returned.
pub fn run_output_bounded(spec: &ProcessSpec, timeout: Duration) -> Result<Output, ProcessError> {
    run_output_blocking_inner(spec, Some(timeout))
}

fn run_output_blocking_inner(
    spec: &ProcessSpec,
    timeout: Option<Duration>,
) -> Result<Output, ProcessError> {
    let mut tree = spec.spawn_blocking_piped()?;
    let stdout_handle = tree
        .take_stdout()
        .map(|mut pipe| thread::spawn(move || read_all(&mut pipe)));
    let stderr_handle = tree
        .take_stderr()
        .map(|mut pipe| thread::spawn(move || read_all(&mut pipe)));

    let status = match timeout {
        None => tree.wait().map_err(|source| ProcessError::Io {
            program: spec.program_display(),
            source,
        })?,
        Some(limit) => {
            let started = Instant::now();
            let mut poll = Duration::from_millis(5);
            loop {
                match tree.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) => {}
                    Err(source) => {
                        let _ = tree.kill();
                        let _ = tree.wait();
                        let _ = join_reader(stdout_handle);
                        let _ = join_reader(stderr_handle);
                        return Err(ProcessError::Io {
                            program: spec.program_display(),
                            source,
                        });
                    }
                }
                if started.elapsed() >= limit {
                    let _ = tree.terminate(spec.grace);
                    let _ = join_reader(stdout_handle);
                    let _ = join_reader(stderr_handle);
                    return Err(ProcessError::TimedOut {
                        program: spec.program_display(),
                        timeout: limit,
                    });
                }
                let remaining = limit.saturating_sub(started.elapsed());
                thread::sleep(poll.min(remaining));
                poll = (poll * 2).min(Duration::from_millis(25));
            }
        }
    };

    let stdout = join_reader(stdout_handle).map_err(|source| ProcessError::Io {
        program: spec.program_display(),
        source,
    })?;
    let stderr = join_reader(stderr_handle).map_err(|source| ProcessError::Io {
        program: spec.program_display(),
        source,
    })?;

    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

/// Run `spec` asynchronously and capture stdout/stderr within `timeout`.
///
/// On timeout, the entire process tree is terminated (`SIGTERM` with
/// `spec.grace` then `SIGKILL` on Unix; Job Object close on Windows) and
/// reaped. On future drop/cancellation, [`ProcessTree`]'s `Drop` immediately
/// kills the entire process tree.
pub async fn run_output_bounded_async(
    spec: &ProcessSpec,
    timeout: Duration,
) -> Result<Output, ProcessError> {
    let mut tree = spec.spawn_async_piped()?;
    let stdout = tree.stdout().take();
    let stderr = tree.stderr().take();

    let result = tokio::time::timeout(timeout, async {
        tokio::try_join!(tree.wait(), read_pipe(stdout), read_pipe(stderr))
    })
    .await;

    match result {
        Ok(Ok((status, stdout, stderr))) => Ok(Output {
            status,
            stdout,
            stderr,
        }),
        Ok(Err(source)) => Err(ProcessError::Io {
            program: spec.program_display(),
            source,
        }),
        Err(_) => {
            let _ = tree.terminate(spec.grace).await;
            Err(ProcessError::TimedOut {
                program: spec.program_display(),
                timeout,
            })
        }
    }
}

fn read_all<R: Read>(pipe: &mut R) -> io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    pipe.read_to_end(&mut buf)?;
    Ok(buf)
}

fn join_reader(handle: Option<thread::JoinHandle<io::Result<Vec<u8>>>>) -> io::Result<Vec<u8>> {
    match handle {
        Some(handle) => handle
            .join()
            .map_err(|_| io::Error::other("process output reader thread panicked"))?,
        None => Ok(Vec::new()),
    }
}
