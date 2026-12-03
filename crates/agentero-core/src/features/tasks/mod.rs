//! Remote experiment tasks: the shared domain model and the vault file store.
//!
//! A task is one long-running experiment submitted by the local agent to a
//! node daemon (`agentero node serve`) on a remote server. Stage 1 ships the
//! serde contract and the `experiments/<id>/` layout inside the vault;
//! execution, queueing and desktop orchestration build on top of it.

pub mod model;
pub mod store;

pub use model::{
    event_type, ExperimentId, LaunchSpec, NodeRef, ResourceReqs, TaskEvent, TaskOutcome,
    TaskRecord, TaskSpec, TaskStatus, TaskTimes, EVENT_CAP, EVENT_TEXT_CAP,
};
pub use store::TaskVaultStore;
