//! Vault-external local baseline snapshot and change tracker — Tauri shell
//! over `agentero_core::features::vault::review`.

pub use agentero_core::features::vault::review::*;

#[cfg(feature = "desktop")]
pub mod commands;
