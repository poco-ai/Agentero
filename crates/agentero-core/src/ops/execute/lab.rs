//! Execution handlers for shared `machine_*`, `campaign_*`, `run_*`, and `metric_*` ops.

use super::{flag, text, Result};
use crate::error::AppError;
use crate::features::lab::machines::{
    load_machines, resolve_machine, update_machine_hardware, MachineProbe,
};
use crate::features::lab::model::{
    AutonomyMode, CampaignBudget, CampaignKind, MetricDirection, MetricPoint, PrimaryMetric,
    RunDecision,
};
use crate::features::lab::runner::{cancel_run, decide_run, poll_run, start_run, tail_run_logs};
use crate::features::lab::ssh::{exec_command, probe_machine};
use crate::features::lab::store::{
    CreateCampaignInput, LabStore, ProposeRunInput, UpdateCampaignInput,
};
use crate::time::now_rfc3339_millis;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;

pub(super) async fn execute_async(vault: &Path, name: &str, args: &Value) -> Result<Value> {
    let opt_vault = (!vault.as_os_str().is_empty()).then_some(vault);
    match name {
        "machine_list" => {
            let items: Vec<Value> = load_machines(opt_vault)?
                .into_iter()
                .map(serde_json::to_value)
                .collect::<std::result::Result<_, _>>()?;
            super::paginate(vault, args, items)
        }
        "machine_probe" => {
            let machines = if let Some(id) = args["machine"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                vec![resolve_machine(opt_vault, Some(id))?]
            } else {
                load_machines(opt_vault)?
            };
            let mut probes: Vec<MachineProbe> = Vec::with_capacity(machines.len());
            for m in machines {
                let probe = probe_machine(&m).await;
                if probe.online {
                    let summary = format_hardware_summary(&probe);
                    if !summary.is_empty() {
                        let _ = update_machine_hardware(&m.id, summary);
                    }
                }
                probes.push(probe);
            }
            Ok(json!({ "items": probes }))
        }
        "machine_exec" => {
            let cmd = text(args, "command")?;
            let machine = resolve_machine(opt_vault, args["machine"].as_str())?;
            let timeout = args["timeout"].as_u64().unwrap_or(120);
            let out = exec_command(
                &machine,
                args["workdir"].as_str(),
                args["env"].as_str(),
                cmd,
                timeout,
            )
            .await?;
            Ok(json!({
                "machine_id": out.machine_id,
                "workdir": out.workdir,
                "exit_code": out.exit_code,
                "stdout": out.stdout,
                "stderr": out.stderr,
                "location_header": out.location_header,
            }))
        }
        "run_start" => {
            let store = LabStore::new(vault.to_path_buf());
            let run = if let Some(run_id) = args["run"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let existing = resolve_run(&store, args["campaign"].as_str(), run_id)?;
                if existing.status.is_terminal() {
                    return Err(AppError::domain(
                        "run_terminal",
                        format!(
                            "Run {} is already {}",
                            existing.id,
                            existing.status.as_str()
                        ),
                    ));
                }
                existing
            } else {
                let campaign_id = text(args, "campaign")?;
                let title = text(args, "title")?;
                let command = text(args, "command")?;
                store.create_run(ProposeRunInput {
                    campaign_id: campaign_id.to_string(),
                    title: title.to_string(),
                    hypothesis: opt_str(args, "hypothesis"),
                    machine_id: opt_str(args, "machine"),
                    workdir: opt_str(args, "workdir"),
                    command: Some(command.to_string()),
                    gpus: args["gpus"].as_u64().unwrap_or(0) as u32,
                    use_worktree: args["worktree"].as_bool().unwrap_or(true),
                    params: args["params"].as_object().cloned().unwrap_or_default(),
                })?
            };
            let campaign = store.load_campaign(&run.campaign_id)?;
            let machine = resolve_machine(Some(vault), Some(&run.machine_id))?;
            let started = start_run(vault, &machine, &campaign, run).await?;
            Ok(json!({ "run": started }))
        }
        "run_status" => {
            let store = LabStore::new(vault.to_path_buf());
            let mut run = resolve_run(&store, args["campaign"].as_str(), text(args, "run")?)?;
            if flag(args, "refresh") && !run.status.is_terminal() {
                let campaign = store.load_campaign(&run.campaign_id)?;
                let machine = resolve_machine(Some(vault), Some(&run.machine_id))?;
                let delta = poll_run(vault, &machine, &campaign, run).await?;
                run = delta.run;
            }
            let metrics = store.read_metrics(&run.campaign_id, &run.id)?;
            Ok(json!({
                "run": run,
                "metrics_count": metrics.len(),
                "latest_metrics": run.latest_metrics,
                "summary": run.summary,
            }))
        }
        "run_logs" => {
            let store = LabStore::new(vault.to_path_buf());
            let run = resolve_run(&store, args["campaign"].as_str(), text(args, "run")?)?;
            let machine = resolve_machine(Some(vault), Some(&run.machine_id))?;
            let lines = args["lines"].as_u64().unwrap_or(100) as u32;
            let content = tail_run_logs(&machine, &run, lines).await?;
            Ok(json!({
                "run_id": run.id,
                "machine_id": run.machine_id,
                "text": content,
            }))
        }
        "run_cancel" => {
            let store = LabStore::new(vault.to_path_buf());
            let run = resolve_run(&store, args["campaign"].as_str(), text(args, "run")?)?;
            let campaign = store.load_campaign(&run.campaign_id)?;
            let machine = resolve_machine(Some(vault), Some(&run.machine_id))?;
            let cancelled = cancel_run(vault, &machine, &campaign, run).await?;
            Ok(json!({ "run": cancelled }))
        }
        "run_decide" => {
            let store = LabStore::new(vault.to_path_buf());
            let run = resolve_run(&store, args["campaign"].as_str(), text(args, "run")?)?;
            let mut campaign = store.load_campaign(&run.campaign_id)?;
            let decision = parse_decision(text(args, "decision")?)?;
            let machine = resolve_machine(Some(vault), Some(&run.machine_id)).ok();
            let updated = decide_run(
                vault,
                machine.as_ref(),
                &mut campaign,
                run,
                decision,
                opt_str(args, "summary"),
            )
            .await?;
            Ok(json!({
                "run": updated,
                "frontier_branch": campaign.frontier_branch,
            }))
        }
        _ => Err(AppError::domain(
            "unknown_tool",
            format!("Unknown async lab tool: {name}"),
        )),
    }
}

