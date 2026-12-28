//! Research context for one ACP turn.

mod artifacts;
mod plan;
#[cfg(test)]
mod service;
mod types;

pub use artifacts::{present_files, PresentedFile, TURN_ENV};
pub use plan::{
    facts_from_anchors, plan_from_facts, render_prompt_block, render_slim_context_block,
    resolve_in_vault, AnchorFacts, SlimContextRender,
};
pub use types::*;

/// Vault root bound by the desktop for the current turn.
pub const VAULT_ENV: &str = "AGENTERO_VAULT";

/// Require the inherited desktop binding even if the shell drops the entire environment.
pub const HOSTED_FLAG: &str = "--hosted";

/// The bundled sidecar and the managed CLI have different names on PATH.
pub fn hosted_cli_prefix(executable: &std::path::Path) -> String {
    let name = if executable
        .file_stem()
        .is_some_and(|name| name == "agentero")
    {
        "agentero"
    } else {
        "agentero-cli"
    };
    format!("{name} {HOSTED_FLAG}")
}
