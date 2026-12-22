//! Domain features (feature-first layout, aligned with frontend `src/lib`).
//!
//! Tauri-free service bodies live in `agentero_core::features::*` and are
//! bridged here; callers use the semantic `crate::features::<domain>::<module>`
//! paths. This crate keeps the desktop shells: `#[tauri::command]` surfaces,
//! JobCenter runners, watcher/agent/integration wiring. The headless CLI
//! consumes `agentero_core` directly; BYOA (`agent`) is desktop-only.

pub mod agent;
pub mod compile;
pub mod decision;
pub mod events_contract;
pub mod experiments;
pub mod host_hooks;
pub mod jobs;

pub mod lifecycle;

#[cfg(not(target_os = "ios"))]
pub mod terminal;

// jEV smart highlights extract text through the PDFium-backed `pdf::locate`,
// which is itself target-gated out on mobile; keep the whole feature off there.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod jev;
pub mod markdown;
pub mod paper;
pub mod pdf;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod rtex;
pub mod system;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod terminal_session;
pub mod translate;
pub mod vault;
pub mod web;
pub mod writing;
pub mod zhihu;
