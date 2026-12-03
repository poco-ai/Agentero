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
    let wrapper = crate::features::agent::install::acp_wrap_exe(app);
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

#[cfg(windows)]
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

#[cfg(test)]
mod tests {
    use super::*;

    fn descriptor(template: AgentTemplate) -> AgentDescriptor {
        let info = crate::features::agent::registry::templates::template_info(template.as_str());
        AgentDescriptor {
            supports_shell: false,
            id: template.as_str().into(),
            name: template.as_str().into(),
            command: info
                .as_ref()
                .map(|info| info.command.clone())
                .unwrap_or_else(|| "agent.exe".into()),
            args: info.map(|info| info.args).unwrap_or_default(),
            template,
            env: HashMap::new(),
            available: true,
            last_error: None,
            last_probe_ok: None,
            last_probe_agent_name: None,
            last_probe_error: None,
            last_probed_at: None,
        }
    }

    #[test]
    #[cfg(not(windows))]
    fn dsh_gets_the_standard_cwd_wrapper_like_every_local_template() {
        let desc = descriptor(AgentTemplate::Dsh);
        let command = PathBuf::from(&desc.command);
        let mut env = HashMap::new();
        let (program, args) =
            local_launch_command(&desc, command.clone(), &mut env, Some(Path::new("/vault")));
        // `dsh --profile acp` resolves its default workspace root from the
        // invoking directory, so it must go through the same `cd` wrapper.
        assert_eq!(program, PathBuf::from("/bin/sh"));
        assert!(
            args.get(3).is_some_and(|arg| arg == "/vault"),
            "dsh not wrapped: {args:?}"
        );
        assert!(env.is_empty());
    }

