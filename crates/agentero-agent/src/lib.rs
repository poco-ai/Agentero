//! Tauri-independent BYOA ACP agent runtime, registry, session pool, swarm
//! orchestrator, host doctor, and headless CLI installer.
//!
//! Nothing in this crate may depend on `tauri` / `wry` / `tao`. All host-side
//! effects (typed event emission, packaged resource dir, desktop usage
//! telemetry, desktop-app CLI resolution, and built-in providers such as Zhihu)
//! cross the [`host::AgentHost`] / [`host::ExternalAgentProvider`] /
//! [`host::DesktopAppCliResolver`] traits.

pub mod acp;
#[cfg(test)]
mod acp_tests;
pub mod budget;
pub mod citation;
mod context_turn;
pub mod doctor;
pub mod doctor_agents;
pub mod env;
pub mod harness;
pub mod host;
pub mod hosted_turn;
pub mod install;
pub mod models;
pub mod pi_trust;
pub mod prompt;
pub mod registry;
pub mod remote_host;
pub mod runtime;
pub mod service;
pub mod session;
pub mod swarm;

pub use acp::{probe_agent, PermissionPolicy};
pub use host::{
    AgentGlobalEvent, AgentHost, AgentWindowEvent, DesktopAppCliResolver, ExternalAgentProvider,
    ExternalAgentRunRequest, LifecycleProgressPayload, NoopAgentHost,
};
pub use models::AgentTelemetrySummary;
pub use prompt::skills::list_agent_skills;
pub use registry::{builtin_templates, catalog_templates, AgentRegistry};
pub use remote_host::{RemoteAgentHosts, RemoteAgentLaunch};
pub use runtime::{
    AgentEventEmitter, AgentRunController, AgentWarmGate, AskUserGate, ElicitationGate,
    PermissionGate,
};
pub use session::{
    delete_acp_session, fork_acp_session, list_acp_sessions, load_acp_session, new_ids, run_once,
    warm_agent, AgentQueryPool, AgentWarmPool, RunOnceParams, WarmPromptConfig,
};
