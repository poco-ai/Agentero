use crate::models::{AgentTemplate, AgentTemplateInfo};

/// Preset command templates only — host binaries are never bundled with
/// Agentero. The Claude/Codex ACP adapters are the one exception to "nothing
/// bundled": their JS-only trees ship as app resources as an offline fallback
/// (see `registry::bundled`; a PATH-installed adapter always wins).
///
/// `detect_command` is used for "installed on PATH" status when the ACP entrypoint
/// differs (e.g. Claude/Codex via npx adapters still want to show the host CLI).
/// Official Claude Code ACP adapter install command.
///
/// Unix: a user-prefix install (`~/.local/bin`) avoids sudo and keeps the bin on
/// the login PATH — system `npm i -g` often needs sudo and still leaves the bin
/// off login PATH.
/// Windows: `$HOME` does not expand in cmd.exe and `~/.local/bin` is not on
/// PATH, so use a plain global install into npm's prefix (`%APPDATA%\npm`,
/// already on PATH).
pub const CLAUDE_ACP_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @agentclientprotocol/claude-agent-acp"
} else {
    "npm i -g @agentclientprotocol/claude-agent-acp --prefix \"$HOME/.local\""
};

/// Codex ACP adapter — same Unix user-prefix reasoning as the Claude adapter.
/// Was the last adapter still installed into the (often root-owned) global
/// npm prefix on Unix, where `npm i -g` fails with EPERM unless run via sudo.
pub const CODEX_ACP_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @agentclientprotocol/codex-acp@latest"
} else {
    "npm i -g @agentclientprotocol/codex-acp@latest --prefix \"$HOME/.local\""
};

/// Codex host CLI (`@openai/codex`). Codex also ships a standalone installer,
/// but Agentero's Codex entry needs the npm-only `codex-acp` adapter, so the
/// lifecycle keeps both layers on npm instead of mixing an officially installed
/// Codex with the adapter's own dependency. The user prefix avoids the
/// root-owned `/usr/local` default on macOS pkg-installed Node (#791).
pub const CODEX_HOST_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @openai/codex@latest"
} else {
    "npm i -g @openai/codex@latest --prefix \"$HOME/.local\""
};

/// Community `pi-acp` adapter — pi itself has no native ACP mode, the adapter
/// spawns `pi --mode rpc`. Same prefix reasoning as the Claude adapter above.
pub const PI_ACP_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g pi-acp@latest"
} else {
    "npm i -g pi-acp@latest --prefix \"$HOME/.local\""
};

/// Host pi CLI. The official `pi.dev/install.sh` is an interactive TUI installer,
/// so the silent lifecycle uses npm (what that script ultimately runs) everywhere.
/// Unix needs the user prefix for the same reason as the adapters (#791).
pub const PI_HOST_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @earendil-works/pi-coding-agent@latest"
} else {
    "npm i -g @earendil-works/pi-coding-agent@latest --prefix \"$HOME/.local\""
};

/// Host dsh CLI (DeepSeek Harness). ACP ships as a built-in profile
/// (`dsh --profile acp`, 0.1.2+); the standalone `@deepseek-ai/dsh-acp-demo`
/// package stopped at 0.1.1-rc.2. Same user-prefix reasoning as the Claude
/// adapter above.
pub const DSH_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @deepseek-ai/dsh@latest"
} else {
    "npm i -g @deepseek-ai/dsh@latest --prefix \"$HOME/.local\""
};

/// MiniMax Code native ACP CLI (`mcode acp`). The package ships native SQLite
/// dependencies, so npm must run install scripts and include optional deps.
/// Unix uses the user prefix so it does not need a writable `/usr/local` (#791).
pub const MINIMAX_CODE_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm install --global @minimax-ai/code@latest --ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3 --registry https://registry.npmjs.org/ --foreground-scripts"
} else {
    "npm install --global @minimax-ai/code@latest --prefix \"$HOME/.local\" --ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3 --registry https://registry.npmjs.org/ --foreground-scripts"
};

/// Default install directory of the official Kimi Code installer (single
/// binary, written into the shell rc). Used for uninstall cleanup.
pub fn kimi_launcher_dir() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var_os("USERPROFILE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("C:\\"));
        base.join(".kimi-code")
    }
    #[cfg(not(target_os = "windows"))]
    {
        let home = std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_default();
        home.join(".kimi-code")
    }
}

/// Community `zcode-acp-server` adapter — bridges the headless `zcode
/// app-server --stdio` and reuses the ZCode desktop app login. Same prefix
/// reasoning as the Claude adapter above.
pub const ZCODE_ACP_INSTALL_COMMAND: &str = if cfg!(windows) {
    // The package's postinstall is only a hub-upgrade notification, but its
    // POSIX shell syntax fails when npm runs it through Windows cmd.exe.
    "npm i -g zcode-acp-server@latest --ignore-scripts"
} else {
    "npm i -g zcode-acp-server@latest --prefix \"$HOME/.local\""
};

