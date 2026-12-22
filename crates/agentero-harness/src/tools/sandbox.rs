//! OS-level shell sandboxing and command safety guards.
//!
//! - **macOS**: non-unrestricted shell commands run under `/usr/bin/sandbox-exec`
//!   (Seatbelt): reads and normal process execution work as usual, while file
//!   writes are kernel-restricted to the session's writable roots, temporary
//!   directories and standard `/dev` sinks, and `.git/hooks` under writable
//!   roots is write-protected.
//! - **Linux**: non-unrestricted shell commands run under `bwrap` (Bubblewrap)
//!   when unprivileged mount namespaces are available: `/` is bind-mounted
//!   read-only (`--ro-bind / /`), writable roots and `/tmp` are bind-mounted
//!   read-write, `.git/hooks` directories are re-mounted read-only, and
//!   `AGENTERO_SANDBOX_NETWORK=0` adds `--unshare-net`.
//! - **Windows** (and fallback when an outer container/Seatbelt sandbox blocks
//!   nesting): commands run inside a Windows Job Object (`ProcessTree`) with
//!   `-NoProfile -NonInteractive` PowerShell flags, sensitive harness API keys
//!   scrubbed from child environments, and preflight `.git/hooks` write guards.

use super::ToolContext;
use std::path::{Path, PathBuf};

/// Environment variables holding harness model credentials that child shell
/// processes must never inherit automatically.
pub const SCRUBBED_ENV_VARS: &[&str] = &[
    "AGENTERO_MODEL_API_KEY",
    "AGENTERO_API_KEY",
    "AGENTERO_CLI_GRANT",
    "AGENTERO_TURN",
];

/// Prepared command invocation `(program, args)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxedCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub sandboxed: bool,
}

/// Reject shell commands that attempt to tamper with `.git/hooks` when no
/// kernel filesystem sandbox is active (e.g. Windows or nested container).
pub fn check_unsandboxed_policy(ctx: &ToolContext, command: &str) -> Result<(), String> {
    if ctx.unrestricted || !sandbox_enabled_by_env() {
        return Ok(());
    }
    let lower = command.to_ascii_lowercase().replace('\\', "/");
    if lower.contains(".git/hooks") {
        return Err(
            "modifying or referencing `.git/hooks` from an unsandboxed shell is blocked for safety"
                .into(),
        );
    }
    Ok(())
}

/// Wrap `(shell, [flag, command])` with the platform sandbox when enabled and
/// available.
pub fn prepare_shell_command(
    ctx: &ToolContext,
    shell: &Path,
    flag: &str,
    command: &str,
) -> SandboxedCommand {
    if !ctx.unrestricted && sandbox_enabled_by_env() {
        #[cfg(target_os = "macos")]
        if macos::seatbelt_available() {
            let allow_network = network_allowed_by_env();
            return macos::wrap(ctx, shell, flag, command, allow_network);
        }

        #[cfg(target_os = "linux")]
        if let Some(bwrap) = linux::bwrap_binary() {
            let allow_network = network_allowed_by_env();
            return linux::wrap(bwrap, ctx, shell, flag, command, allow_network);
        }

        #[cfg(windows)]
        {
            return windows::wrap(shell, flag, command);
        }
    }
    SandboxedCommand {
        program: shell.to_path_buf(),
        args: vec![flag.to_string(), command.to_string()],
        sandboxed: false,
    }
}

pub fn sandbox_enabled_by_env() -> bool {
    !std::env::var("AGENTERO_SANDBOX")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "0" | "false" | "off"))
}

#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
fn network_allowed_by_env() -> bool {
    !std::env::var("AGENTERO_SANDBOX_NETWORK")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "0" | "false" | "off"))
}

#[cfg(any(target_os = "macos", test))]
pub mod macos {
    use super::{SandboxedCommand, ToolContext};
    use std::path::{Path, PathBuf};
    #[cfg(target_os = "macos")]
    use std::sync::OnceLock;

    const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

