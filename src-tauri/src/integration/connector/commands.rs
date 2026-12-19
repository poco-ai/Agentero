//! Tauri commands for the Zotero Connector–compatible local server.

use crate::core::error::CommandError;
use crate::integration::connector::{ConnectorController, ConnectorStatus};
use serde::Deserialize;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn connector_get_status(
    ctrl: State<'_, Arc<ConnectorController>>,
) -> Result<ConnectorStatus, CommandError> {
    Ok(ctrl.status())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSetEnabledArgs {
    pub enabled: bool,
}

#[tauri::command]
pub async fn connector_set_enabled(
    ctrl: State<'_, Arc<ConnectorController>>,
    args: ConnectorSetEnabledArgs,
) -> Result<ConnectorStatus, CommandError> {
    use crate::core::log_util::OpTimer;

    let op = OpTimer::start_with("connector_set_enabled", format!("enabled={}", args.enabled));
    let ctrl = Arc::clone(&ctrl);
    let status = ctrl.set_enabled(args.enabled).await;
    if let Some(err) = status.last_error.as_deref() {
        if !err.is_empty() && args.enabled {
            op.finish_err_msg("connector", err);
        } else {
            op.finish_ok_extra(format!(
                "listening={} port={}",
                status.listening, status.port
            ));
        }
    } else {
        op.finish_ok_extra(format!(
            "listening={} port={}",
            status.listening, status.port
        ));
    }
    Ok(status)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSetVaultArgs {
    pub vault_path: Option<String>,
    pub parent_dir: Option<String>,
}

#[tauri::command]
pub fn connector_set_vault(
    window: tauri::WebviewWindow,
    ctrl: State<'_, Arc<ConnectorController>>,
    args: ConnectorSetVaultArgs,
) -> Result<(), CommandError> {
    ctrl.set_target(args.vault_path, args.parent_dir, window.label());
    Ok(())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSetParentDirArgs {
    /// Vault-relative parent, e.g. `papers` or `papers/nlp`.
    pub parent_dir: String,
}

/// Remember the default save location (also exposed as selected collection).
#[tauri::command]
pub fn connector_set_parent_dir(
    ctrl: State<'_, Arc<ConnectorController>>,
    args: ConnectorSetParentDirArgs,
) -> Result<(), CommandError> {
    ctrl.set_parent_dir(args.parent_dir);
    Ok(())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSetPortArgs {
    pub port: u16,
}

#[tauri::command]
pub async fn connector_set_port(
    ctrl: State<'_, Arc<ConnectorController>>,
    args: ConnectorSetPortArgs,
) -> Result<ConnectorStatus, CommandError> {
    let ctrl = Arc::clone(&ctrl);
    Ok(ctrl.set_port(args.port).await)
}
