//! Tauri IPC commands for unified Lab (machines, campaigns, runs, metrics).

use super::service::{
    load_campaign_and_run, start_poller, LabRunUpdatedPayload, LAB_RUN_UPDATED_EVENT,
};
use crate::core::error::{map_err, ApiResult, AppError};
use agentero_core::features::lab::machines::{
    load_machines, remove_machine, resolve_machine, save_machine, update_machine_hardware,
    MachineConfig, MachineProbe,
};
use agentero_core::features::lab::model::{
    AutonomyMode, CampaignBudget, CampaignKind, CampaignRecord, MetricDirection, MetricPoint,
    PrimaryMetric, RunDecision, RunRecord,
};
use agentero_core::features::lab::runner::{cancel_run, decide_run, start_run, tail_run_logs};
use agentero_core::features::lab::ssh::{exec_command, probe_machine, ExecOutput};
use agentero_core::features::lab::store::{
    CreateCampaignInput, LabStore, ProposeRunInput, UpdateCampaignInput,
};
use agentero_core::time::now_rfc3339_millis;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use tauri::Emitter;

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabMachineExecArgs {
    pub vault: Option<String>,
    pub machine: String,
    pub workdir: Option<String>,
    pub env: Option<String>,
    pub command: String,
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabCreateCampaignArgs {
    pub vault: String,
    pub id: Option<String>,
    pub title: String,
    pub goal: Option<String>,
    pub kind: CampaignKind,
    pub autonomy: AutonomyMode,
    pub metric_name: Option<String>,
    pub metric_direction: Option<MetricDirection>,
    pub metric_baseline: Option<f64>,
    pub metric_target: Option<f64>,
    pub default_machine: Option<String>,
    #[serde(default)]
    pub allowed_machines: Vec<String>,
    pub repo_path: Option<String>,
    pub base_branch: Option<String>,
    pub env_cmd: Option<String>,
    #[serde(default)]
    pub linked_papers: Vec<String>,
    #[serde(default)]
    pub linked_notes: Vec<String>,
    pub max_runs: Option<u32>,
    pub max_duration_mins: Option<u32>,
    /// App locale, used for generated note headings and table titles.
    pub locale: Option<String>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabUpdateCampaignArgs {
    pub vault: String,
    pub campaign_id: String,
    pub title: Option<String>,
    pub goal: Option<String>,
    pub autonomy: Option<AutonomyMode>,
    pub default_machine: Option<String>,
    pub allowed_machines: Option<Vec<String>>,
    pub repo_path: Option<String>,
    pub base_branch: Option<String>,
    pub env_cmd: Option<String>,
    pub linked_papers: Option<Vec<String>>,
    pub linked_notes: Option<Vec<String>>,
    pub max_runs: Option<u32>,
    pub agent_session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabProposeRunArgs {
    pub vault: String,
    pub campaign_id: String,
    pub title: String,
    pub hypothesis: Option<String>,
    pub machine_id: Option<String>,
    pub workdir: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub gpus: u32,
    #[serde(default = "default_true")]
    pub use_worktree: bool,
    #[serde(default)]
    #[specta(type = HashMap<String, agentero_core::json::Json>)]
    pub params: serde_json::Map<String, serde_json::Value>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabRunKeyArgs {
    pub vault: String,
    pub campaign_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabRunLogsArgs {
    pub vault: String,
    pub campaign_id: String,
    pub run_id: String,
    pub lines: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabRunDecideArgs {
    pub vault: String,
    pub campaign_id: String,
    pub run_id: String,
    pub decision: RunDecision,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabMetricLogArgs {
    pub vault: String,
    pub campaign_id: String,
    pub run_id: String,
    pub step: f64,
    pub values: HashMap<String, f64>,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabCampaignDetail {
    pub campaign: CampaignRecord,
    pub runs: Vec<RunRecord>,
    pub results_table_rel: String,
    pub study_note_rel: String,
}

#[tauri::command]
#[specta::specta]
pub async fn lab_machines_list(
    vault: Option<String>,
) -> Result<ApiResult<Vec<MachineConfig>>, String> {
    let pb = vault.as_deref().map(PathBuf::from);
    match load_machines(pb.as_deref()) {
        Ok(list) => Ok(ApiResult::ok(list)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_machine_save(machine: MachineConfig) -> Result<ApiResult<MachineConfig>, String> {
    match save_machine(machine) {
        Ok(saved) => Ok(ApiResult::ok(saved)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_machine_remove(id: String) -> Result<ApiResult<bool>, String> {
    match remove_machine(&id) {
        Ok(removed) => Ok(ApiResult::ok(removed)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_machine_probe(
    vault: Option<String>,
    machine_id: String,
) -> Result<ApiResult<MachineProbe>, String> {
    let pb = vault.as_deref().map(PathBuf::from);
    let machine = match resolve_machine(pb.as_deref(), Some(&machine_id)) {
        Ok(m) => m,
        Err(e) => return Ok(map_err(e)),
    };
    let probe = probe_machine(&machine).await;
    if probe.online {
        let mut parts = Vec::new();
        if !probe.gpus.is_empty() {
            let mem_gb = (probe.gpus[0].mem_total_mb as f64 / 1024.0).round() as u64;
            parts.push(format!(
                "{}x {} {}GB",
                probe.gpus.len(),
                probe.gpus[0].name,
                mem_gb
            ));
        }
        if let Some(cpus) = probe.cpus {
            parts.push(format!("{cpus}C"));
        }
        if !parts.is_empty() {
            let _ = update_machine_hardware(&machine.id, parts.join(" · "));
        }
    }
    Ok(ApiResult::ok(probe))
}

#[tauri::command]
#[specta::specta]
pub async fn lab_machine_exec(args: LabMachineExecArgs) -> Result<ApiResult<ExecOutput>, String> {
    let pb = args.vault.as_deref().map(PathBuf::from);
    let machine = match resolve_machine(pb.as_deref(), Some(&args.machine)) {
        Ok(m) => m,
        Err(e) => return Ok(map_err(e)),
    };
    match exec_command(
        &machine,
        args.workdir.as_deref(),
        args.env.as_deref(),
        &args.command,
        args.timeout.unwrap_or(120),
    )
    .await
    {
        Ok(out) => Ok(ApiResult::ok(out)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_campaigns_list(vault: String) -> Result<ApiResult<Vec<CampaignRecord>>, String> {
    let store = LabStore::new(PathBuf::from(vault));
    match store.list_campaigns() {
        Ok(items) => Ok(ApiResult::ok(items)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_campaign_get(
    vault: String,
    campaign_id: String,
) -> Result<ApiResult<LabCampaignDetail>, String> {
    let store = LabStore::new(PathBuf::from(vault));
    match (
        store.load_campaign(&campaign_id),
        store.list_runs(&campaign_id),
    ) {
        (Ok(campaign), Ok(runs)) => Ok(ApiResult::ok(LabCampaignDetail {
            results_table_rel: LabStore::results_table_rel(&campaign.id),
            study_note_rel: LabStore::study_note_rel(&campaign.id),
            campaign,
            runs,
        })),
        (Err(e), _) | (_, Err(e)) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_campaign_create(
    args: LabCreateCampaignArgs,
) -> Result<ApiResult<CampaignRecord>, String> {
    let store = LabStore::new(PathBuf::from(args.vault));
    let primary_metric = args
        .metric_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|name| PrimaryMetric {
            name,
            direction: args.metric_direction.unwrap_or(MetricDirection::Higher),
            baseline: args.metric_baseline,
            target: args.metric_target,
        });
    let input = CreateCampaignInput {
        id: args.id,
        title: args.title,
        goal: args.goal,
        kind: args.kind,
        autonomy: args.autonomy,
        primary_metric,
        default_machine: args.default_machine,
        allowed_machines: args.allowed_machines,
        repo_path: args.repo_path,
        base_branch: args.base_branch,
        env_cmd: args.env_cmd,
        linked_papers: args.linked_papers,
        linked_notes: args.linked_notes,
        budget: CampaignBudget {
            max_runs: args.max_runs,
            max_duration_mins: args.max_duration_mins,
        },
        locale: args.locale,
    };
    match store.create_campaign(input) {
        Ok(created) => Ok(ApiResult::ok(created)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_campaign_update(
    args: LabUpdateCampaignArgs,
) -> Result<ApiResult<CampaignRecord>, String> {
    let store = LabStore::new(PathBuf::from(args.vault));
    let budget = args.max_runs.map(|max_runs| CampaignBudget {
        max_runs: Some(max_runs),
        max_duration_mins: None,
    });
    match store.update_campaign(
        &args.campaign_id,
        UpdateCampaignInput {
            title: args.title,
            goal: args.goal,
            autonomy: args.autonomy,
            default_machine: args.default_machine,
            allowed_machines: args.allowed_machines,
            repo_path: args.repo_path,
            base_branch: args.base_branch,
            env_cmd: args.env_cmd,
            linked_papers: args.linked_papers,
            linked_notes: args.linked_notes,
            budget,
            agent_session_id: args.agent_session_id,
            ..Default::default()
        },
    ) {
        Ok(updated) => Ok(ApiResult::ok(updated)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_campaign_delete(
    vault: String,
    campaign_id: String,
) -> Result<ApiResult<bool>, String> {
    let store = LabStore::new(PathBuf::from(vault));
    match store.delete_campaign(&campaign_id) {
        Ok(removed) => Ok(ApiResult::ok(removed)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_propose(args: LabProposeRunArgs) -> Result<ApiResult<RunRecord>, String> {
    let store = LabStore::new(PathBuf::from(args.vault));
    match store.create_run(ProposeRunInput {
        campaign_id: args.campaign_id,
        title: args.title,
        hypothesis: args.hypothesis,
        machine_id: args.machine_id,
        workdir: args.workdir,
        command: args.command,
        gpus: args.gpus,
        use_worktree: args.use_worktree,
        params: args.params,
    }) {
        Ok(run) => Ok(ApiResult::ok(run)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_start(
    app: tauri::AppHandle,
    args: LabRunKeyArgs,
) -> Result<ApiResult<RunRecord>, String> {
    let vault_pb = PathBuf::from(&args.vault);
    let (_store, campaign, run) =
        match load_campaign_and_run(&args.vault, &args.campaign_id, &args.run_id) {
            Ok(triple) => triple,
            Err(e) => return Ok(map_err(e)),
        };
    let machine = match resolve_machine(Some(&vault_pb), Some(&run.machine_id)) {
        Ok(m) => m,
        Err(e) => return Ok(map_err(e)),
    };
    match start_run(&vault_pb, &machine, &campaign, run).await {
        Ok(started) => {
            let _ = app.emit(
                LAB_RUN_UPDATED_EVENT,
                LabRunUpdatedPayload {
                    vault: args.vault,
                    run: started.clone(),
                    new_metrics_count: 0,
                },
            );
            Ok(ApiResult::ok(started))
        }
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_list(
    vault: String,
    campaign_id: Option<String>,
) -> Result<ApiResult<Vec<RunRecord>>, String> {
    let store = LabStore::new(PathBuf::from(vault));
    let res = match campaign_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(c) => store.list_runs(c),
        None => store.list_all_runs(),
    };
    match res {
        Ok(runs) => Ok(ApiResult::ok(runs)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_metrics(args: LabRunKeyArgs) -> Result<ApiResult<Vec<MetricPoint>>, String> {
    let store = LabStore::new(PathBuf::from(args.vault));
    match store.read_metrics(&args.campaign_id, &args.run_id) {
        Ok(points) => Ok(ApiResult::ok(points)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_logs(args: LabRunLogsArgs) -> Result<ApiResult<String>, String> {
    let vault_pb = PathBuf::from(&args.vault);
    let (_store, _campaign, run) =
        match load_campaign_and_run(&args.vault, &args.campaign_id, &args.run_id) {
            Ok(triple) => triple,
            Err(e) => return Ok(map_err(e)),
        };
    let machine = match resolve_machine(Some(&vault_pb), Some(&run.machine_id)) {
        Ok(m) => m,
        Err(e) => return Ok(map_err(e)),
    };
    match tail_run_logs(&machine, &run, args.lines.unwrap_or(150)).await {
        Ok(text) => Ok(ApiResult::ok(text)),
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_cancel(
    app: tauri::AppHandle,
    args: LabRunKeyArgs,
) -> Result<ApiResult<RunRecord>, String> {
    let vault_pb = PathBuf::from(&args.vault);
    let (_store, campaign, run) =
        match load_campaign_and_run(&args.vault, &args.campaign_id, &args.run_id) {
            Ok(triple) => triple,
            Err(e) => return Ok(map_err(e)),
        };
    let machine = match resolve_machine(Some(&vault_pb), Some(&run.machine_id)) {
        Ok(m) => m,
        Err(e) => return Ok(map_err(e)),
    };
    match cancel_run(&vault_pb, &machine, &campaign, run).await {
        Ok(cancelled) => {
            let _ = app.emit(
                LAB_RUN_UPDATED_EVENT,
                LabRunUpdatedPayload {
                    vault: args.vault,
                    run: cancelled.clone(),
                    new_metrics_count: 0,
                },
            );
            Ok(ApiResult::ok(cancelled))
        }
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_run_decide(
    app: tauri::AppHandle,
    args: LabRunDecideArgs,
) -> Result<ApiResult<RunRecord>, String> {
    let vault_pb = PathBuf::from(&args.vault);
    let (_store, mut campaign, run) =
        match load_campaign_and_run(&args.vault, &args.campaign_id, &args.run_id) {
            Ok(triple) => triple,
            Err(e) => return Ok(map_err(e)),
        };
    let machine = resolve_machine(Some(&vault_pb), Some(&run.machine_id)).ok();
    match decide_run(
        &vault_pb,
        machine.as_ref(),
        &mut campaign,
        run,
        args.decision,
        args.summary,
    )
    .await
    {
        Ok(updated) => {
            let _ = app.emit(
                LAB_RUN_UPDATED_EVENT,
                LabRunUpdatedPayload {
                    vault: args.vault,
                    run: updated.clone(),
                    new_metrics_count: 0,
                },
            );
            Ok(ApiResult::ok(updated))
        }
        Err(e) => Ok(map_err(e)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn lab_metric_log(
    app: tauri::AppHandle,
    args: LabMetricLogArgs,
) -> Result<ApiResult<RunRecord>, String> {
    let (store, campaign, mut run) =
        match load_campaign_and_run(&args.vault, &args.campaign_id, &args.run_id) {
            Ok(triple) => triple,
            Err(e) => return Ok(map_err(e)),
        };
    let mut metrics = HashMap::new();
    for (k, v) in args.values {
        if v.is_finite() {
            metrics.insert(k.clone(), v);
            run.latest_metrics.insert(k, v);
        }
    }
    if metrics.is_empty() {
        return Ok(map_err(AppError::domain(
            "invalid_metric",
            "values must contain at least one finite number",
        )));
    }
    let pt = MetricPoint {
        step: args.step,
        at: now_rfc3339_millis(),
        metrics,
    };
    if let Err(e) = store
        .append_metrics(&run.campaign_id, &run.id, &[pt])
        .and_then(|_| store.save_run(&run))
        .and_then(|_| store.sync_run_to_table(&campaign, &run))
    {
        return Ok(map_err(e));
    }
    let _ = app.emit(
        LAB_RUN_UPDATED_EVENT,
        LabRunUpdatedPayload {
            vault: args.vault,
            run: run.clone(),
            new_metrics_count: 1,
        },
    );
    Ok(ApiResult::ok(run))
}

#[tauri::command]
#[specta::specta]
pub async fn lab_start_polling(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    vault: String,
) -> Result<ApiResult<()>, String> {
    start_poller(app, vault, window.label());
    Ok(ApiResult::ok(()))
}
