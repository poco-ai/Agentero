//! Translation providers (free MT + LLM) shared by the Host and the CLI.
//!
//! Body in `agentero_core::features::translate`; desktop command shell here.

pub use agentero_core::features::translate::*;

pub mod commands;

pub mod dictionary;

pub mod layout_cache;
