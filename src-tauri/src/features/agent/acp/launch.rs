use crate::features::agent::models::AgentDescriptor;
#[cfg(any(windows, test))]
use crate::{core::process::windows_shell_path, features::agent::models::AgentTemplate};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::OnceLock,
};

/// Executable that owns each local agent's process tree (see
/// [`wrap_launch_command`]). Resolved once at startup; `None` keeps the plain
/// SDK launch, which is all non-Windows hosts need.
static PROCESS_WRAPPER: OnceLock<Option<PathBuf>> = OnceLock::new();

/// Record the ACP process-tree wrapper for this process. Windows-only: other
/// hosts get `None` from the resolver, so launches stay untouched.
pub(crate) fn init_process_wrapper<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let wrapper = crate::features::cli_install::acp_wrap_exe(app);
    match &wrapper {
        Some(path) => log::info!(
            target: "agentero::agent",
            "ACP process-tree wrapper: {}",
            path.display()
        ),
        None => log::debug!(
            target: "agentero::agent",
            "ACP process-tree wrapper unavailable; agents start unguarded"
        ),
    }
    let _ = PROCESS_WRAPPER.set(wrapper);
}

fn process_wrapper() -> Option<&'static Path> {
    PROCESS_WRAPPER.get().and_then(|wrapper| wrapper.as_deref())
}

/// Run the agent through `agentero --acp-wrap -- …`.
///
/// The SDK terminates only the process it spawned. With a launcher in between
/// (an npm `.cmd` shim, or the `cmd` cwd wrapper below) the real agent is a
/// grandchild that outlives the connection. The wrapper puts the agent in a
/// kill-on-close Job Object, so closing its handle — connection teardown, app
/// exit, or the wrapper process dying with the desktop — kills the tree.
#[cfg(any(windows, test))]
pub(super) fn wrap_launch_command(
    wrapper: Option<&Path>,
    command: PathBuf,
    args: Vec<String>,
) -> (PathBuf, Vec<String>) {
    let Some(wrapper) = wrapper else {
        return (command, args);
    };
    // The wrapper hands this to CreateProcess; `cmd`-based shims reject the
    // extended-length prefix, so pass the plain drive path.
    let mut argv = vec![
        "--acp-wrap".to_string(),
        "--".to_string(),
        windows_shell_path(&command).to_string_lossy().into_owned(),
    ];
    argv.extend(args);
    (wrapper.to_path_buf(), argv)
}

#[cfg(not(windows))]
pub(super) fn wrap_local_command_with_cwd(
    command: &Path,
    args: &[String],
    cwd: &Path,
) -> (PathBuf, Vec<String>) {
    let mut argv = vec![
        "-c".into(),
        r#"cd "$1" && shift && exec "$@""#.into(),
        "agentero-acp".into(),
        cwd.display().to_string(),
        command.display().to_string(),
    ];
    argv.extend_from_slice(args);
    (PathBuf::from("/bin/sh"), argv)
}

/// Quote a token for a Windows `cmd /C` command. Empty strings, spaces, and
/// most cmd metacharacters trigger double-quote wrapping; internal double
/// quotes are backslash-escaped.
#[cfg(any(windows, test))]
pub(super) fn windows_shell_quote(s: &str) -> String {
    if s.is_empty()
        || s.contains(' ')
        || s.contains('"')
        || s.contains('&')
        || s.contains('|')
        || s.contains('<')
        || s.contains('>')
        || s.contains('^')
        || s.contains('%')
    {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

/// Convert Rust's canonicalized local drive path into a form accepted by `cmd.exe`.
/// True UNC paths stay unchanged; supporting them requires a separate `pushd` flow.
#[cfg(any(windows, test))]
pub(super) fn windows_cmd_cwd(cwd: &Path) -> String {
    windows_shell_path(cwd).to_string_lossy().into_owned()
}

/// Pre-quote the cwd environment value so metacharacters remain literal after
/// `cmd.exe` expands `%AGENTERO_AGENT_CWD%`, even when the path has no spaces.
#[cfg(any(windows, test))]
pub(super) fn windows_cmd_cwd_env_value(cwd: &Path) -> String {
    format!("\"{}\"", windows_cmd_cwd(cwd))
}

/// Templates whose Windows process must start in the Vault.
///
/// ACP stdio has no cwd field. Pi and Custom already used a `cmd` `cd`.
/// Zcode's `server` mode ignores the ACP session cwd and indexes
/// `.agents/skills` from the process cwd, so a direct spawn never sees the
/// Vault. Other templates stay direct children: wrapping them changes
/// quoting, `cd /d` rejects UNC, and the SDK only kills the direct child.
#[cfg(any(windows, test))]
pub(super) fn windows_process_cwd_template(template: &AgentTemplate) -> bool {
    matches!(
        template,
        AgentTemplate::Pi | AgentTemplate::Custom | AgentTemplate::Zcode
    )
}

/// Windows launch policy and command construction. Kept available to unit
/// tests on Unix so changes to the wrapper policy are checked on every CI run.
#[cfg(any(windows, test))]
pub(super) fn windows_launch_command(
    desc: &AgentDescriptor,
    command: PathBuf,
    env: &mut HashMap<String, String>,
    cwd: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    let Some(cwd) = cwd.filter(|_| windows_process_cwd_template(&desc.template)) else {
        return (command, desc.args.clone());
    };
    env.insert(
        "AGENTERO_AGENT_CWD".to_string(),
        windows_cmd_cwd_env_value(cwd),
    );
    let mut agent_command = windows_shell_quote(&command.to_string_lossy());
    for arg in &desc.args {
        agent_command.push(' ');
        agent_command.push_str(&windows_shell_quote(arg));
    }
    env.insert("AGENTERO_AGENT_COMMAND".to_string(), agent_command);
    (
        PathBuf::from("cmd"),
        vec![
            "/D".to_string(),
            "/C".to_string(),
            "cd /d %AGENTERO_AGENT_CWD% && %AGENTERO_AGENT_COMMAND%".to_string(),
        ],
    )
}

/// Windows launch policy: apply the `cmd` cwd wrapper when the template needs
/// it, then hand the whole thing to the process-tree wrapper.
#[cfg(windows)]
pub(super) fn local_launch_command(
    desc: &AgentDescriptor,
    command: PathBuf,
    env: &mut HashMap<String, String>,
    cwd: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    let (command, args) = windows_launch_command(desc, command, env, cwd);
    wrap_launch_command(process_wrapper(), command, args)
}

/// Unix launches change cwd before exec (#570): Finder-launched apps inherit
/// `/`, and `dsh --profile acp` treats the invoking directory as its default
/// workspace root.
#[cfg(not(windows))]
pub(super) fn local_launch_command(
    desc: &AgentDescriptor,
    command: PathBuf,
    _env: &mut HashMap<String, String>,
    cwd: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    match cwd {
        Some(cwd) => wrap_local_command_with_cwd(&command, &desc.args, cwd),
        None => (command, desc.args.clone()),
    }
}
