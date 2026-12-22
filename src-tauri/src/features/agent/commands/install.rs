use crate::core::error::{AppError, CommandError};

use agentero_agent::install::{
    add_shim_dir_to_user_path, auto_install_opted_out, clean_managed_cache, cli_command_name,
    collect_status, ensure_cli_binary, foreign_shim_blocks, install_shim, managed_cli_binary,
    managed_shim_path, remove_shim_dir_from_user_path, resolve_local_cli, set_auto_install_enabled,
    uninstall_shim, CliInstallResult, CliInstallStatus,
};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Runtime};

fn resource_dir<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().resource_dir().ok()
}

static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tauri::command]
pub async fn cli_install_status<R: Runtime>(
    app: AppHandle<R>,
) -> Result<CliInstallStatus, CommandError> {
    // `collect_status` spawns the CLI binary to read its version; on the main
    // thread (sync command) that freezes the whole UI on every About open.
    match tauri::async_runtime::spawn_blocking(move || {
        collect_status(resource_dir(&app).as_deref())
    })
    .await
    {
        Ok(status) => Ok(status),
        Err(e) => Err(CommandError::from(AppError::message(format!(
            "CLI status probe failed: {e}"
        )))),
    }
}

#[tauri::command]
pub async fn cli_install_command<R: Runtime>(
    app: AppHandle<R>,
    automatic: Option<bool>,
) -> Result<CliInstallResult, CommandError> {
    let _guard = INSTALL_LOCK.lock().await;
    let automatic = automatic.unwrap_or(false);
    let shim = managed_shim_path();
    if automatic && (auto_install_opted_out() || foreign_shim_blocks(&shim, &managed_cli_binary()))
    {
        return skipped(&app);
    }
    let res_dir = resource_dir(&app);
    let (binary, action) = match ensure_cli_binary(res_dir.as_deref()).await {
        Ok(v) => v,
        Err(e) => return Err(CommandError::from(e)),
    };
    if let Err(e) = install_shim(&binary, &shim) {
        return Err(CommandError::from(e));
    }
    clean_managed_cache(binary.parent());
    if !automatic {
        if let Err(e) = set_auto_install_enabled(true) {
            return Err(CommandError::from(e));
        }
    }
    // Windows: register the shim dir on the user PATH so `agentero-cli` works in
    // new terminals without manual setup. Non-fatal — the message below then
    // still points the user at the directory to add.
    if let Err(e) = add_shim_dir_to_user_path() {
        log::warn!("cli install: failed to add shim dir to user PATH: {e}");
    }
    let mut status = collect_status(res_dir.as_deref());
    if !status.preferred_bin_on_path {
        status.message = Some(if cfg!(windows) {
            format!(
                "Installed to {}. Add that directory to the PATH environment variable if `{}` is not found in new terminals.",
                status.preferred_bin_dir,
                cli_command_name()
            )
        } else {
            format!(
                "Installed to {}. Add that directory to PATH if `{}` is not found in new terminals.",
                status.preferred_bin_dir,
                cli_command_name()
            )
        });
    } else {
        status.message = Some(format!(
            "Installed. Run `{} --version` in a new terminal.",
            cli_command_name()
        ));
    }
    Ok(CliInstallResult {
        status,
        action: action.into(),
    })
}

#[tauri::command]
pub async fn cli_uninstall_command<R: Runtime>(
    app: AppHandle<R>,
) -> Result<CliInstallResult, CommandError> {
    let _guard = INSTALL_LOCK.lock().await;
    match tauri::async_runtime::spawn_blocking(move || run_uninstall(&app)).await {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(e)) => Err(CommandError::from(e)),
        Err(e) => Err(CommandError::from(AppError::message(format!(
            "CLI uninstall failed: {e}"
        )))),
    }
}

fn skipped<R: Runtime>(app: &AppHandle<R>) -> Result<CliInstallResult, CommandError> {
    Ok(CliInstallResult {
        status: collect_status(resource_dir(app).as_deref()),
        action: "skipped".into(),
    })
}

/// Blocking uninstall body (shim removal + status probe) for `spawn_blocking`.
fn run_uninstall<R: Runtime>(app: &AppHandle<R>) -> Result<CliInstallResult, AppError> {
    let res_dir = resource_dir(app);
    let local = resolve_local_cli(res_dir.as_deref());
    let binary = local.as_ref().map(|r| r.path.as_path());
    let shim = managed_shim_path();
    uninstall_shim(&shim, binary)?;
    set_auto_install_enabled(false)?;
    clean_managed_cache(None);
    // Windows: best-effort removal of the shim dir from the user PATH.
    if let Err(e) = remove_shim_dir_from_user_path() {
        log::warn!("cli uninstall: failed to remove shim dir from user PATH: {e}");
    }
    let mut status = collect_status(res_dir.as_deref());
    status.message = Some("Removed the Agentero-managed CLI shim.".into());
    Ok(CliInstallResult {
        status,
        action: "uninstall".into(),
    })
}
