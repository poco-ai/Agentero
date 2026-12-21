//! Agentero Harness — the Rust-native agent engine.
//!
//! One engine, many hosts: the desktop app (through the bundled
//! `agentero-cli agent --acp` sidecar), remote SSH Vaults, the cloud runner
//! and any ACP-capable editor all drive the same code.
//!
//! Layering (each layer only depends on the ones above it):
//!
//! ```text
//! llm      provider-neutral messages + streaming clients (OpenAI Chat, Anthropic)
//! tools    Tool trait, registry, fs / shell / todo / research (core ops) tools
//! prompt   system prompt, AGENTS.md, skills
//! session  append-only JSONL conversation tree + compaction
//! agent    the turn loop, permissions, events
//! acp      (feature `acp`) ACP v1 agent-side adapter
//! ```
//!
//! The engine never depends on Tauri or on ACP types; hosts consume
//! [`agent::AgentEvent`]s and implement [`agent::PermissionBroker`].

pub mod agent;
pub mod config;
pub mod error;
pub mod llm;
pub mod mcp;
pub mod memory;
pub mod prompt;
pub mod session;
pub mod tools;

#[cfg(feature = "acp")]
pub mod acp;

pub use error::{AgentError, Result};
/// Re-exported so hosts need no direct `tokio-util` dependency.
pub use tokio_util::sync::CancellationToken;

/// Product name reported to clients.
pub const AGENT_NAME: &str = "agentero";
/// Engine version (tracks the workspace version).
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
