//! arXiv daily recommendation — Tauri shell over
//! `agentero_core::features::paper::discovery::recommend`.

pub use agentero_core::features::paper::discovery::recommend::*;

#[cfg(feature = "desktop")]
pub mod commands;
