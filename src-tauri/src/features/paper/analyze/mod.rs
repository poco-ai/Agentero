//! Paper analysis: citation refs, PDF layout, and PAPER.md body parse.
//!
//! `refs` keeps its desktop command/job shell here; the tauri-free body lives
//! in `agentero_core`. `parse` (liteparse worker + engine framework) is fully
//! migrated; the desktop cloud engines register into the core engine registry
//! from [`body_engines`].

pub mod refs;

#[cfg(feature = "desktop")]
pub mod layout;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub use agentero_core::features::paper::analyze::body_engines;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub use agentero_core::features::paper::analyze::parse;