pub(super) fn execute_blocking(vault: &Path, name: &str, args: &Value) -> Result<Value> {
    let store = LabStore::new(vault.to_path_buf());
    match name {
        "campaign_list" => {
            let items: Vec<Value> = store
                .list_campaigns()?
                .into_iter()
                .map(serde_json::to_value)
                .collect::<std::result::Result<_, _>>()?;
            super::paginate(vault, args, items)
        }
        "campaign_get" => {
            let id = text(args, "campaign")?;
            let campaign = store.load_campaign(id)?;
            let runs = store.list_runs(id)?;
            Ok(json!({
                "campaign": campaign,
                "runs": runs,
                "results_table": LabStore::results_table_rel(id),
            }))
        }
        "campaign_create" => {
            let title = text(args, "title")?.to_string();
            let kind = match args["kind"].as_str().unwrap_or("ml") {
                "eln" => CampaignKind::Eln,
                _ => CampaignKind::Ml,
            };
            let autonomy = parse_autonomy(args["autonomy"].as_str().unwrap_or("copilot"));
            let primary_metric = opt_str(args, "metric").map(|name| PrimaryMetric {
                name,
                direction: match args["direction"].as_str() {
                    Some("lower") => MetricDirection::Lower,
                    _ => MetricDirection::Higher,
                },
                baseline: args["baseline"].as_f64(),
                target: args["target"].as_f64(),
            });
            let campaign = store.create_campaign(CreateCampaignInput {
                id: opt_str(args, "id"),
                title,
                goal: opt_str(args, "goal"),
                kind,
                autonomy,
                primary_metric,
                default_machine: opt_str(args, "machine"),
                allowed_machines: super::strings(args, "allowed_machines"),
                repo_path: opt_str(args, "repo"),
                base_branch: opt_str(args, "branch"),
                env_cmd: opt_str(args, "env"),
                linked_papers: super::strings(args, "papers"),
                linked_notes: super::strings(args, "notes"),
                budget: CampaignBudget {
                    max_runs: args["max_runs"].as_u64().map(|v| v as u32),
                    max_duration_mins: None,
                },
                locale: None,
            })?;
            Ok(json!({
                "results_table": LabStore::results_table_rel(&campaign.id),
                "campaign": campaign,
            }))
        }
        "campaign_update" => {
            let id = text(args, "campaign")?;
            let updated = store.update_campaign(
                id,
                UpdateCampaignInput {
                    title: opt_str(args, "title"),
                    goal: opt_str(args, "goal"),
                    autonomy: args["autonomy"].as_str().map(parse_autonomy),
                    default_machine: opt_str(args, "machine"),
                    repo_path: opt_str(args, "repo"),
                    base_branch: opt_str(args, "branch"),
                    env_cmd: opt_str(args, "env"),
                    agent_session_id: opt_str(args, "agent_session_id"),
                    budget: args["max_runs"].as_u64().map(|v| CampaignBudget {
                        max_runs: Some(v as u32),
                        max_duration_mins: None,
                    }),
                    ..Default::default()
                },
            )?;
            Ok(json!({ "campaign": updated }))
        }
        "run_propose" => {
            let campaign_id = text(args, "campaign")?.to_string();
            let title = text(args, "title")?.to_string();
            let run = store.create_run(ProposeRunInput {
                campaign_id,
                title,
                hypothesis: opt_str(args, "hypothesis"),
                machine_id: opt_str(args, "machine"),
                workdir: opt_str(args, "workdir"),
                command: opt_str(args, "command"),
                gpus: args["gpus"].as_u64().unwrap_or(0) as u32,
                use_worktree: args["worktree"].as_bool().unwrap_or(true),
                params: args["params"].as_object().cloned().unwrap_or_default(),
            })?;
            Ok(json!({ "run": run }))
        }
        "run_list" => {
            let mut runs = if let Some(c) = opt_str(args, "campaign") {
                store.list_runs(&c)?
            } else {
                store.list_all_runs()?
            };
            if let Some(status) = opt_str(args, "status") {
                runs.retain(|r| r.status.as_str() == status);
            }
            let items: Vec<Value> = runs
                .into_iter()
                .map(serde_json::to_value)
                .collect::<std::result::Result<_, _>>()?;
            super::paginate(vault, args, items)
        }
        "metric_log" => {
            let mut run = resolve_run(&store, args["campaign"].as_str(), text(args, "run")?)?;
            let campaign = store.load_campaign(&run.campaign_id)?;
            let step = args["step"]
                .as_f64()
                .ok_or_else(|| super::usage("Missing numeric step"))?;
            let obj = args["values"]
                .as_object()
                .ok_or_else(|| super::usage("Missing values object"))?;
            let mut metrics = HashMap::new();
            for (k, v) in obj {
                if let Some(num) = v.as_f64().filter(|n| n.is_finite()) {
                    metrics.insert(k.clone(), num);
                    run.latest_metrics.insert(k.clone(), num);
                }
            }
            if metrics.is_empty() {
                return Err(super::usage(
                    "values must contain at least one finite number",
                ));
            }
            let pt = MetricPoint {
                step,
                at: now_rfc3339_millis(),
                metrics: metrics.clone(),
            };
            store.append_metrics(&run.campaign_id, &run.id, &[pt])?;
            store.save_run(&run)?;
            store.sync_run_to_table(&campaign, &run)?;
            Ok(json!({
                "run_id": run.id,
                "step": step,
                "metrics": metrics,
            }))
        }
        _ => Err(AppError::domain(
            "unknown_tool",
            format!("Unknown lab tool: {name}"),
        )),
    }
}

