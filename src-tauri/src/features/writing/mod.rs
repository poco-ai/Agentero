//! Writing-project sync — Tauri shell over `agentero_core::features::writing`.

pub use agentero_core::features::writing::*;

#[cfg(feature = "desktop")]
pub mod commands;
