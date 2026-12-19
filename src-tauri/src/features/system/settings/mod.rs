//! Application UI settings — Tauri shell over `agentero_core::features::settings`.

pub use agentero_core::features::settings::*;

pub mod commands;
mod openreview_account;
mod publisher_fetch;
mod wk_cookies;

pub use publisher_fetch::{webview_fetch_publisher_pdf, webview_probe_publisher_pdf};
