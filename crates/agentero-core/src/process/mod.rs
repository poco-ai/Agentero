#[cfg(any(target_os = "macos", target_os = "linux", test))]
mod desktop_cli;
pub mod discover;
mod lines;
#[cfg(windows)]
mod windows_job;

pub use discover::{
    command_candidates_in_paths, path_entries, probe_command, resolve_command,
    resolve_command_in_paths,
};
pub use lines::{ByteLineDecoder, LossyLines};

/// Hidden CLI mode that runs a local ACP agent inside a kill-on-close job, so a
/// launcher's descendants cannot outlive the desktop connection.
pub const ACP_WRAP_FLAG: &str = "--acp-wrap";
/// Capability probe for [`ACP_WRAP_FLAG`]: the CLI answers with
/// [`ACP_WRAP_PROBE_LINE`] and exits 0, so the host can tell a sidecar that
/// implements the wrapper from one that would merely reject the flag.
pub const ACP_WRAP_PROBE_FLAG: &str = "--probe";
pub const ACP_WRAP_PROBE_LINE: &str = "acp-wrap 1";

/// Library-loader variables an AppImage runtime injects so its bundled libraries
/// shadow the host's. Forwarding them to external tools makes a distro `node`
/// load the AppImage's older libffi/libbrotli and abort at startup (#1002).
pub const APPIMAGE_LIBRARY_ENV: [&str; 2] = ["LD_LIBRARY_PATH", "LD_PRELOAD"];

fn appimage_marker_present(mut has: impl FnMut(&str) -> bool) -> bool {
    // The AppImage runtime sets both for the mounted application. Native
    // packages leave them unset, so a user's own loader overrides stay intact.
    has("APPIMAGE") || has("APPDIR")
}

pub fn running_in_appimage() -> bool {
    appimage_marker_present(|key| std::env::var_os(key).is_some())
}

/// How a child env map must neutralize the AppImage runtime's loader
/// overrides, depending on what the receiving spawner does with the map.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppImageEnvMode {
    /// Remove the keys. Correct only for spawners that rebuild the child
    /// environment (`env_clear` + `envs`); an add-on-top spawner would still
    /// inherit the parent's values. Used by doctor diagnostics (#1002).
    Remove,
    /// Blank the values. For spawners that only add variables on top of the
    /// inherited environment (`Command::envs`, and
    /// `agent-client-protocol`'s `spawn_process`, which never calls
    /// `env_clear`): an empty value overrides the inherited one for both
    /// `execve` and the dynamic loader (#1115).
    Blank,
}

/// Neutralize loader overrides leaked by the AppImage runtime from a child
/// env map, the way `mode` says the receiving spawner needs.
///
/// A map without AppImage markers is left untouched: outside an AppImage the
/// same variables are the user's own loader overrides.
pub fn appimage_library_env(
    env: &mut std::collections::HashMap<String, String>,
    mode: AppImageEnvMode,
) {
    if !appimage_marker_present(|key| env.contains_key(key)) {
        return;
    }
    for key in APPIMAGE_LIBRARY_ENV {
        match mode {
            AppImageEnvMode::Remove => {
                env.remove(key);
            }
            AppImageEnvMode::Blank => {
                env.insert(key.to_string(), String::new());
            }
        }
    }
}

/// Drop loader overrides before a command inherits the Host environment.
///
/// Implemented for both `std` and `tokio` commands because agents, installers
/// and terminals spawn through both.
pub trait SanitizeAppImageEnv {
    fn sanitize_appimage_env(&mut self) -> &mut Self;
}

impl SanitizeAppImageEnv for std::process::Command {
    fn sanitize_appimage_env(&mut self) -> &mut Self {
        if running_in_appimage() {
            for key in APPIMAGE_LIBRARY_ENV {
                self.env_remove(key);
            }
        }
        self
    }
}

impl SanitizeAppImageEnv for tokio::process::Command {
    fn sanitize_appimage_env(&mut self) -> &mut Self {
        if running_in_appimage() {
            for key in APPIMAGE_LIBRARY_ENV {
                self.env_remove(key);
            }
        }
        self
    }
}

