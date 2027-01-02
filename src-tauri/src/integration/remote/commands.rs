//! Tauri commands for remote vaults over SSH/SFTP.
//!
//! Async commands return `Result<T, CommandError>` so `State` borrows are valid
//! (same pattern as `agent_probe`).

use crate::core::command_util::try_session;
use crate::core::error::{AppError, CommandError};
use crate::core::fs::{FsDirEntry, WriteOpts};
use crate::core::log_util::{trunc, OpTimer};
use crate::features::paper::catalog::commands::{emit_catalog_changed, CatalogChangeKind};
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::features::paper::catalog::service;
use crate::features::paper::identity::is_paper_marker_file;
use crate::features::vault::CreateVaultResult;
use crate::integration::remote::{
    ensure_remote_vault_skills, RemoteRegistry, RemoteSession, RemoteSessionInfo,
};
use serde::Deserialize;
use serde::Serialize;
use std::sync::Arc;
use tauri::{Manager, State};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConnectArgs {
    /// SSH host or config alias. Use `__local_sim__` with an absolute local path for tests.
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    pub remote_path: String,
    /// Optional port; empty falls back to `~/.ssh/config`.
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

#[tauri::command]
pub async fn remote_connect(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<RemoteRegistry>>,
    connector: State<'_, Arc<crate::integration::connector::ConnectorController>>,
    args: RemoteConnectArgs,
) -> Result<RemoteSessionInfo, CommandError> {
    let op = OpTimer::start_with(
        "remote_connect",
        format!(
            "host={} path={}",
            trunc(&args.host, 80),
            trunc(&args.remote_path, 120)
        ),
    );
    match registry
        .connect_with_options(
            &args.host,
            args.user.as_deref(),
            &args.remote_path,
            crate::integration::remote::SshOptions::new(
                args.port,
                args.identity_file.clone(),
                args.proxy_jump.clone(),
            ),
        )
        .await
    {
        Ok(info) => {
            // Bind Zotero Connector save target on Host (do not rely only on frontend).
            connector.set_target(Some(info.vault_handle.clone()), None, window.label());
            log::info!(
                target: "agentero::op",
                "connector vault bound to {}",
                trunc(&info.vault_handle, 80)
            );
            op.finish_ok();
            Ok(info)
        }
        Err(e) => {
            op.finish_err(&e);
            Err(CommandError::from(e))
        }
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbeArgs {
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

/// Environment and tools available on an SSH host.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbeResult {
    pub home: String,
    pub os: String,
    pub arch: String,
    pub agentero: Option<String>,
    pub agentero_version: Option<String>,
    pub opencode: Option<String>,
    pub opencode_version: Option<String>,
    pub git_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBrowseArgs {
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    /// Absolute remote directory to list. Empty means the remote home.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBrowseEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBrowseResult {
    pub path: String,
    pub parent: Option<String>,
    pub dirs: Vec<RemoteBrowseEntry>,
    /// The listed directory itself carries a `.git` / `.agentero` marker.
    pub is_git_repo: bool,
    pub is_vault: bool,
}

/// One SSH exec with a quiet, non-interactive shell and a PATH that includes
/// the usual user install roots (nvm / linuxbrew / ~/.local/bin).
async fn run_ssh_script(
    destination: &str,
    options: &crate::integration::remote::SshOptions,
    script: &str,
) -> Result<String, AppError> {
    let spec = crate::core::process::ProcessSpec::new("ssh")
        .args(options.ssh_args())
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=15",
            destination,
            script,
        ])
        .timeout(std::time::Duration::from_secs(30));
    let output = spec.run_output_async().await.map_err(|e| match e {
        crate::core::process::ProcessError::TimedOut { .. } => {
            AppError::message(format!("ssh probe timeout: {destination}"))
        }
        other => AppError::message(format!("ssh probe {destination}: {other}")),
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() && stdout.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(AppError::message(if stderr.is_empty() {
            format!("ssh {destination} failed ({})", output.status)
        } else {
            stderr
        }));
    }
    Ok(stdout)
}

/// Detect the remote OS, CLI/agent runtimes and the login home.
#[tauri::command]
pub async fn remote_probe(args: RemoteProbeArgs) -> Result<RemoteProbeResult, CommandError> {
    let destination = crate::integration::remote::session::format_ssh_destination(
        &args.host,
        args.user.as_deref(),
    );
    let script = r#"
for _d in "$HOME/.nvm"/versions/node/*/bin /home/linuxbrew/.linuxbrew/bin /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  [ -d "$_d" ] && PATH="$_d:$PATH"
done
export PATH
printf 'home=%s
' "$HOME"
printf 'os=%s
' "$(uname -s 2>/dev/null)"
printf 'arch=%s
' "$(uname -m 2>/dev/null)"
printf 'agentero=%s
' "$(command -v agentero 2>/dev/null || command -v agentero-cli 2>/dev/null)"
printf 'agenteroVersion=%s
' "$( (agentero --version 2>/dev/null || agentero-cli --version 2>/dev/null) | head -1)"
printf 'opencode=%s
' "$(command -v opencode 2>/dev/null)"
printf 'opencodeVersion=%s
' "$(opencode --version 2>/dev/null | head -1)"
printf 'gitVersion=%s
' "$(git --version 2>/dev/null)"
"#;
    // The remote login shell may be zsh, which aborts on an unmatched nvm glob.
    let probe = format!("sh -c {}", super::agent_exec::shell_quote(script));
    let options = crate::integration::remote::SshOptions::new(
        args.port,
        args.identity_file.clone(),
        args.proxy_jump.clone(),
    );
    let output = match run_ssh_script(&destination, &options, &probe).await {
        Ok(output) => output,
        Err(e) => return Err(CommandError::from(e)),
    };
    let mut fields = std::collections::HashMap::new();
    for line in output.lines() {
        if let Some((key, value)) = line.split_once('=') {
            fields.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    let field = |key: &str| fields.get(key).filter(|v| !v.is_empty()).cloned();
    Ok(RemoteProbeResult {
        home: field("home").unwrap_or_else(|| "~".into()),
        os: field("os").unwrap_or_default(),
        arch: field("arch").unwrap_or_default(),
        agentero: field("agentero"),
        agentero_version: field("agenteroVersion"),
        opencode: field("opencode"),
        opencode_version: field("opencodeVersion"),
        git_version: field("gitVersion"),
    })
}

/// List the sub-directories of one remote folder for the work-directory picker.
#[tauri::command]
pub async fn remote_browse(args: RemoteBrowseArgs) -> Result<RemoteBrowseResult, CommandError> {
    #[cfg(not(unix))]
    {
        let _ = args;
        Err(CommandError::from(AppError::message(
            "Remote folders are not supported on Windows yet",
        )))
    }
    #[cfg(unix)]
    {
        use crate::core::fs::VaultFs;
        use crate::integration::remote::sftp_fs::SftpFs;

        let destination = crate::integration::remote::session::format_ssh_destination(
            &args.host,
            args.user.as_deref(),
        );
        let path = args
            .path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .unwrap_or("/");
        let options = crate::integration::remote::SshOptions::new(
            args.port,
            args.identity_file.clone(),
            args.proxy_jump.clone(),
        );
        let fs = match SftpFs::connect_with(&destination, path, &options).await {
            Ok(fs) => fs,
            Err(e) => return Err(CommandError::from(e)),
        };
        let entries = match fs.list("").await {
            Ok(entries) => entries,
            Err(e) => return Err(CommandError::from(e)),
        };
        let is_git_repo = entries.iter().any(|entry| entry.name == ".git");
        let is_vault = entries.iter().any(|entry| entry.name == ".agentero");
        let mut dirs: Vec<RemoteBrowseEntry> = entries
            .iter()
            .filter(|entry| entry.is_dir)
            .map(|entry| RemoteBrowseEntry {
                name: entry.name.clone(),
                path: crate::core::fs::join_remote(path, &entry.name)
                    .unwrap_or_else(|_| format!("{}/{}", path.trim_end_matches('/'), entry.name)),
            })
            .collect();
        dirs.sort_by_key(|a| a.name.to_lowercase());
        let parent = if path == "/" || path.is_empty() {
            None
        } else {
            std::path::Path::new(path)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .filter(|p| !p.is_empty())
        };
        Ok(RemoteBrowseResult {
            path: path.to_string(),
            parent,
            dirs,
            is_git_repo,
            is_vault,
        })
    }
}

// Maps a server-reported os/arch pair to the remote runtime's Rust target
// triple; no caller is wired yet (kept for the remote runtime download path).
#[allow(dead_code)]
fn remote_triple(os: &str, arch: &str) -> Option<&'static str> {
    match (
        os.to_ascii_lowercase().as_str(),
        arch.to_ascii_lowercase().as_str(),
    ) {
        ("darwin", "arm64") | ("darwin", "aarch64") => Some("aarch64-apple-darwin"),
        ("darwin", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "x86_64") | ("linux", "amd64") => Some("x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") | ("linux", "arm64") => Some("aarch64-unknown-linux-gnu"),
        _ => None,
    }
}

/// Install the same-version CLI on a remote host: reuse the bundled binary for
/// the same platform, otherwise download the matching Release asset, then put
/// it on `~/.local/bin/agentero` over SFTP.
#[tauri::command]
pub async fn remote_install_cli(
    app: tauri::AppHandle,
    args: RemoteProbeArgs,
) -> Result<String, CommandError> {
    #[cfg(not(unix))]
    {
        let _ = app;
        let _ = args;
        Err(CommandError::from(AppError::message(
            "Remote install is not supported on Windows yet",
        )))
    }
    #[cfg(unix)]
    {
        use crate::core::fs::{VaultFs, WriteOpts};
        use crate::integration::remote::sftp_fs::SftpFs;

        let destination = crate::integration::remote::session::format_ssh_destination(
            &args.host,
            args.user.as_deref(),
        );
        let script = r#"
printf 'home=%s
' "$HOME"
printf 'os=%s
' "$(uname -s 2>/dev/null)"
printf 'arch=%s
' "$(uname -m 2>/dev/null)"
"#;
        let options = crate::integration::remote::SshOptions::new(
            args.port,
            args.identity_file.clone(),
            args.proxy_jump.clone(),
        );
        let output = match run_ssh_script(&destination, &options, script).await {
            Ok(output) => output,
            Err(e) => return Err(CommandError::from(e)),
        };
        let mut home = String::new();
        let mut os = String::new();
        let mut arch = String::new();
        for line in output.lines() {
            match line.split_once('=') {
                Some(("home", value)) => home = value.trim().to_string(),
                Some(("os", value)) => os = value.trim().to_string(),
                Some(("arch", value)) => arch = value.trim().to_string(),
                _ => {}
            }
        }
        let Some(triple) = remote_triple(&os, &arch) else {
            return Err(CommandError::from(AppError::message(format!(
                "unsupported remote platform: {os} {arch}"
            ))));
        };
        let version = app.package_info().version.to_string();
        let local_binary = if Some(triple)
            == crate::features::agent::install::download::host_triple()
        {
            crate::features::agent::install::shipped_cli(app.path().resource_dir().ok().as_deref())
                .or_else(|| {
                    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("sidecars")
                        .join(format!("agentero-cli-{triple}"));
                    path.is_file().then_some(path)
                })
        } else {
            None
        };
        let binary = match local_binary {
            Some(path) => match std::fs::read(&path) {
                Ok(bytes) => bytes,
                Err(e) => {
                    return Err(CommandError::from(AppError::message(format!(
                        "read bundled CLI: {e}"
                    ))))
                }
            },
            None => {
                let temp = std::env::temp_dir()
                    .join(format!("agentero-cli-remote-{}", uuid::Uuid::new_v4()));
                if let Err(e) = crate::features::agent::install::download::download_and_extract_for(
                    &version, triple, &temp,
                )
                .await
                {
                    return Err(CommandError::from(e));
                }
                let bytes = std::fs::read(&temp).unwrap_or_default();
                let _ = std::fs::remove_file(&temp);
                bytes
            }
        };
        let fs = match SftpFs::connect_with(&destination, &home, &options).await {
            Ok(fs) => fs,
            Err(e) => return Err(CommandError::from(e)),
        };
        if let Err(e) = fs
            .write(
                ".local/bin/agentero",
                &binary,
                WriteOpts {
                    create_parents: true,
                },
            )
            .await
        {
            return Err(CommandError::from(e));
        }
        match run_ssh_script(
            &destination,
            &options,
            "chmod +x \"$HOME/.local/bin/agentero\" && \"$HOME/.local/bin/agentero\" --version",
        )
        .await
        {
            Ok(output) => Ok(output.lines().next().unwrap_or("").to_string()),
            Err(e) => Err(CommandError::from(e)),
        }
    }
}

/// Host entries from `~/.ssh/config` for the connect dialog's suggestions (#339).
#[tauri::command]
pub async fn remote_ssh_config_hosts(
) -> Result<Vec<crate::integration::remote::ssh_config::SshConfigHost>, CommandError> {
    Ok(crate::integration::remote::ssh_config::ssh_config_hosts())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionArgs {
    pub session_id: String,
    #[serde(default)]
    pub locale: Option<String>,
}

#[tauri::command]
pub async fn remote_disconnect(
    registry: State<'_, Arc<RemoteRegistry>>,
    connector: State<'_, Arc<crate::integration::connector::ConnectorController>>,
    args: RemoteSessionArgs,
) -> Result<(), CommandError> {
    let op = OpTimer::start_with(
        "remote_disconnect",
        format!("session={}", trunc(&args.session_id, 40)),
    );
    let handle = format!("remote:{}", args.session_id.trim());
    match registry.disconnect(&args.session_id).await {
        Ok(()) => {
            connector.clear_target_if_bound(&handle);
            op.finish_ok();
            Ok(())
        }
        Err(e) => {
            op.finish_err(&e);
            Err(CommandError::from(e))
        }
    }
}

use crate::features::vault::instructions::{
    self, InstructionAction, InstructionPlan, InstructionRequest,
};

#[tauri::command]
pub async fn vault_instructions(
    app: tauri::AppHandle,
    registry: State<'_, Arc<RemoteRegistry>>,
    path: String,
    request: InstructionRequest,
) -> Result<InstructionPlan, CommandError> {
    let mut root = std::path::PathBuf::from(&path);
    let session = if let Some(id) = super::parse_remote_handle(&path) {
        let session = try_session!(registry, id);
        root = std::path::PathBuf::from(&session.remote_path);
        Some(session)
    } else {
        None
    };
    let result = if let Some(remote) = session.as_ref().filter(|s| s.host != super::LOCAL_SIM_HOST)
    {
        match remote_instructions(remote, &request).await {
            Ok(plan) => Ok(plan),
            Err(e) => Err(CommandError::from(e)),
        }
    } else {
        crate::core::blocking::run_blocking(move || match instructions::maintain(&root, request) {
            Ok(plan) => Ok(plan),
            Err(e) => Err(CommandError::from(e)),
        })
        .await
    };
    if result.as_ref().is_ok_and(|p| !p.changed.is_empty()) {
        let host = crate::features::agent::tauri_host::TauriAgentHost::new(app);
        crate::features::agent::service::emit_registry_changed(&host);
    }
    result
}

// The helper executes on the authority's filesystem, with its own sync lock,
// crash recovery and backups. Never retry a failed write over SFTP.
async fn remote_instructions(
    session: &RemoteSession,
    request: &InstructionRequest,
) -> Result<InstructionPlan, AppError> {
    use super::agent_exec::shell_quote;
    let script = format!(
        r#"cd -- {} && "$HOME/.local/bin/agentero" --instructions-v1 {} {}"#,
        shell_quote(&session.remote_path),
        instructions::bundle_id(),
        shell_quote(&serde_json::to_string(request)?)
    );
    let output = run_ssh_script(&session.destination, &session.options, &script).await;
    match output.and_then(|out| Ok(serde_json::from_str::<InstructionPlan>(&out)?)) {
        Ok(plan) => Ok(plan),
        Err(_)
            if matches!(
                request.action,
                InstructionAction::Inspect | InstructionAction::Preview | InstructionAction::OnOpen
            ) =>
        {
            instructions::remote::readonly(session.fs.as_ref(), request).await
        }
        Err(e) => Err(e),
    }
}

/// Bootstrap a fresh remote vault without replacing existing instructions.
#[tauri::command]
pub async fn remote_vault_ensure(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteSessionArgs,
) -> Result<CreateVaultResult, CommandError> {
    let session = try_session!(registry, &args.session_id);
    match ensure_remote_vault_skills(&session, args.locale.as_deref()).await {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemotePathArgs {
    pub session_id: String,
    #[serde(default)]
    pub path: String,
}

#[tauri::command]
pub async fn remote_list(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePathArgs,
) -> Result<Vec<FsDirEntry>, CommandError> {
    let session = try_session!(registry, &args.session_id);
    match session.fs.list(&args.path).await {
        Ok(v) => Ok(v),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub async fn remote_read_text(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePathArgs,
) -> Result<String, CommandError> {
    let session = try_session!(registry, &args.session_id);
    read_remote_text_impl(session.fs.as_ref(), &args.path)
        .await
        .map_err(CommandError::from)
}

async fn read_remote_text_impl(
    fs: &dyn crate::core::fs::VaultFs,
    path: &str,
) -> Result<String, AppError> {
    let rel =
        crate::core::fs::sanitize_vault_rel(path).map_err(|_| AppError::message("invalid path"))?;
    match fs.read(&rel).await {
        Ok(bytes) => {
            String::from_utf8(bytes).map_err(|e| AppError::message(format!("not utf-8: {e}")))
        }
        Err(e) => {
            if fs.stat(&rel).await.is_ok_and(|meta| !meta.is_file) {
                return Err(AppError::domain(
                    "not_a_file",
                    format!("not a regular file: {rel}"),
                ));
            }
            Err(e)
        }
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWriteTextArgs {
    pub session_id: String,
    pub path: String,
    pub content: String,
}

#[tauri::command]
pub async fn remote_write_text(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteWriteTextArgs,
) -> Result<(), CommandError> {
    let session = try_session!(registry, &args.session_id);
    match session
        .fs
        .write(
            &args.path,
            args.content.as_bytes(),
            WriteOpts {
                create_parents: true,
            },
        )
        .await
    {
        Ok(()) => Ok(()),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub async fn remote_mkdir(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePathArgs,
) -> Result<(), CommandError> {
    let session = try_session!(registry, &args.session_id);
    match session.fs.mkdir(&args.path).await {
        Ok(()) => Ok(()),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRemoveArgs {
    pub session_id: String,
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
}

#[tauri::command]
pub async fn remote_remove(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteRemoveArgs,
) -> Result<(), CommandError> {
    let session = try_session!(registry, &args.session_id);
    match session.fs.remove(&args.path, args.recursive).await {
        Ok(()) => Ok(()),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWriteBytesArgs {
    pub session_id: String,
    pub path: String,
    pub data: Vec<u8>,
}

#[tauri::command]
pub async fn remote_write_bytes(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteWriteBytesArgs,
) -> Result<(), CommandError> {
    let session = try_session!(registry, &args.session_id);
    match session
        .fs
        .write(
            &args.path,
            &args.data,
            WriteOpts {
                create_parents: true,
            },
        )
        .await
    {
        Ok(()) => Ok(()),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemotePaperGetArgs {
    pub session_id: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
}

#[tauri::command]
pub async fn remote_paper_get(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePaperGetArgs,
) -> Result<PaperRecord, CommandError> {
    let session = try_session!(registry, &args.session_id);
    // Same unified entry as local `paper_get` (validated in
    // `features::paper::catalog::service`), run against the session work root.
    service::get_paper(&session.work_root, args.path.as_deref(), args.id.as_deref())
}

#[tauri::command]
pub async fn remote_paper_list(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteSessionArgs,
) -> Result<Vec<PaperRecord>, CommandError> {
    let session = try_session!(registry, &args.session_id);
    // Hold the mirror lock through the read. Preserve every remote path:
    // local files cannot establish whether a remote PDF exists.
    let mut catalog = session.catalog.lock().await;
    catalog
        .refresh(session.fs.clone())
        .await
        .map_err(CommandError::from)?;
    papers::list_all(&session.work_root).map_err(CommandError::from)
}

/// Commit a shared paper write use case: the result ran against the session
/// work mirror, so publish the catalog to the remote authority on success
/// (failed use cases are returned as-is, never pushed). The remote half of
/// the unified entry — session lookup in the command via `try_session!`,
/// push here, both out of the use case bodies.
async fn commit_paper_write<T: Serialize>(
    window: &tauri::WebviewWindow,
    session: &RemoteSession,
    result: Result<T, CommandError>,
    caller_updates_rows: bool,
) -> Result<T, CommandError> {
    let result = if result.is_ok() {
        match session.push_catalog().await {
            Ok(()) => result,
            Err(e) => Err(CommandError::from(e)),
        }
    } else {
        result
    };
    emit_catalog_changed(
        window.app_handle(),
        &format!("remote:{}", session.id),
        CatalogChangeKind::Papers,
        (caller_updates_rows && result.is_ok()).then(|| window.label()),
    );
    result
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemotePaperSetTagsArgs {
    pub session_id: String,
    pub path: String,
    pub tags: Vec<papers::PaperTag>,
}

#[tauri::command]
pub async fn remote_paper_set_tags(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePaperSetTagsArgs,
) -> Result<PaperRecord, CommandError> {
    let session = try_session!(registry, &args.session_id);
    commit_paper_write(
        &window,
        &session,
        service::set_tags(&session.work_root, &args.path, &args.tags),
        true,
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemotePaperSetIsReadArgs {
    pub session_id: String,
    pub path: String,
    pub is_read: bool,
}

#[tauri::command]
pub async fn remote_paper_set_is_read(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemotePaperSetIsReadArgs,
) -> Result<PaperRecord, CommandError> {
    let session = try_session!(registry, &args.session_id);
    commit_paper_write(
        &window,
        &session,
        service::set_is_read(&session.work_root, &args.path, args.is_read),
        false,
    )
    .await
}

/// Ensure a remote PDF (or other file) is cached under the session blob dir; return local path.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheFileArgs {
    pub session_id: String,
    pub path: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheFileResult {
    /// Absolute local path to cached bytes (ephemeral).
    pub local_path: String,
}

#[tauri::command]
pub async fn remote_cache_file(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteCacheFileArgs,
) -> Result<RemoteCacheFileResult, CommandError> {
    let session = try_session!(registry, &args.session_id);
    cache_remote_file_impl(session.fs.as_ref(), &session.blob_root, &args.path)
        .await
        .map(|dest| RemoteCacheFileResult {
            local_path: dest.to_string_lossy().into_owned(),
        })
        .map_err(CommandError::from)
}

async fn cache_remote_file_impl(
    fs: &dyn crate::core::fs::VaultFs,
    blob_root: &std::path::Path,
    path: &str,
) -> Result<std::path::PathBuf, AppError> {
    let rel =
        crate::core::fs::sanitize_vault_rel(path).map_err(|_| AppError::message("invalid path"))?;
    let meta = fs.stat(&rel).await?;
    if !meta.is_file {
        return Err(AppError::domain(
            "not_a_file",
            format!("not a regular file: {rel}"),
        ));
    }
    crate::integration::remote::blob_cache::ensure_cached(
        blob_root,
        &rel,
        meta.size,
        meta.mtime,
        || async { fs.read(&rel).await },
    )
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheClearArgs {
    /// When set, clear that session's blobs; otherwise all remote blob caches.
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheClearResult {
    pub freed_bytes: u64,
}

#[tauri::command]
pub async fn remote_cache_clear(
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteCacheClearArgs,
) -> Result<RemoteCacheClearResult, CommandError> {
    use crate::integration::remote::blob_cache;
    let op = OpTimer::start("remote_cache_clear");
    let result = if let Some(sid) = args
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let session = try_session!(registry, sid, op);
        blob_cache::clear_root(&session.blob_root)
    } else {
        blob_cache::clear_all()
    };
    match result {
        Ok(freed) => {
            op.finish_ok_extra(format!("freed_bytes={freed}"));
            Ok(RemoteCacheClearResult { freed_bytes: freed })
        }
        Err(e) => {
            op.finish_err(&e);
            Err(CommandError::from(e))
        }
    }
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemotePaperRescanResult {
    pub count: usize,
}

#[tauri::command]
pub async fn remote_paper_rescan(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<RemoteRegistry>>,
    args: RemoteSessionArgs,
) -> Result<RemotePaperRescanResult, CommandError> {
    let session = try_session!(registry, &args.session_id);
    let result = match remote_rescan_impl(&session).await {
        Ok(r) => Ok(r),
        Err(e) => Err(CommandError::from(e)),
    };
    commit_paper_write(&window, &session, result, true).await
}

/// Remote-only rescan: walk `papers/` over the session FS (local rescan uses
/// `papers::rebuild_from_disk` on `std::fs`). A folder is a paper when a file
/// is named `NOTES.md` or `metadata.json` ([`is_paper_marker_file`]); those
/// folders are backfilled with a NOTES.md title and a `remote_rescan` fallback
/// row. Confirmed paper folders are not descended. The catalog push stays in
/// [`commit_paper_write`] for both rescan and the other remote writes.
async fn remote_rescan_impl(session: &RemoteSession) -> Result<RemotePaperRescanResult, AppError> {
    use papers::PaperRecord;

    let mut count = 0usize;
    let now = crate::core::time::now_rfc3339_millis();

    let mut stack = vec!["papers".to_string()];
    while let Some(dir) = stack.pop() {
        let entries = match session.fs.list(&dir).await {
            Ok(e) => e,
            Err(_) => continue,
        };
        let has_marker = entries
            .iter()
            .any(|e| e.is_file && is_paper_marker_file(&e.name));
        if has_marker && dir != "papers" {
            let path = dir.clone();
            let id = path.rsplit('/').next().unwrap_or("paper").to_string();
            let existing = papers::get_by_path(&session.work_root, &path)?;
            let mut rec = existing.unwrap_or_else(|| {
                let mut rec = PaperRecord::local_pdf(id.clone(), id.clone()).at_path(&path);
                rec.meta_source = Some("remote_rescan".into());
                rec
            });
            if let Ok(bytes) = session.fs.read(&format!("{path}/NOTES.md")).await {
                if let Ok(text) = String::from_utf8(bytes) {
                    if let Some(line) = text.lines().find(|l| l.starts_with("# ")) {
                        rec.title = line.trim_start_matches('#').trim().to_string();
                    }
                }
            }
            rec.path = path;
            rec.updated_at = now.clone();
            papers::upsert_paper(&session.work_root, &rec)?;
            count += 1;
            continue;
        }
        for e in entries {
            if e.is_dir {
                stack.push(e.path);
            }
        }
    }

    Ok(RemotePaperRescanResult { count })
}

#[cfg(test)]
mod remote_file_guard_tests {
    use super::*;
    use crate::core::fs::LocalFs;
    use std::fs;
    use uuid::Uuid;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("agentero-remote-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn remote_reads_reject_directories_without_caching_and_allow_regular_files() {
        let vault = temp_dir("vault");
        let blob_root = temp_dir("blobs");
        let paper_dir = vault.join("papers/1812.03506");
        fs::create_dir_all(&paper_dir).expect("create paper dir");
        fs::write(paper_dir.join("NOTES.md"), "# Note").expect("write notes");
        fs::write(paper_dir.join("1812.03506.pdf"), b"%PDF-1.4").expect("write pdf");

        #[cfg(unix)]
        std::os::unix::fs::symlink(paper_dir.join("NOTES.md"), paper_dir.join("linked-note.md"))
            .expect("create symlink");

        let fs_impl = LocalFs::new(&vault);

        // Regular files succeed.
        assert_eq!(
            read_remote_text_impl(&fs_impl, "papers/1812.03506/NOTES.md")
                .await
                .expect("read regular text file"),
            "# Note"
        );
        let cached =
            cache_remote_file_impl(&fs_impl, &blob_root, "papers/1812.03506/1812.03506.pdf")
                .await
                .expect("cache regular pdf");
        assert_eq!(fs::read(&cached).expect("read cached pdf"), b"%PDF-1.4");

        // Symlinked regular files stay readable.
        #[cfg(unix)]
        assert_eq!(
            read_remote_text_impl(&fs_impl, "papers/1812.03506/linked-note.md")
                .await
                .expect("read symlinked text file"),
            "# Note"
        );

        // Directories fail with structured `not_a_file` without populating blob cache.
        let dir_blob_root = temp_dir("dir-blobs");
        let text_err = read_remote_text_impl(&fs_impl, "papers/1812.03506")
            .await
            .expect_err("directory text read must fail");
        assert_eq!(text_err.code(), "not_a_file");

        let cache_err = cache_remote_file_impl(&fs_impl, &dir_blob_root, "papers/1812.03506")
            .await
            .expect_err("directory cache read must fail");
        assert_eq!(cache_err.code(), "not_a_file");
        assert!(
            fs::read_dir(&dir_blob_root)
                .expect("read dir_blob_root")
                .next()
                .is_none(),
            "directory read must not populate blob cache"
        );

        // Empty / root paths are rejected before touching storage.
        assert!(read_remote_text_impl(&fs_impl, "").await.is_err());
        assert!(cache_remote_file_impl(&fs_impl, &dir_blob_root, "")
            .await
            .is_err());

        // Missing paths remain ordinary errors, not `not_a_file`.
        let missing_err = read_remote_text_impl(&fs_impl, "papers/1812.03506/missing.md")
            .await
            .expect_err("missing file must fail");
        assert_ne!(missing_err.code(), "not_a_file");

        let _ = fs::remove_dir_all(&vault);
        let _ = fs::remove_dir_all(&blob_root);
        let _ = fs::remove_dir_all(&dir_blob_root);
    }
}
