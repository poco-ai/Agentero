//! Unified background job scheduler, priority lane queues, and cooperative
//! cancellation registry.

pub mod cancel;
pub mod commands;
mod queue;
mod runner;
mod scheduler;
#[cfg(test)]
mod tests;
mod types;

pub(crate) use cancel::task_cancel_token;
pub use cancel::{cancel_task, is_task_cancelled};
pub use runner::{
    emit_job_changed, emit_job_progress, spawn_layout_after_import, spawn_parse_body_after_assets,
    spawn_recognize_metadata, start_enqueued_job,
};
pub(crate) use scheduler::canonicalize_async;
pub use scheduler::{JobCenter, ProgressHandle, ProgressSender};
pub use types::{
    layout_analyze_concurrency, parse_lane, validate_job_paper, DepPolicy, ExecHost,
    JobChangedPayload, JobId, JobKind, JobLane, JobOfferPayload, JobRunner, JobSnapshot, JobSpec,
    JobState, RendererId, RunOutcome, StartOutcome, StartedJob, JOB_CHANGED_EVENT, JOB_OFFER_EVENT,
};