/// Start a child that is not tied to a Vault in Agentero's private scratch
/// directory instead of inheriting the Host's process cwd.
///
/// macOS attributes privacy (TCC) prompts to the *responsible* process, and a
/// GUI app started by LaunchServices has `/` as its cwd. Third-party CLIs and
/// the user's login shell scan their startup directory — from `/` that walks
/// `$HOME` and trips Music / Desktop / Downloads / other-app-data prompts,
/// which the user sees as Agentero asking for unrelated permissions (#570).
///
/// ACP sessions already change into the Vault before exec; this trait covers
/// the spawns with no Vault context: availability/version probes, diagnostics,
/// the login-shell environment snapshot and installers. Keeps the same
/// [`crate::paths::agent_scratch_dir`] contract (data dir, then an
/// Agentero-only temp subdirectory) and degrades to the inherited cwd only
/// when neither location can be created.
pub trait SpawnInAgentScratchDir {
    /// Point the child at the private scratch directory when it is available.
    fn spawn_in_agent_scratch_dir(&mut self) -> &mut Self;
}

impl SpawnInAgentScratchDir for std::process::Command {
    fn spawn_in_agent_scratch_dir(&mut self) -> &mut Self {
        if let Some(dir) = agent_scratch_cwd() {
            self.current_dir(dir);
        }
        self
    }
}

impl SpawnInAgentScratchDir for tokio::process::Command {
    fn spawn_in_agent_scratch_dir(&mut self) -> &mut Self {
        if let Some(dir) = agent_scratch_cwd() {
            self.current_dir(dir);
        }
        self
    }
}

fn agent_scratch_cwd() -> Option<std::path::PathBuf> {
    match crate::paths::agent_scratch_dir() {
        Ok(dir) => Some(dir),
        Err(error) => {
            log::debug!("agent scratch cwd unavailable, inheriting process cwd: {error}");
            None
        }
    }
}

/// Capture a prepared command's output and own its process tree until the
/// future completes. Dropping it (timeout or cancellation) kills Windows
/// descendants too; `kill_on_drop` alone only kills the directly spawned process.
///
/// Stdio matches `Command::output`: stdin is closed, both output pipes are captured.
pub async fn command_output(
    command: &mut tokio::process::Command,
) -> std::io::Result<std::process::Output> {
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    ProcessTree::spawn(command)?.wait_with_output().await
}

/// A spawned process whose Windows descendants die with this guard.
///
/// Unix keeps `kill_on_drop` on the direct child. Callers that already put the
/// child in its own process group still have to signal that group themselves.
pub struct ProcessTree {
    /// Dropped before `child` so a launcher's descendants cannot outlive the guard.
    #[cfg(windows)]
    job: Option<windows_job::Job>,
    child: tokio::process::Child,
}

impl ProcessTree {
    pub fn spawn(command: &mut tokio::process::Command) -> std::io::Result<Self> {
        #[cfg(windows)]
        {
            let (child, job) = windows_job::spawn(command)?;
            Ok(Self {
                child,
                job: Some(job),
            })
        }
        #[cfg(not(windows))]
        {
            command.kill_on_drop(true);
            Ok(Self {
                child: command.spawn()?,
            })
        }
    }

    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    pub async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.child.wait().await
    }

    /// Kill the direct child. On Windows the job is closed first, so descendants
    /// die even when the root is only a `.cmd` / `perl` launcher.
    pub fn start_kill(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            self.job.take();
            let _ = self.child.start_kill();
            Ok(())
        }
        #[cfg(not(windows))]
        self.child.start_kill()
    }

    pub async fn kill(&mut self) -> std::io::Result<()> {
        self.start_kill()
    }

    pub fn stdin(&mut self) -> &mut Option<tokio::process::ChildStdin> {
        &mut self.child.stdin
    }

    pub fn stdout(&mut self) -> &mut Option<tokio::process::ChildStdout> {
        &mut self.child.stdout
    }

    pub fn stderr(&mut self) -> &mut Option<tokio::process::ChildStderr> {
        &mut self.child.stderr
    }

    pub async fn wait_with_output(self) -> std::io::Result<std::process::Output> {
        #[cfg(windows)]
        {
            let Self { mut child, mut job } = self;
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            // A descendant can inherit the output pipes. Close the job as soon as
            // the root exits, before waiting for pipe EOF, or output can hang even
            // after a successful launcher exit. Abort/timeout drops this guard too.
            let wait = async move {
                let status = child.wait().await;
                job.take();
                status
            };
            let (status, stdout, stderr) =
                tokio::try_join!(wait, read_pipe(stdout), read_pipe(stderr))?;
            Ok(std::process::Output {
                status,
                stdout,
                stderr,
            })
        }
        #[cfg(not(windows))]
        self.child.wait_with_output().await
    }
}

