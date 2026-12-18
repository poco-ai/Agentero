//! Thin Tauri shell over `agentero-agent`.
//!
//! All Tauri-independent BYOA ACP runtime, registry, session pool, swarm
//! orchestrator, host doctor, and CLI installer logic lives in the
//! `agentero-agent` workspace crate and is re-exported here so existing
//! `crate::features::agent::*` paths stay stable.

pub use agentero_agent::*;

pub mod commands;
pub mod tauri_host;

/// Keep `crate::features::agent::install::commands::*` stable for `app/handlers.rs`
/// while the Tauri-free installer core lives in `agentero_agent::install`.
pub mod install {
    pub use agentero_agent::install::*;

    pub mod commands {
        pub use crate::features::agent::commands::install::*;
    }
}
