//! Dependency inversion for remote-vault BYOA.
//!
//! Trait definitions live in `agentero_core::remote` so `agentero-remote` can
//! implement them without depending on the desktop shell.

pub use agentero_core::remote::{RemoteAgentHosts, RemoteAgentLaunch};
