//! Remote experiment node daemon for Agentero.
//!
//! `agentero node serve` runs this daemon on a server the user reaches over
//! SSH. It exposes a loopback-only HTTP API guarded by a bearer token,
//! journals submitted tasks and their events into SQLite (state dir), and
//! mirrors task records into the vault's `experiments/` store. Stage 1 ships
//! the server skeleton, journal and CLI wiring; task execution and queueing
//! arrive in later stages.

pub mod journal;
pub mod manager;
pub mod probe;
pub mod runner;
pub mod server;

pub use journal::TaskJournal;
pub use manager::{SubmitOutcome, SubmitRequest, TaskManager};
pub use probe::{probe_once, ResourceSnapshot, SnapshotCache};
pub use server::{
    default_state_dir, node_info_path, node_token_path, parse_loopback_listen, prepare, serve,
    serve_until_signal, NodeBinding, DEFAULT_LISTEN,
};
