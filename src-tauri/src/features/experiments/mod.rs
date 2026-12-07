//! Unified Pure-SSH Lab orchestration (desktop host side).
//!
//! Wraps `agentero_core::features::lab` with Tauri commands, a per-vault
//! background poller that streams `lab:run-updated`, and a Delta Briefing
//! wakeup emitter (`lab:wakeup`) for Copilot / AutoResearch loops.

pub mod commands;
pub mod service;

pub use service::{
    start_poller, LabRunUpdatedPayload, LabWakeupPayload, LAB_RUN_UPDATED_EVENT, LAB_WAKEUP_EVENT,
};