/// Xiaomi MiMo Code CLI (npm package `mimocode`, bin `mimo`) with native ACP.
/// Same prefix reasoning as the ZCode adapter above.
pub const MIMO_CODE_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g mimocode"
} else {
    "npm i -g mimocode --prefix \"$HOME/.local\""
};

/// Tencent CodeBuddy Code CLI. The official installer (native binary, no Node
/// needed) seeds `~/.local/bin/codebuddy` on Unix and
/// `%USERPROFILE%\AppData\Local\codebuddy\bin` on Windows; npm is the fallback
/// and keeps the same Unix user prefix as the other agents (#791).
pub const CODEBUDDY_NPM_INSTALL_COMMAND: &str = if cfg!(windows) {
    "npm i -g @tencent-ai/codebuddy-code@latest"
} else {
    "npm i -g @tencent-ai/codebuddy-code@latest --prefix \"$HOME/.local\""
};

/// Newest `zcode.cjs` under the given dir, deepest-glob `*/*/glm/*/[arch]`.
/// Returns candidates newest-mtime first; the cjs is platform-agnostic JS.
fn zcode_cached_cli_candidates(releases_root: std::path::PathBuf) -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();
    let Ok(releases) = std::fs::read_dir(&releases_root) else {
        return candidates;
    };
    for ver in releases.flatten() {
        let Ok(plats) = std::fs::read_dir(ver.path()) else {
            continue;
        };
        for plat in plats.flatten() {
            let Ok(contents) = std::fs::read_dir(plat.path().join("glm-content")) else {
                continue;
            };
            for hash in contents.flatten() {
                let Ok(arches) = std::fs::read_dir(hash.path().join("glm")) else {
                    continue;
                };
                for arch in arches.flatten() {
                    let cjs = arch.path().join("zcode.cjs");
                    if cjs.is_file() {
                        candidates.push(cjs);
                    }
                }
            }
        }
    }
    candidates.sort_by_key(|path| {
        std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .unwrap_or(std::time::UNIX_EPOCH)
    });
    candidates.reverse();
    candidates
}

/// Candidate desktop CLIs from custom first-level folders on a system drive.
/// This intentionally checks only the fixed suffix rather than walking all
/// descendant directories during catalog scans.
fn zcode_system_drive_cli_candidates(root: std::path::PathBuf) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            entry
                .path()
                .join("ZCode")
                .join("resources")
                .join("glm")
                .join("zcode.cjs")
        })
        .collect()
}

/// Locate the CLI bundled in a ZCode desktop installation. The desktop CLI is
/// a JavaScript entrypoint, so normal executable/PATH probing cannot see it.
/// Keep this separate from `zcode_runtime_env`: catalog discovery needs to
/// distinguish an installed desktop app from the ACP bridge npm package.
fn zcode_desktop_cli_candidates() -> Vec<std::path::PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from);
    let mut candidates = Vec::new();

    if cfg!(target_os = "macos") {
        if let Some(home) = &home {
            candidates.extend(zcode_cached_cli_candidates(
                home.join("Library/Application Support/ZCode/remote-assets-cache/releases"),
            ));
            candidates.push(home.join("Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"));
        }
        candidates.push(std::path::PathBuf::from(
            "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
        ));
    }
    if cfg!(target_os = "linux") {
        if let Some(home) = &home {
            candidates.extend(zcode_cached_cli_candidates(
                home.join(".config/ZCode/remote-assets-cache/releases"),
            ));
        }
        candidates.push(std::path::PathBuf::from(
            "/opt/ZCode/resources/glm/zcode.cjs",
        ));
        candidates.push(std::path::PathBuf::from(
            "/usr/share/zcode/resources/glm/zcode.cjs",
        ));
    }
    if cfg!(target_os = "windows") {
        if let Some(home) = &home {
            candidates.extend(zcode_cached_cli_candidates(
                home.join("AppData/Roaming/ZCode/remote-assets-cache/releases"),
            ));
        }
        if let Some(app_dir) = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from) {
            candidates.push(app_dir.join("Programs/ZCode/resources/glm/zcode.cjs"));
        }
        if let Some(app_dir) = std::env::var_os("APPDATA").map(std::path::PathBuf::from) {
            candidates.push(app_dir.join("ZCode/resources/glm/zcode.cjs"));
        }
        candidates.push(std::path::PathBuf::from(
            r"C:\Program Files\ZCode\resources\glm\zcode.cjs",
        ));
        // Users often choose a custom first-level folder on the system drive.
        if let Some(system_drive) = std::env::var_os("SystemDrive") {
            let root = std::path::PathBuf::from(format!("{}\\", system_drive.to_string_lossy()));
            candidates.extend(zcode_system_drive_cli_candidates(root));
        }
    }
    candidates
}