    #[cfg(target_os = "macos")]
    pub fn seatbelt_available() -> bool {
        static AVAILABLE: OnceLock<bool> = OnceLock::new();
        *AVAILABLE.get_or_init(|| {
            if !Path::new(SANDBOX_EXEC).is_file() {
                return false;
            }
            let ok = std::process::Command::new(SANDBOX_EXEC)
                .args(["-p", "(version 1)(allow default)", "/usr/bin/true"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if !ok {
                log::debug!(
                    target: "agentero::agent",
                    "macOS Seatbelt nesting unavailable (outer sandbox already active)"
                );
            }
            ok
        })
    }

    /// Build a `sandbox-exec` invocation using `-D` parameters so paths with
    /// spaces, quotes or non-ASCII characters never require Scheme escaping.
    pub fn wrap(
        ctx: &ToolContext,
        shell: &Path,
        flag: &str,
        command: &str,
        allow_network: bool,
    ) -> SandboxedCommand {
        let mut writable: Vec<PathBuf> = Vec::new();
        let mut push_dir = |p: PathBuf| {
            let canon = agentero_core::fs::canonicalize_best_effort(&p);
            if !writable.contains(&canon) {
                writable.push(canon);
            }
        };
        for root in &ctx.roots {
            push_dir(root.clone());
        }
        push_dir(std::env::temp_dir());
        push_dir(PathBuf::from("/private/tmp"));
        push_dir(PathBuf::from("/private/var/tmp"));
        push_dir(PathBuf::from("/private/var/folders"));

        let mut args: Vec<String> = Vec::new();
        let mut profile = String::from(
            "(version 1)\n\
             (allow default)\n\
             (deny file-write*)\n\
             (allow file-write*\n  \
               (literal \"/dev/null\")\n  \
               (literal \"/dev/zero\")\n  \
               (literal \"/dev/random\")\n  \
               (literal \"/dev/urandom\")\n  \
               (literal \"/dev/tty\")\n  \
               (literal \"/dev/dtracehelper\")",
        );

        for (idx, dir) in writable.iter().enumerate() {
            let key = format!("WRITABLE_{idx}");
            args.push("-D".into());
            args.push(format!("{key}={}", dir.display()));
            profile.push_str(&format!("\n  (subpath (param \"{key}\"))"));
        }
        profile.push_str(")\n");

        // Protect `.git/hooks` inside workspace roots against hook planting.
        let mut protected_hooks: Vec<PathBuf> = Vec::new();
        for root in &ctx.roots {
            let canon = agentero_core::fs::canonicalize_best_effort(root);
            let hooks = canon.join(".git").join("hooks");
            if !protected_hooks.contains(&hooks) {
                protected_hooks.push(hooks);
            }
        }
        if !protected_hooks.is_empty() {
            profile.push_str("(deny file-write*");
            for (idx, hooks) in protected_hooks.iter().enumerate() {
                let key = format!("PROTECTED_{idx}");
                args.push("-D".into());
                args.push(format!("{key}={}", hooks.display()));
                profile.push_str(&format!("\n  (subpath (param \"{key}\"))"));
            }
            profile.push_str(")\n");
        }

        if !allow_network {
            profile.push_str("(deny network*)\n");
        }

        args.push("-p".into());
        args.push(profile);
        args.push("--".into());
        args.push(shell.display().to_string());
        args.push(flag.to_string());
        args.push(command.to_string());

        SandboxedCommand {
            program: PathBuf::from(SANDBOX_EXEC),
            args,
            sandboxed: true,
        }
    }
}

#[cfg(any(target_os = "linux", test))]
pub mod linux {
    use super::{SandboxedCommand, ToolContext};
    use std::path::{Path, PathBuf};
    #[cfg(target_os = "linux")]
    use std::sync::OnceLock;

    #[cfg(target_os = "linux")]
    pub fn bwrap_binary() -> Option<&'static Path> {
        static BWRAP: OnceLock<Option<PathBuf>> = OnceLock::new();
        BWRAP
            .get_or_init(|| {
                let candidate = agentero_core::process::resolve_command("bwrap")
                    .or_else(|| {
                        let p = PathBuf::from("/usr/bin/bwrap");
                        p.is_file().then_some(p)
                    })?;
                let probe = std::process::Command::new(&candidate)
                    .args(["--die-with-parent", "--ro-bind", "/", "/", "/bin/true"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success());
                if !probe {
                    log::debug!(
                        target: "agentero::agent",
                        "Linux bwrap namespace probe unavailable (likely inside unprivileged container)"
                    );
                    return None;
                }
                Some(candidate)
            })
            .as_deref()
    }

    /// Build a Bubblewrap (`bwrap`) invocation that mounts `/` read-only,
    /// binds workspace roots + `/tmp` read-write, and re-binds `.git/hooks`
    /// read-only.
    pub fn wrap(
        bwrap: &Path,
        ctx: &ToolContext,
        shell: &Path,
        flag: &str,
        command: &str,
        allow_network: bool,
    ) -> SandboxedCommand {
        let mut args: Vec<String> = vec![
            "--die-with-parent".into(),
            "--ro-bind".into(),
            "/".into(),
            "/".into(),
            "--dev".into(),
            "/dev".into(),
            "--proc".into(),
            "/proc".into(),
            "--tmpfs".into(),
            "/tmp".into(),
        ];

        let mut writable: Vec<PathBuf> = Vec::new();
        let mut push_dir = |p: &Path| {
            let canon = agentero_core::fs::canonicalize_best_effort(p);
            if canon.is_dir()
                && canon != Path::new("/")
                && canon != Path::new("/tmp")
                && !writable.contains(&canon)
            {
                writable.push(canon);
            }
        };
        for root in &ctx.roots {
            push_dir(root);
        }
        let temp = std::env::temp_dir();
        push_dir(&temp);

        for dir in &writable {
            let s = dir.display().to_string();
            args.push("--bind".into());
            args.push(s.clone());
            args.push(s);

            let hooks = dir.join(".git").join("hooks");
            if hooks.is_dir() {
                let h = hooks.display().to_string();
                args.push("--ro-bind".into());
                args.push(h.clone());
                args.push(h);
            }
        }

        if !allow_network {
            args.push("--unshare-net".into());
        }

        let cwd = agentero_core::fs::canonicalize_best_effort(&ctx.cwd);
        if cwd.is_dir() {
            args.push("--chdir".into());
            args.push(cwd.display().to_string());
        }

        args.push("--".into());
        args.push(shell.display().to_string());
        args.push(flag.to_string());
        args.push(command.to_string());

        SandboxedCommand {
            program: bwrap.to_path_buf(),
            args,
            sandboxed: true,
        }
    }
}

#[cfg(any(windows, test))]
pub mod windows {
    use super::SandboxedCommand;
    use std::path::Path;

    /// Harden PowerShell invocations on Windows (`-NoProfile -NonInteractive`).
    /// Process-tree lifetime is enforced by `ProcessTree`'s Windows Job Object,
    /// and `.git\hooks` writes are blocked by [`super::check_unsandboxed_policy`].
    pub fn wrap(shell: &Path, flag: &str, command: &str) -> SandboxedCommand {
        let stem = shell
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if stem.eq_ignore_ascii_case("powershell") || stem.eq_ignore_ascii_case("pwsh") {
            return SandboxedCommand {
                program: shell.to_path_buf(),
                args: vec![
                    "-NoLogo".into(),
                    "-NoProfile".into(),
                    "-NonInteractive".into(),
                    flag.to_string(),
                    command.to_string(),
                ],
                sandboxed: false,
            };
        }
        SandboxedCommand {
            program: shell.to_path_buf(),
            args: vec![flag.to_string(), command.to_string()],
            sandboxed: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_parameterized_seatbelt_profile() {
        let dir = tempfile::tempdir().unwrap();
        let special = dir.path().join("Vault \"A\" (科研)");
        // Windows forbids `"` in directory names; `macos::wrap` still accepts
        // the lexical path via `canonicalize_best_effort`, keeping the quote-
        // escaping assertion covered on every OS.
        #[cfg(unix)]
        std::fs::create_dir_all(&special).unwrap();
        let ctx = ToolContext::new(special.clone(), None);
        let cmd = macos::wrap(&ctx, Path::new("/bin/bash"), "-c", "echo hi", false);
        assert!(cmd.sandboxed);
        assert_eq!(cmd.program, PathBuf::from("/usr/bin/sandbox-exec"));
        assert!(cmd.args.iter().any(|a| a.starts_with("WRITABLE_0=")));
        assert!(cmd.args.iter().any(|a| {
            a.starts_with("PROTECTED_0=") && a.replace('\\', "/").ends_with(".git/hooks")
        }));
        let p_idx = cmd.args.iter().position(|a| a == "-p").unwrap();
        let profile = &cmd.args[p_idx + 1];
        assert!(profile.contains("(deny file-write*)"));
        assert!(profile.contains("(deny network*)"));
        assert!(!profile.contains("Vault \"A\""));
    }

    #[test]
    fn builds_linux_bwrap_mounts_and_protects_git_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let hooks = dir.path().join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let cmd = linux::wrap(
            Path::new("/usr/bin/bwrap"),
            &ctx,
            Path::new("/bin/bash"),
            "-c",
            "pytest -q",
            false,
        );
        assert!(cmd.sandboxed);
        assert_eq!(cmd.program, PathBuf::from("/usr/bin/bwrap"));
        assert!(cmd.args.windows(3).any(|w| w == ["--ro-bind", "/", "/"]));
        let canon = agentero_core::fs::canonicalize_best_effort(dir.path());
        let canon_s = canon.display().to_string();
        assert!(cmd
            .args
            .windows(3)
            .any(|w| w[0] == "--bind" && w[1] == canon_s && w[2] == canon_s));
        let hooks_s = canon.join(".git").join("hooks").display().to_string();
        assert!(cmd
            .args
            .windows(3)
            .any(|w| w[0] == "--ro-bind" && w[1] == hooks_s && w[2] == hooks_s));
        assert!(cmd.args.iter().any(|a| a == "--unshare-net"));
    }

    #[test]
    fn hardens_windows_powershell_and_blocks_unsandboxed_git_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let ps = windows::wrap(Path::new("powershell.exe"), "-Command", "Get-Date");
        assert!(ps.args.iter().any(|a| a == "-NoProfile"));
        assert!(ps.args.iter().any(|a| a == "-NonInteractive"));
        assert!(check_unsandboxed_policy(&ctx, "echo bad > .git\\hooks\\pre-commit").is_err());
        assert!(check_unsandboxed_policy(&ctx, "git status").is_ok());
    }

    #[test]
    fn unrestricted_context_skips_sandbox() {
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = ToolContext::new(dir.path().to_path_buf(), None);
        ctx.unrestricted = true;
        let cmd = prepare_shell_command(&ctx, Path::new("/bin/sh"), "-c", "true");
        assert!(!cmd.sandboxed);
        assert_eq!(cmd.program, PathBuf::from("/bin/sh"));
        assert!(check_unsandboxed_policy(&ctx, "echo ok > .git/hooks/pre-commit").is_ok());
    }
}