    #[test]
    #[cfg(not(windows))]
    fn unix_wrapper_preserves_working_directory_and_literal_arguments() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("vault ' with spaces");
        std::fs::create_dir(&cwd).unwrap();
        let literal = "$(echo wrong) '\" $HOME";
        let (program, args) = wrap_local_command_with_cwd(
            Path::new("/bin/sh"),
            &[
                "-c".into(),
                r#"printf '%s\n' "$PWD" "$1""#.into(),
                "test".into(),
                literal.into(),
            ],
            &cwd,
        );
        let output = std::process::Command::new(program)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let mut lines = stdout.lines();
        assert_eq!(
            Path::new(lines.next().unwrap()).canonicalize().unwrap(),
            cwd.canonicalize().unwrap()
        );
        assert_eq!(lines.next(), Some(literal));
    }

    /// #570 policy guard: on Unix every local template is wrapped with a
    /// `cd <cwd> && exec …` shell (no per-template exemptions — `dsh --profile
    /// acp` also resolves its default workspace root from the invoking cwd).
    #[test]
    #[cfg(not(windows))]
    fn unix_wraps_every_local_template() {
        use crate::features::agent::registry::templates::{builtin_templates, template_from_id};

        let mut templates = builtin_templates()
            .into_iter()
            .map(|info| template_from_id(&info.id))
            .collect::<Vec<_>>();
        templates.push(AgentTemplate::Custom);

        for template in templates {
            let desc = descriptor(template);
            let command = PathBuf::from(&desc.command);
            let mut env = HashMap::new();
            let (program, args) =
                local_launch_command(&desc, command.clone(), &mut env, Some(Path::new("/vault")));

            assert_eq!(program, PathBuf::from("/bin/sh"), "{}", desc.id);
            assert!(
                args.get(3).is_some_and(|arg| arg == "/vault"),
                "{} not wrapped: {args:?}",
                desc.id
            );
            assert!(env.is_empty(), "{}", desc.id);
        }
    }

    /// #570 regression guard: Codex used to be excluded from the shell wrap
    /// (only `Pi` / `Custom` were), yet it scans its process cwd on startup.
    #[test]
    #[cfg(not(windows))]
    fn unix_codex_wraps_in_the_spawn_cwd() {
        let mut desc = descriptor(AgentTemplate::CodexAcp);
        desc.args = vec!["--flag".into()];
        let mut env = HashMap::new();

        let (cmd, args) = local_launch_command(
            &desc,
            PathBuf::from("codex-acp"),
            &mut env,
            Some(Path::new("/vault")),
        );
        assert_eq!(cmd, PathBuf::from("/bin/sh"));
        assert_eq!(&args[3..], ["/vault", "codex-acp", "--flag"]);

        // No cwd known: the bare command is kept.
        let (cmd, args) = local_launch_command(&desc, PathBuf::from("codex-acp"), &mut env, None);
        assert_eq!(cmd, PathBuf::from("codex-acp"));
        assert_eq!(args, vec!["--flag".to_string()]);
    }

    #[test]
    fn acp_wrapper_prefixes_the_launch_and_keeps_agent_args_verbatim() {
        let wrapper = Path::new(r"C:\Apps\Agentero\cli\agentero-cli.exe");
        let (program, args) = wrap_launch_command(
            Some(wrapper),
            // Extended-length prefix must not reach the wrapped program.
            PathBuf::from(r"\\?\C:\Users\me\AppData\Local\codebuddy\bin\codebuddy.exe"),
            vec!["--acp".to_string(), "--model=x".to_string()],
        );
        assert_eq!(program, wrapper);
        assert_eq!(
            args,
            vec![
                "--acp-wrap".to_string(),
                "--".to_string(),
                r"C:\Users\me\AppData\Local\codebuddy\bin\codebuddy.exe".to_string(),
                "--acp".to_string(),
                "--model=x".to_string(),
            ]
        );
    }

    #[test]
    fn acp_wrapper_is_skipped_without_a_wrapper_binary() {
        let command = PathBuf::from("codebuddy");
        let args = vec!["--acp".to_string()];
        assert_eq!(
            wrap_launch_command(None, command.clone(), args.clone()),
            (command, args)
        );
    }

    #[test]
    fn windows_preserves_native_launchers_and_unwrapped_probes() {
        use crate::features::agent::registry::templates::{builtin_templates, template_from_id};

        let mut templates = builtin_templates()
            .into_iter()
            .map(|info| template_from_id(&info.id))
            .collect::<Vec<_>>();
        templates.push(AgentTemplate::Custom);
        for template in templates {
            let desc = descriptor(template);
            // Probe has no cwd wrapper, including Pi/Custom/Zcode. A native .exe
            // remains the SDK's direct child and can still be killed on timeout.
            let mut env = HashMap::new();
            let command = PathBuf::from(&desc.command);
            assert_eq!(
                windows_launch_command(&desc, command.clone(), &mut env, None),
                (command.clone(), desc.args.clone())
            );
            assert!(env.is_empty());

            if windows_process_cwd_template(&desc.template) {
                let (program, args) =
                    windows_launch_command(&desc, command, &mut env, Some(Path::new(r"C:\Vault")));
                assert_eq!(program, PathBuf::from("cmd"));
                assert_eq!(
                    args,
                    vec![
                        "/D".to_string(),
                        "/C".to_string(),
                        "cd /d %AGENTERO_AGENT_CWD% && %AGENTERO_AGENT_COMMAND%".to_string(),
                    ]
                );
                assert!(env.contains_key("AGENTERO_AGENT_CWD"));
                // Zcode's `server` subcommand must survive the wrap. Without it
                // the adapter opens a TUI and never indexes `.agents/skills`.
                if !desc.args.is_empty() {
                    let suffix = format!(
                        " {}",
                        desc.args
                            .iter()
                            .map(|arg| windows_shell_quote(arg))
                            .collect::<Vec<_>>()
                            .join(" ")
                    );
                    let command_env = env.get("AGENTERO_AGENT_COMMAND").unwrap();
                    assert!(
                        command_env.ends_with(&suffix),
                        "{} command {command_env} missing {suffix}",
                        desc.id
                    );
                }
                continue;
            }
            // Native launchers also remain direct for UNC vaults; they must not
            // hit CMD's unsupported `cd /d` network path handling.
            for cwd in [
                r"C:\My Vault",
                r"\\server\share\vault",
                r"\\?\UNC\server\share\vault",
            ] {
                let mut env = HashMap::new();
                assert_eq!(
                    windows_launch_command(&desc, command.clone(), &mut env, Some(Path::new(cwd))),
                    (command.clone(), desc.args.clone()),
                    "{} at {cwd}",
                    desc.id
                );
                assert!(env.is_empty());
            }
        }
    }

    #[test]
    fn windows_shell_quote_wraps_metacharacters() {
        assert_eq!(windows_shell_quote("plain"), "plain");
        assert_eq!(windows_shell_quote("with space"), "\"with space\"");
        assert_eq!(windows_shell_quote("a\"b"), "\"a\\\"b\"");
        assert_eq!(windows_shell_quote(""), "\"\"");
    }

    #[test]
    fn windows_cmd_cwd_env_value_normalizes_and_always_quotes() {
        assert_eq!(
            windows_cmd_cwd_env_value(Path::new(r"\\?\C:\Vault)")),
            r#""C:\Vault)""#
        );
        assert_eq!(
            windows_cmd_cwd_env_value(Path::new(r"C:\Vault")),
            r#""C:\Vault""#
        );
        assert_eq!(
            windows_cmd_cwd(Path::new(r"\\?\UNC\server\share")),
            r"\\?\UNC\server\share"
        );
    }

    #[test]
    fn wrap_windows_builds_cmd_cd_script() {
        let mut env = HashMap::new();
        let mut desc = descriptor(AgentTemplate::Pi);
        desc.args = vec!["--foo".into(), "bar baz".into()];
        let (cmd, args) = windows_launch_command(
            &desc,
            PathBuf::from(r"C:\Program Files\pi-acp.cmd"),
            &mut env,
            Some(Path::new(r"\\?\C:\My Vault")),
        );
        assert_eq!(cmd, PathBuf::from("cmd"));
        assert_eq!(
            args,
            vec![
                "/D".to_string(),
                "/C".to_string(),
                "cd /d %AGENTERO_AGENT_CWD% && %AGENTERO_AGENT_COMMAND%".to_string(),
            ]
        );
        assert_eq!(
            env.get("AGENTERO_AGENT_CWD"),
            Some(&r#""C:\My Vault""#.to_string())
        );
        assert_eq!(
            env.get("AGENTERO_AGENT_COMMAND"),
            Some(&r#""C:\Program Files\pi-acp.cmd" --foo "bar baz""#.to_string())
        );
    }
}
