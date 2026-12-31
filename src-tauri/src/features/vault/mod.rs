//! Vault tree, path services, and Vault creation.
//!
//! The tauri-free body lives in `agentero_core::features::vault`; this module
//! bridges it and keeps the desktop-only shells (commands, watcher).

pub use agentero_core::features::vault::*;

/// Tauri command shells for this feature.
pub mod commands;
#[cfg(desktop)]
pub mod file_clipboard;
pub mod rename;
pub mod review;
pub mod trash;
pub mod watcher;