/// Synchronous counterpart of [`ProcessTree`] for installers that already run
/// on a blocking thread.
pub struct BlockingProcessTree {
    /// Dropped before `child` so a launcher's descendants cannot outlive the guard.
    #[cfg(windows)]
    job: Option<windows_job::Job>,
    child: std::process::Child,
}

impl BlockingProcessTree {
    pub fn spawn(command: &mut std::process::Command) -> std::io::Result<Self> {
        #[cfg(windows)]
        {
            let (child, job) = windows_job::spawn_std(command)?;
            Ok(Self {
                child,
                job: Some(job),
            })
        }
        #[cfg(not(windows))]
        Ok(Self {
            child: command.spawn()?,
        })
    }

    pub fn take_stdout(&mut self) -> Option<std::process::ChildStdout> {
        self.child.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<std::process::ChildStderr> {
        self.child.stderr.take()
    }

    /// Take the child's stdin so a wrapper can forward to it and close it when
    /// its own input ends.
    pub fn take_stdin(&mut self) -> Option<std::process::ChildStdin> {
        self.child.stdin.take()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    pub fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.child.wait()
    }

    pub fn kill(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            self.job.take();
            let _ = self.child.kill();
            Ok(())
        }
        #[cfg(not(windows))]
        self.child.kill()
    }
}

/// Only the Windows `wait_with_output` path reads pipes itself. Unix uses
/// `Child::wait_with_output`, so this helper must stay out of non-Windows
/// builds or `-D warnings` rejects it as dead code.
#[cfg(windows)]
async fn read_pipe(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    if let Some(mut pipe) = pipe {
        pipe.read_to_end(&mut bytes).await?;
    }
    Ok(bytes)
}

/// Win32 `CREATE_NO_WINDOW` process creation flag.
///
/// The released Host is a GUI-subsystem binary, so Windows allocates a visible
/// console window for every console child process spawned without this flag.
/// `gh` (the Skill-import GitHub CLI fallback) is a console program, so each
/// `gh api` / `gh auth token` call would otherwise flash a black terminal (#741).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Hide the console window a spawned console program would otherwise get on
/// Windows. No-op on other platforms.
pub fn hide_console_window(command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}

/// [`hide_console_window`] for `tokio::process::Command`.
pub fn hide_console_window_tokio(command: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}

