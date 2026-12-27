//! Research context for one ACP turn.

mod artifacts;
mod plan;
#[cfg(test)]
mod service;
mod types;

pub use artifacts::{present_files, PresentedFile, TURN_ENV};
pub use plan::{
    facts_from_anchors, plan_from_facts, render_prompt_block, resolve_in_vault, AnchorFacts,
};
pub use types::*;

/// Set only in the process environment of a locally scoped agent turn.
pub const CLI_GRANT_ENV: &str = "AGENTERO_CONTEXT_GRANT";

/// Vault root of a locally scoped agent turn. Hosted CLI calls drop their
/// request into `<vault>/.agentero/ipc`, so an isolated shell needs this to
/// find that mailbox without inferring the vault from its own cwd.
pub const VAULT_ENV: &str = "AGENTERO_VAULT";