fn resolve_run(
    store: &LabStore,
    campaign_opt: Option<&str>,
    run_id: &str,
) -> Result<crate::features::lab::model::RunRecord> {
    if let Some(c) = campaign_opt.map(str::trim).filter(|s| !s.is_empty()) {
        store.load_run(c, run_id)
    } else {
        store.find_run(run_id)
    }
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_autonomy(raw: &str) -> AutonomyMode {
    match raw.trim().to_ascii_lowercase().as_str() {
        "eln" => AutonomyMode::Eln,
        "autoresearch" | "auto_research" | "auto" => AutonomyMode::AutoResearch,
        _ => AutonomyMode::Copilot,
    }
}

fn parse_decision(raw: &str) -> Result<RunDecision> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "keep" => Ok(RunDecision::Keep),
        "discard" => Ok(RunDecision::Discard),
        "pending" => Ok(RunDecision::Pending),
        _ => Err(super::usage(format!("Invalid decision: {raw}"))),
    }
}

fn format_hardware_summary(probe: &MachineProbe) -> String {
    let mut parts = Vec::new();
    if !probe.gpus.is_empty() {
        let name = probe.gpus[0].name.as_str();
        let mem_gb = (probe.gpus[0].mem_total_mb as f64 / 1024.0).round() as u64;
        parts.push(format!("{}x {} {}GB", probe.gpus.len(), name, mem_gb));
    }
    if let Some(cpus) = probe.cpus {
        parts.push(format!("{cpus}C"));
    }
    if let Some(mem_mb) = probe.mem_total_mb {
        parts.push(format!("{}G RAM", (mem_mb as f64 / 1024.0).round() as u64));
    }
    parts.join(" · ")
}

#[allow(dead_code)]
fn _empty_map() -> Map<String, Value> {
    Map::new()
}
