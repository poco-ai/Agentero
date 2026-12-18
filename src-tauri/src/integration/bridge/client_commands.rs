use super::{BridgeClientController, BridgeClientStatus};
use crate::core::error::{AppError, CommandError};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, State};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConnectArgs {
    pub offer_url: String,
    pub device_name: String,
}

#[tauri::command]
pub fn bridge_connect(
    app: AppHandle,
    controller: State<'_, BridgeClientController>,
    args: BridgeConnectArgs,
) -> Result<BridgeClientStatus, CommandError> {
    match controller.connect(app, args.offer_url, args.device_name) {
        Ok(status) => Ok(status),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn bridge_resume(
    app: AppHandle,
    controller: State<'_, BridgeClientController>,
) -> Result<BridgeClientStatus, CommandError> {
    match controller.resume(app) {
        Ok(status) => Ok(status),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_disconnect(
    app: AppHandle,
    controller: State<'_, BridgeClientController>,
    forget: Option<bool>,
) -> Result<(), CommandError> {
    if forget == Some(true) {
        if let Err(err) =
            super::BridgeClientProfileStore::at_app_path(&app).and_then(|store| store.clear())
        {
            return Err(CommandError::from(err));
        }
    }
    match controller.disconnect() {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
#[tauri::command]
pub fn bridge_status(
    controller: State<'_, BridgeClientController>,
) -> Result<BridgeClientStatus, CommandError> {
    match controller.status() {
        Ok(status) => Ok(status),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub async fn bridge_rpc(
    controller: State<'_, BridgeClientController>,
    method: String,
    params: Value,
) -> Result<Value, CommandError> {
    if method.trim().is_empty() {
        return Err(CommandError::from(AppError::message(
            "Bridge RPC method is required",
        )));
    }
    match controller.rpc(method, params).await {
        Ok(data) => Ok(data),
        Err(error) => Err(CommandError::from(error)),
    }
}
