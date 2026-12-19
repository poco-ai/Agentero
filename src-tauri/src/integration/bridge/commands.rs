use super::{BridgeController, BridgeDevice, BridgeOffer, BridgeStatus};
use crate::core::error::{AppError, CommandError};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStartArgs {
    pub vault_path: String,
    pub host_name: String,
    #[serde(default)]
    pub relay_endpoint: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BridgeOfferResult {
    pub offer: BridgeOffer,
    pub url: String,
}

#[tauri::command]
pub fn bridge_start(
    app: AppHandle,
    controller: State<'_, BridgeController>,
    args: BridgeStartArgs,
) -> Result<BridgeStatus, CommandError> {
    match controller.start(app, args.vault_path, args.host_name, args.relay_endpoint) {
        Ok(status) => Ok(status),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_stop(controller: State<'_, BridgeController>) -> Result<(), CommandError> {
    match controller.stop() {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub fn bridge_status(
    controller: State<'_, BridgeController>,
) -> Result<BridgeStatus, CommandError> {
    match controller.status() {
        Ok(status) => Ok(status),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_offer(
    controller: State<'_, BridgeController>,
) -> Result<BridgeOfferResult, CommandError> {
    let offer = match controller.offer() {
        Ok(offer) => offer,
        Err(error) => return Err(CommandError::from(error)),
    };
    match offer.to_pair_url() {
        Ok(url) => Ok(BridgeOfferResult {
            offer,
            url: url.to_string(),
        }),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_pair_respond(
    controller: State<'_, BridgeController>,
    request_id: String,
    allowed: bool,
    write: bool,
    agent: bool,
) -> Result<bool, CommandError> {
    match controller.respond_to_pairing(&request_id, allowed, write, agent) {
        Ok(found) => Ok(found),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_devices(
    controller: State<'_, BridgeController>,
) -> Result<Vec<BridgeDevice>, CommandError> {
    match controller.devices() {
        Ok(devices) => Ok(devices),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub fn bridge_revoke_device(
    controller: State<'_, BridgeController>,
    device_id: String,
) -> Result<bool, CommandError> {
    if device_id.trim().is_empty() {
        return Err(CommandError::from(AppError::message(
            "device ID is required",
        )));
    }
    match controller.revoke_device(&device_id) {
        Ok(revoked) => Ok(revoked),
        Err(error) => Err(CommandError::from(error)),
    }
}
