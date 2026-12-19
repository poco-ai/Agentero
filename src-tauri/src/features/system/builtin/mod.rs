//! Built-in Agentero provider — Tauri command shell over
//! `agentero_core::features::builtin`.

use crate::core::error::CommandError;

pub use agentero_core::features::builtin::*;

#[tauri::command]
pub fn builtin_provider_status() -> Result<BuiltinProviderStatus, CommandError> {
    Ok(status())
}