/// Remove the extended-length prefix from local Windows drive paths before
/// handing them to cmd.exe or MSYS2 shells. UNC/device paths retain their own
/// semantics and must not be turned into relative paths by stripping `\\?\`.
pub fn windows_shell_path(path: &std::path::Path) -> std::path::PathBuf {
    let value = path.to_string_lossy();
    match value.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.into(),
        _ => path.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_shell_path_strips_extended_prefix() {
        // Rust canonicalize() hands back extended-length drive paths; cmd.exe
        // and MSYS2 shells cannot cd into them, so callers get the plain form.
        assert_eq!(
            windows_shell_path(std::path::Path::new(r"\\?\D:\Documents\Zotero")),
            std::path::PathBuf::from(r"D:\Documents\Zotero")
        );
        assert_eq!(
            windows_shell_path(std::path::Path::new(r"D:\Documents\Zotero")),
            std::path::PathBuf::from(r"D:\Documents\Zotero")
        );
        // UNC layouts have no plain drive form and stay unchanged.
        assert_eq!(
            windows_shell_path(std::path::Path::new(r"\\?\UNC\server\share")),
            std::path::Path::new(r"\\?\UNC\server\share")
        );
        // POSIX paths pass through untouched.
        assert_eq!(
            windows_shell_path(std::path::Path::new("/home/user/vault")),
            std::path::Path::new("/home/user/vault")
        );
    }

    #[cfg(unix)]
    #[test]
    fn probe_children_run_in_the_private_scratch_dir() {
        let scratch = agent_scratch_cwd().expect("agent scratch directory");
        let mut command = std::process::Command::new("/bin/pwd");
        command.spawn_in_agent_scratch_dir();
        let output = command.output().expect("run pwd");
        assert!(output.status.success());
        let printed = String::from_utf8_lossy(&output.stdout);
        let printed = std::fs::canonicalize(printed.trim()).expect("canonical child cwd");
        let expected = std::fs::canonicalize(&scratch).expect("canonical scratch");
        assert_eq!(printed, expected);
        // The whole point: never inherit `/` from a LaunchServices launch.
        assert_ne!(expected, std::path::PathBuf::from("/"));
    }

    #[cfg(windows)]
    #[test]
    fn probe_children_run_in_the_private_scratch_dir() {
        let scratch = agent_scratch_cwd().expect("agent scratch directory");
        let mut command = std::process::Command::new("cmd");
        command.args(["/D", "/C", "cd"]);
        command.spawn_in_agent_scratch_dir();
        let output = command.output().expect("run cd");
        assert!(output.status.success());
        let printed = String::from_utf8_lossy(&output.stdout);
        let printed = std::fs::canonicalize(printed.trim()).expect("canonical child cwd");
        let expected = std::fs::canonicalize(&scratch).expect("canonical scratch");
        assert_eq!(printed, expected);
    }

    #[test]
    fn remove_mode_only_touches_appimage_children() {
        let mut appimage = std::collections::HashMap::from([
            (
                "APPIMAGE".to_string(),
                "/home/me/Agentero.AppImage".to_string(),
            ),
            (
                "LD_LIBRARY_PATH".to_string(),
                "/tmp/.mount_Agent/usrs/lib".to_string(),
            ),
            (
                "LD_PRELOAD".to_string(),
                "/tmp/.mount_Agent/lib.so".to_string(),
            ),
            ("PATH".to_string(), "/usr/bin".to_string()),
        ]);
        appimage_library_env(&mut appimage, AppImageEnvMode::Remove);
        assert!(!appimage.contains_key("LD_LIBRARY_PATH"));
        assert!(!appimage.contains_key("LD_PRELOAD"));
        assert_eq!(appimage.get("PATH").map(String::as_str), Some("/usr/bin"));

        let mut native = std::collections::HashMap::from([
            ("LD_LIBRARY_PATH".to_string(), "/opt/cuda/lib".to_string()),
            ("LD_PRELOAD".to_string(), "/opt/lib.so".to_string()),
        ]);
        appimage_library_env(&mut native, AppImageEnvMode::Remove);
        assert_eq!(
            native.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/opt/cuda/lib")
        );
        assert_eq!(
            native.get("LD_PRELOAD").map(String::as_str),
            Some("/opt/lib.so")
        );
    }

    #[test]
    fn blank_mode_overrides_inherited_values() {
        let mut appimage = std::collections::HashMap::from([
            ("APPIMAGE".to_string(), "/tmp/.mount/Agentero".to_string()),
            (
                "LD_LIBRARY_PATH".to_string(),
                "/tmp/.mount/Agentero/usr/lib".to_string(),
            ),
        ]);
        appimage_library_env(&mut appimage, AppImageEnvMode::Blank);
        // Empty rather than absent: `Command::env` cannot unset an inherited value.
        assert_eq!(appimage.get("LD_LIBRARY_PATH"), Some(&String::new()));
        assert_eq!(appimage.get("LD_PRELOAD"), Some(&String::new()));

        let mut native = std::collections::HashMap::from([(
            "LD_LIBRARY_PATH".to_string(),
            "/opt/cuda/lib".to_string(),
        )]);
        appimage_library_env(&mut native, AppImageEnvMode::Blank);
        assert_eq!(
            native.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/opt/cuda/lib")
        );
        assert!(!native.contains_key("LD_PRELOAD"));
    }
}
