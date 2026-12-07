//! Unified Pure-SSH Research Lab: machine registry, campaigns, runs, metrics,
//! and automatic synchronization into `results.table.json`.

pub mod machines;
pub mod model;
pub mod runner;
pub mod ssh;
pub mod store;

pub use machines::{
    get_machine, load_machines, remove_machine, resolve_machine, save_machine,
    update_machine_hardware, GpuInfo, MachineConfig, MachineKind, MachineProbe,
};
pub use model::{
    AutonomyMode, CampaignBudget, CampaignKind, CampaignRecord, MetricDirection, MetricPoint,
    PrimaryMetric, RunDecision, RunRecord, RunStatus,
};
pub use runner::{
    cancel_run, decide_run, poll_run, start_run, tail_run_logs, PollDelta,
};
pub use ssh::{exec_command, probe_machine, shell_quote, ExecOutput};
pub use store::{CreateCampaignInput, LabStore, ProposeRunInput, UpdateCampaignInput};
