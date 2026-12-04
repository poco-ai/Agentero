//! Remote experiment orchestration (desktop host side).
//!
//! The service routes submissions to node daemons through the
//! [`NodeClientFactory`] implemented by `integration::remote` (SSH tunnel +
//! loopback HTTP), mirrors task records and events into the local vault's
//! `experiments/` via the shared core store, and emits `experiment:changed`
//! so panels stay live. The mailbox surface used by local agents
//! (`agentero experiment …`) routes through [`host_call`].

pub mod commands;
pub mod service;

pub use service::{
    host_call, submit_experiment, ExperimentSubmitArgs, NodeClient, NodeClientFactory, NodeInfo,
    NodeSnapshot, NodeTarget, TaskEventWire, TaskRecordWire, EXPERIMENT_CHANGED_EVENT,
};