/// Resolve a ZCode host either from PATH or from the desktop app bundle.
/// `zcode-acp-server` is deliberately not considered a host: the adapter can
/// be installed while its required desktop backend is absent.
pub fn zcode_host_path(
    environment: &std::collections::HashMap<String, String>,
) -> Option<std::path::PathBuf> {
    if let Some(configured) = environment
        .get("ZCODE_BIN")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_file())
    {
        return Some(configured);
    }
    let paths = environment
        .get("PATH")
        .map(|path| std::env::split_paths(path).collect::<Vec<_>>())
        .unwrap_or_else(agentero_core::process::discover::path_entries);
    agentero_core::process::discover::resolve_command_in_paths("zcode", &paths).or_else(|| {
        zcode_desktop_cli_candidates()
            .into_iter()
            .find(|candidate| candidate.is_file())
    })
}

/// Env the ZCode adapter needs to drive the desktop app's embedded CLI.
///
/// The bundled `zcode.cjs` only boots its provider layer when
/// `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` points at the app's runtime builtin
/// table; without it the backend process dies ("backend dead") and every ACP
/// call fails. Turns additionally require a backend that implements
/// `workspace/updateProviderRegistry` (adapter 0.42 pushes it to register the
/// user's config.json providers; desktop 3.12.3's bundle dropped the method,
/// so turns fail `provider_not_configured`). The desktop app keeps
/// per-release CLI bundles in its remote-assets cache — prefer the newest
/// bundle that still supports the registry push over the app's built-in copy.
/// User-set env in the registered agent always wins.
pub fn zcode_runtime_env() -> Vec<(String, String)> {
    // Windows has no guaranteed `HOME`; the desktop app uses USERPROFILE there.
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from);
    let Some(home) = home else {
        return Vec::new();
    };
    let mut env = Vec::new();

    // Newest runtime builtin provider table written by the desktop app.
    let runtime_root = home.join(".zcode/v2/runtime/provider");
    let mut builtin_candidates = Vec::new();
    if let Ok(plats) = std::fs::read_dir(&runtime_root) {
        for plat in plats.flatten() {
            if let Ok(versions) = std::fs::read_dir(plat.path()) {
                for version in versions.flatten() {
                    if let Ok(endpoints) = std::fs::read_dir(version.path()) {
                        for endpoint in endpoints.flatten() {
                            let candidate = endpoint.path().join("zcode-builtin.json");
                            if candidate.is_file() {
                                builtin_candidates.push(candidate);
                            }
                        }
                    }
                }
            }
        }
    }
    builtin_candidates.sort_by_key(|path| {
        std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .unwrap_or(std::time::UNIX_EPOCH)
    });
    if let Some(builtin) = builtin_candidates.last() {
        env.push((
            "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE".to_string(),
            builtin.display().to_string(),
        ));
        // Both vars together make the CLI use the injected builtin table
        // verbatim. With the builtin var alone, the CLI re-syncs it into a
        // version-keyed runtime copy, rewires configRevision there and
        // silently voids the adapter's account-config push — every account
        // model then fails "Provider Registry 中不存在 Model" (zcode-acp
        // #202, fixed in 0.42.4 whose own injection mirrors this pair).
        let personal = home.join(".zcode/v2/provider_config.json");
        if personal.is_file() {
            env.push((
                "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE".to_string(),
                personal.display().to_string(),
            ));
        }
    }

    // Do not gate this on a legacy RPC name. Recent ZCode app-server builds
    // removed `workspace/updateProviderRegistry`; rejecting them left the ACP
    // adapter to start without its backend and close the initialize transport.
    if let Some(cli) = zcode_desktop_cli_candidates()
        .into_iter()
        .find(|candidate| candidate.is_file())
    {
        env.push(("ZCODE_BIN".to_string(), cli.display().to_string()));
        // The adapter's Node resolution relies on Unix `which` and falls back
        // to executing the `.cjs` directly — not a valid Windows entrypoint.
        // Hand it an explicit runtime when we can resolve one.
        if cfg!(target_os = "windows") {
            if let Some(node) = agentero_core::process::discover::resolve_command("node") {
                env.push(("ZCODE_NODE".to_string(), node.display().to_string()));
            }
        }
    }
    env
}

/// The config root (`DSH_HOME`) a Dsh process launched with `env` in `cwd`
/// uses, resolved the way the CLI itself resolves it: an explicit root wins
/// (`~` expanded, a relative root resolved against the process cwd), otherwise
/// the released default `~/.dsh`.
///
/// Those are the harness's own rules, taken from the one resolver every `dsh`
/// surface boots through (`resolveDshHome` in `@deepseek-ai/dsh-home-paths`):
/// a configured path, then `$DSH_HOME`, then `~/.dsh`; a blank or
/// whitespace-only override counts as unset; `~`, `~/` and `~\` expand while
/// any other leading `~` stays literal; the result is resolved against the
/// process cwd. The configured path is an in-process argument with no launcher
/// flag behind it (`dsh --help` offers `--profile`, `--patch` and no home), so
/// the environment is the only root a caller can choose from outside.
///
/// One owner for both sides of a Dsh session: the launch pins the result into
/// the child environment (`acp/client.rs`), so neither a GUI-launched app's
/// environment nor a second CLI installation can pick another root, and
/// session loading resolves the same root here (`session/history.rs`) before
/// handing it to the local history reader (`session/dsh_history.rs`), which
/// reads under exactly the root the agent wrote to (#1429).
///
/// What one root shares is what the harness keeps at the root itself:
/// `.credentials.yaml`, the home patch `cordis.patch.yml` that applies over
/// every profile, and the session store the history reader follows. Per-profile
/// configuration stays separate by design — the Settings UI writes a provider
/// or model edit to `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, and
/// `--profile acp` boots `profiles/acp` while the desktop app boots
/// `profiles/desktop` — so a model configured in the desktop app is not visible
/// here until it is written to a layer both profiles read.
pub(crate) fn dsh_home(
    env: &std::collections::HashMap<String, String>,
    cwd: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let user_home = env
        .get(home_key)
        .filter(|value| !value.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(dirs::home_dir)
        .ok_or("Dsh: cannot locate the user home")?;
    let root = match env.get("DSH_HOME").filter(|s| !s.trim().is_empty()) {
        Some(value) if value == "~" => user_home,
        Some(value) if value.starts_with("~/") || value.starts_with("~\\") => {
            user_home.join(&value[2..])
        }
        Some(value) => std::path::PathBuf::from(value),
        None => user_home.join(".dsh"),
    };
    Ok(if root.is_absolute() {
        root
    } else {
        cwd.join(root)
    })
}

/// The patch file `dsh --profile acp` reads its models and providers from; the
/// desktop app writes its own profile beside it (#1429). A relative `DSH_HOME`
/// resolves against the scratch directory the settings probe runs in.
pub fn dsh_acp_patch_path(
    env: &std::collections::HashMap<String, String>,
) -> Result<std::path::PathBuf, String> {
    let cwd = agentero_core::paths::agent_scratch_dir().map_err(|error| error.to_string())?;
    Ok(dsh_home(env, &cwd)?
        .join("profiles")
        .join("acp")
        .join("cordis.patch.yml"))
}

pub fn builtin_templates() -> Vec<AgentTemplateInfo> {
    vec![
        AgentTemplateInfo {
            id: AgentTemplate::Pi.as_str().to_string(),
            name: "Pi".to_string(),
            description:
                "Pi coding agent via the community ACP adapter (`pi-acp` spawns `pi --mode rpc`)."
                    .to_string(),
            // ACP entrypoint is the adapter; "installed" badge uses the host pi CLI.
            command: "pi-acp".to_string(),
            args: vec![],
            detect_command: Some("pi".to_string()),
            install_hint: format!(
                "{PI_HOST_INSTALL_COMMAND} + {PI_ACP_INSTALL_COMMAND}  ·  needs Node 22+  ·  https://pi.dev"
            ),
            install_command: Some(PI_ACP_INSTALL_COMMAND.to_string()),
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::Opencode.as_str().to_string(),
            name: "OpenCode".to_string(),
            description: "Multi-provider coding agent with native ACP (`opencode acp`). Enables the question tool via OPENCODE_ENABLE_QUESTION_TOOL."
                .to_string(),
            command: "opencode".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("opencode".to_string()),
            install_hint: (if cfg!(windows) {
                "npm i -g @opencode/cli  ·  https://opencode.ai/v2"
            } else {
                "brew install anomalyco/tap/opencode-v2  ·  https://opencode.ai/v2"
            })
            .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::ClaudeAcp.as_str().to_string(),
            name: "Claude".to_string(),
            description: "Claude Code via official ACP adapter (`claude-agent-acp`).".to_string(),
            // ACP entrypoint is the adapter; "installed" badge uses host Claude Code.
            command: "claude-agent-acp".to_string(),
            args: vec![],
            detect_command: Some("claude".to_string()),
            install_hint: format!(
                "{CLAUDE_ACP_INSTALL_COMMAND}  (needs Claude Code auth)"
            ),
            install_command: Some(CLAUDE_ACP_INSTALL_COMMAND.to_string()),
            login_command: Some("claude auth login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::CodexAcp.as_str().to_string(),
            name: "Codex".to_string(),
            description: "OpenAI Codex via ACP adapter (`codex-acp`).".to_string(),
            command: "codex-acp".to_string(),
            args: vec![],
            detect_command: Some("codex".to_string()),
            install_hint: format!(
                "{CODEX_ACP_INSTALL_COMMAND}  ·  needs Codex CLI auth"
            ),
            install_command: Some(CODEX_ACP_INSTALL_COMMAND.to_string()),
            login_command: Some("codex login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::CursorAgent.as_str().to_string(),
            name: "Cursor".to_string(),
            description:
                "Cursor Agent CLI with native ACP (`cursor-agent acp`). Reuses the local Cursor login."
                    .to_string(),
            command: "cursor-agent".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("cursor-agent".to_string()),
            install_hint: if cfg!(windows) {
                "irm 'https://cursor.com/install?win32=true' | iex  ·  then `cursor-agent login`  ·  https://cursor.com/docs/cli"
            } else {
                "curl https://cursor.com/install -fsS | bash  ·  then `cursor-agent login`  ·  https://cursor.com/docs/cli"
            }
            .to_string(),
            install_command: None,
            login_command: Some("cursor-agent login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::AntigravityAcp.as_str().to_string(),
            name: "Antigravity".to_string(),
            description: "Google Antigravity with native ACP (`agy acp`).".to_string(),
            command: "agy".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("agy".to_string()),
            install_hint: if cfg!(windows) {
                "irm https://antigravity.google/cli/install.ps1 | iex  ·  then `agy acp --login`  ·  https://antigravity.google/docs/install"
            } else {
                "curl -fsSL https://antigravity.google/cli/install.sh | bash  ·  then `agy acp --login`  ·  https://antigravity.google/docs/install"
            }
            .to_string(),
            install_command: None,
            login_command: Some("agy acp --login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::Hermes.as_str().to_string(),
            name: "Hermes Agent".to_string(),
            description: "Hermes Agent with native ACP (`hermes acp`).".to_string(),
            command: "hermes".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("hermes".to_string()),
            install_hint:
                "Install Hermes Agent, then run `hermes acp`  ·  https://github.com/NousResearch/hermes-agent"
                    .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::QoderCli.as_str().to_string(),
            name: "Qoder CLI".to_string(),
            description: "Qoder CLI with native ACP (`qodercli --acp`).".to_string(),
            command: "qodercli".to_string(),
            args: vec!["--acp".to_string()],
            detect_command: Some("qodercli".to_string()),
            install_hint:
                "Official installer (https://qoder.com/install) or npm: \
                 `npm i -g @qoder-ai/qodercli`  ·  then `qodercli login`  ·  \
                 https://docs.qoder.com/cli/installation"
                    .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::QoderCn.as_str().to_string(),
            name: "Qoder CN".to_string(),
            description: "Qoder CN CLI with native ACP (`qodercn --acp`).".to_string(),
            command: "qodercn".to_string(),
            args: vec!["--acp".to_string()],
            detect_command: Some("qodercn".to_string()),
            install_hint:
                "Official installer (https://static.qoder.com.cn/qoder-cli-cn/install.sh) or npm: \
                 `npm i -g @qodercn-ai/qoderclicn`  ·  then `qodercn login`  ·  \
                 https://docs.qoder.cn/cli/installation"
                    .to_string(),
            install_command: None,
            login_command: Some("qodercn login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::GrokBuild.as_str().to_string(),
            name: "Grok Build".to_string(),
            description: "xAI Grok Build with native ACP (`grok agent stdio`).".to_string(),
            // Detect the real `grok` CLI, not `npx`: a bare `npx` probe is true on
            // any machine with Node, which hid the Install button and let the
            // Settings auto-probe spawn (and silently npm-download) the agent.
            command: "grok".to_string(),
            args: vec!["agent".to_string(), "stdio".to_string()],
            detect_command: Some("grok".to_string()),
            install_hint:
                "Official installer (https://x.ai/cli/install.sh) or npm: \
                 `npm i -g @xai-official/grok`  ·  https://zed.dev/acp/agent/grok-build"
                    .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::Dsh.as_str().to_string(),
            name: "Dsh".to_string(),
            description:
                "DeepSeek Harness with native ACP (`dsh --profile acp`, built-in profile)."
                    .to_string(),
            // ACP is a built-in profile of the umbrella CLI (0.1.2+); the
            // profile auto-initializes on first boot and reads credentials
            // through the official CLI's layered env (~/.dsh/.env).
            command: "dsh".to_string(),
            args: vec!["--profile".to_string(), "acp".to_string()],
            detect_command: Some("dsh".to_string()),
            install_hint: format!(
                "{DSH_INSTALL_COMMAND}  ·  needs Node 22.19+ / 24.2+ and DEEPSEEK_API_KEY in ~/.dsh/.env \
                 (or the launch environment)  ·  https://github.com/deepseek-ai/deepseek-harness"
            ),
            install_command: Some(DSH_INSTALL_COMMAND.to_string()),
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::KimiCode.as_str().to_string(),
            name: "Kimi Code".to_string(),
            description:
                "Moonshot Kimi Code CLI with native ACP (`kimi acp`). Log in once with `kimi` + `/login` (OAuth or Moonshot API key)."
                    .to_string(),
            command: "kimi".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("kimi".to_string()),
            install_hint:
                "Official script (no Node required) or npm: `npm i -g @moonshot-ai/kimi-code` \
                 (needs Node 22.19+). First launch: `kimi` → `/login`  ·  \
                 https://moonshotai.github.io/kimi-code/en/"
                    .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::Zcode.as_str().to_string(),
            name: "ZCode".to_string(),
            description:
                "ZCode (GLM) via the zcode-acp-server adapter bridging `zcode app-server --stdio`. \
                 Reuses the ZCode desktop app login in ~/.zcode; the adapter auto-discovers the \
                 app-bundled CLI (or set ZCODE_BIN)."
                    .to_string(),
            // ACP entrypoint is the adapter. Catalog discovery separately
            // checks the desktop app's bundled `zcode.cjs` as its host layer.
            // zcode-acp-server 0.47+ opens its interactive TUI when invoked
            // without a subcommand. ACP uses the explicit stdio bridge.
            command: "zcode-acp-server".to_string(),
            args: vec!["server".to_string()],
            detect_command: Some("zcode-acp-server".to_string()),
            install_hint: format!(
                "{ZCODE_ACP_INSTALL_COMMAND}  (needs Node 22+ and a logged-in ZCode App)  ·  \
                 https://github.com/william0wang/zcode-acp"
            ),
            install_command: Some(ZCODE_ACP_INSTALL_COMMAND.to_string()),
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::MinimaxCode.as_str().to_string(),
            name: "MiniMax Code".to_string(),
            description:
                "MiniMax Code CLI with native ACP (`mcode acp`). Log in once with `mcode login`."
                    .to_string(),
            command: "mcode".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("mcode".to_string()),
            install_hint: format!(
                "{MINIMAX_CODE_INSTALL_COMMAND}  ·  needs Node 22.19+ (or 24+)  ·  \
                 https://agent.minimax.io/docs/cli/quick-start"
            ),
            install_command: Some(MINIMAX_CODE_INSTALL_COMMAND.to_string()),
            login_command: Some("mcode login".to_string()),
        },
        AgentTemplateInfo {
            id: AgentTemplate::MimoCode.as_str().to_string(),
            name: "MiMo Code".to_string(),
            description:
                "Xiaomi MiMo Code CLI (an OpenCode fork) with native ACP (`mimo acp`). \
                 Log in once via `mimo providers` (opencode auth login flow)."
                    .to_string(),
            command: "mimo".to_string(),
            args: vec!["acp".to_string()],
            detect_command: Some("mimo".to_string()),
            install_hint: format!(
                "{MIMO_CODE_INSTALL_COMMAND}  (needs Node 22+)  ·  https://mimo.xiaomi.com"
            ),
            install_command: Some(MIMO_CODE_INSTALL_COMMAND.to_string()),
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::Codebuddy.as_str().to_string(),
            name: "CodeBuddy".to_string(),
            description:
                "Tencent CodeBuddy Code CLI with native ACP (`codebuddy --acp`). \
                 First launch picks the Chinese / international / enterprise login site."
                    .to_string(),
            command: "codebuddy".to_string(),
            args: vec!["--acp".to_string()],
            detect_command: Some("codebuddy".to_string()),
            install_hint:
                "Official installer (https://copilot.tencent.com/cli/install.sh) or npm: \
                 `npm i -g @tencent-ai/codebuddy-code`  ·  then run `codebuddy` to log in  ·  \
                 https://www.codebuddy.ai/docs/cli/acp"
                    .to_string(),
            install_command: None,
            login_command: None,
        },
        AgentTemplateInfo {
            id: AgentTemplate::Custom.as_str().to_string(),
            name: "Custom".to_string(),
            description: "Any ACP-compatible command + args.".to_string(),
            command: String::new(),
            args: vec![],
            detect_command: None,
            install_hint: "Provide command and args for your local ACP agent.".to_string(),
            install_command: None,
            login_command: None,
        },
    ]
}

/// Built-in catalog shown in Settings (excludes free-form custom).
pub fn catalog_templates() -> Vec<AgentTemplateInfo> {
    builtin_templates()
        .into_iter()
        .filter(|t| t.id != "custom")
        .collect()
}

pub fn template_from_id(id: &str) -> AgentTemplate {
    match id {
        "opencode" => AgentTemplate::Opencode,
        "openclaw" => AgentTemplate::Custom,
        "hermes" => AgentTemplate::Hermes,
        "claude-acp" => AgentTemplate::ClaudeAcp,
        "codex-acp" => AgentTemplate::CodexAcp,
        "cursor-agent" => AgentTemplate::CursorAgent,
        "antigravity-acp" => AgentTemplate::AntigravityAcp,
        "qodercli" => AgentTemplate::QoderCli,
        "qoder-cn" => AgentTemplate::QoderCn,
        "grok-build" => AgentTemplate::GrokBuild,
        "pi" => AgentTemplate::Pi,
        "dsh" => AgentTemplate::Dsh,
        "kimi-code" => AgentTemplate::KimiCode,
        "zcode" => AgentTemplate::Zcode,
        "minimax-code" => AgentTemplate::MinimaxCode,
        "mimo-code" => AgentTemplate::MimoCode,
        "codebuddy" => AgentTemplate::Codebuddy,
        _ => AgentTemplate::Custom,
    }
}

pub fn template_info(id: &str) -> Option<AgentTemplateInfo> {
    builtin_templates().into_iter().find(|t| t.id == id)
}

/// Host CLI whose login state an ACP adapter can initialize without.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostCli {
    Codex,
    Claude,
}

/// Per-template behavior policy: the declared home of every "this template
/// needs X" special case. Adding or changing an agent means editing this one
/// table, not hunting `matches!` sites across launch, warm, run, probe and
/// history.
#[derive(Debug, Clone, Copy, Default)]
pub struct AgentPolicy {
    /// Windows: the process must start in the Vault, so the launch gets the
    /// `cmd /D /C cd /d …` wrapper (`acp/launch.rs`). ACP stdio has no cwd
    /// field. Pi and Custom historically needed it; Zcode's `server` mode
    /// indexes `.agents/skills` from the process cwd, so a direct spawn never
    /// sees the Vault. Everything else stays a direct child: wrapping changes
    /// quoting, `cd /d` rejects UNC, and the SDK only kills the direct child.
    pub windows_cwd: bool,
    /// Windows: the command is an npm shim that must be resolved to
    /// `node <entry.js>` (`registry::dsh::npm_launch`) before spawning.
    pub windows_npm_shim: bool,
    /// Inject the Zcode runtime provider table into the launch env (skipping
    /// keys the user set explicitly).
    pub zcode_runtime_env: bool,
    /// Pin the resolved config root (`DSH_HOME`) into the launch env so the
    /// agent, the desktop app and the local history reader share one root
    /// instead of each `dsh` installation deriving its own default.
    pub dsh_home_env: bool,
    /// Send `session/new` as an untyped message: Hermes, Opencode and MimoCode
    /// still put the model catalog in legacy top-level `models` fields that
    /// the strict v1 schema drops; Custom keeps the path for unregistered
    /// agents cut from the same cloth.
    pub legacy_session_new_models: bool,
    /// Drop the pi CLI startup banner forwarded as the first agent message
    /// right after `session/new` (`is_pi_startup_banner`).
    pub drop_startup_banner: bool,
    /// Drop Codex's legacy instruction-budget advisory chunk and surface it
    /// as a status notice instead (`should_drop_codex_instruction_warning`).
    pub drop_instruction_warning: bool,
    /// Probe this host CLI's login state after `initialize`: ACP adapters
    /// initialize fine without host-CLI auth, so OAuth-gated templates get an
    /// explicit login check of their own (probe.rs).
    pub auth_probe: Option<HostCli>,
    /// `session/load` is not implemented; the transcript lives in a local
    /// durable log recovered by `session/dsh_history` (history.rs).
    pub local_durable_history: bool,
    /// Dsh (`dsh --profile acp`) defaults to `["deepseek-official","deepseek-v4-flash"]`
    /// even when `DEEPSEEK_API_KEY` is unset. Prefer `deepseek-account` models when
    /// signed in, and omit unconfigured API placeholders from the catalog.
    pub dsh_account_model_fallback: bool,
}

/// The per-template policy table.
pub fn agent_policy(template: &AgentTemplate) -> AgentPolicy {
    use AgentTemplate::*;
    match template {
        Pi => AgentPolicy {
            windows_cwd: true,
            drop_startup_banner: true,
            ..AgentPolicy::default()
        },
        Custom => AgentPolicy {
            windows_cwd: true,
            legacy_session_new_models: true,
            ..AgentPolicy::default()
        },
        Zcode => AgentPolicy {
            windows_cwd: true,
            zcode_runtime_env: true,
            ..AgentPolicy::default()
        },
        Dsh => AgentPolicy {
            windows_npm_shim: true,
            dsh_home_env: true,
            local_durable_history: true,
            dsh_account_model_fallback: true,
            ..AgentPolicy::default()
        },
        Hermes | Opencode | MimoCode => AgentPolicy {
            legacy_session_new_models: true,
            ..AgentPolicy::default()
        },
        CodexAcp => AgentPolicy {
            drop_instruction_warning: true,
            auth_probe: Some(HostCli::Codex),
            ..AgentPolicy::default()
        },
        ClaudeAcp => AgentPolicy {
            auth_probe: Some(HostCli::Claude),
            ..AgentPolicy::default()
        },
        _ => AgentPolicy::default(),
    }
}

/// Interactive host CLI for a template, when the Agent ships one.
///
/// Usually the same binary as `detect_command`, but some agents differ
/// (Antigravity's `agy`) or need launch arguments (Dsh's `--profile tui`), and
/// some have no user-facing CLI at all (ZCode's only entrypoint is the ACP
/// adapter). `None` hides the Settings "open in terminal" action for that row.
pub fn interactive_cli(info: &AgentTemplateInfo) -> Option<String> {
    if info.id == AgentTemplate::Zcode.as_str() {
        return None;
    }
    if info.id == AgentTemplate::Dsh.as_str() {
        // `dsh` requires an explicit profile; `tui` is the shipped interactive
        // one (`acp` is the stdio server Agentero itself boots).
        return Some("dsh --profile tui".to_string());
    }
    info.detect_command
        .as_deref()
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::{dsh_home, zcode_host_path, zcode_system_drive_cli_candidates};
    use std::collections::HashMap;

    #[test]
    fn dsh_home_respects_agent_override_and_node_tilde_and_relative_rules() {
        let dir = tempfile::tempdir().unwrap();
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let mut env = HashMap::from([(key.to_string(), dir.path().display().to_string())]);
        assert_eq!(dsh_home(&env, dir.path()).unwrap(), dir.path().join(".dsh"));
        env.insert("DSH_HOME".into(), "~/other".into());
        assert_eq!(
            dsh_home(&env, dir.path()).unwrap(),
            dir.path().join("other")
        );
        env.insert("DSH_HOME".into(), "relative".into());
        assert_eq!(
            dsh_home(&env, dir.path()).unwrap(),
            dir.path().join("relative")
        );
    }

    /// The upstream resolver's remaining rules, case for case with
    /// `packages/util/home-paths/tests/home-paths.spec.ts`: a blank override is
    /// unset rather than the working directory, `~` and `~\` expand, and a
    /// leading `~` that names another user stays literal.
    #[test]
    fn dsh_home_matches_upstream_on_blank_overrides_and_tilde_spellings() {
        let dir = tempfile::tempdir().unwrap();
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let mut env = HashMap::from([(key.to_string(), dir.path().display().to_string())]);
        for blank in ["", "   "] {
            env.insert("DSH_HOME".into(), blank.into());
            assert_eq!(dsh_home(&env, dir.path()).unwrap(), dir.path().join(".dsh"));
        }
        env.insert("DSH_HOME".into(), "~".into());
        assert_eq!(dsh_home(&env, dir.path()).unwrap(), dir.path());
        env.insert("DSH_HOME".into(), "~\\other".into());
        assert_eq!(
            dsh_home(&env, dir.path()).unwrap(),
            dir.path().join("other")
        );
        env.insert("DSH_HOME".into(), "~other/dsh".into());
        assert_eq!(
            dsh_home(&env, dir.path()).unwrap(),
            dir.path().join("~other/dsh")
        );
    }

    #[test]
    fn zcode_host_uses_explicit_zcode_bin() {
        let temp = tempfile::NamedTempFile::new().unwrap();
        let environment =
            HashMap::from([("ZCODE_BIN".to_string(), temp.path().display().to_string())]);
        assert_eq!(zcode_host_path(&environment).as_deref(), Some(temp.path()));
    }

    #[test]
    fn zcode_custom_system_drive_candidate_uses_fixed_suffix() {
        let temp = tempfile::tempdir().unwrap();
        let cli = temp.path().join("Sofware/ZCode/resources/glm/zcode.cjs");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, "").unwrap();
        assert!(zcode_system_drive_cli_candidates(temp.path().to_path_buf()).contains(&cli));
    }
}
