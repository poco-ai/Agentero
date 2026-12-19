//! Lab service: poller loop, Delta Briefing builder, and vault helpers.

use crate::core::vault_session::VaultHolders;
use crate::features::events_contract::{emit_window, LabRunUpdatedEvent, LabWakeupEvent};
use agentero_core::error::AppError;
use agentero_core::features::lab::machines::resolve_machine;
use agentero_core::features::lab::model::{
    AutonomyMode, CampaignRecord, MetricDirection, RunRecord, RunStatus,
};
use agentero_core::features::lab::runner::poll_run;
use agentero_core::features::lab::store::LabStore;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

pub const LAB_RUN_UPDATED_EVENT: &str = "lab:run-updated";
pub const LAB_WAKEUP_EVENT: &str = "lab:wakeup";

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabRunUpdatedPayload {
    pub vault: String,
    pub run: RunRecord,
    pub new_metrics_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LabWakeupPayload {
    pub vault: String,
    pub campaign_id: String,
    pub campaign_title: String,
    pub run_id: String,
    pub autonomy: AutonomyMode,
    pub status: RunStatus,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    pub briefing: String,
}

static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

fn active_pollers() -> &'static Mutex<HashSet<String>> {
    static POLLERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    POLLERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Stop all Lab experiment pollers during application exit.
pub(crate) fn shutdown_all() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    active_pollers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// Emit `lab:run-updated` consistently as a window-scoped event to every
/// workspace window currently holding `vault_str`.
pub(super) async fn emit_lab_run_updated(
    app: &tauri::AppHandle,
    vault_str: &str,
    run: &RunRecord,
    new_metrics_count: usize,
) -> Vec<(String, String)> {
    let key = crate::core::vault_session::holder_key(vault_str).await;
    let windows = app.state::<VaultHolders>().workspaces_for(&key);
    for (label, vault) in &windows {
        let _ = emit_window(
            app,
            label,
            &LabRunUpdatedEvent(LabRunUpdatedPayload {
                vault: vault.clone(),
                run: run.clone(),
                new_metrics_count,
            }),
        );
    }
    windows
}

/// Start one background poller per local vault root (idempotent).
pub async fn start_poller(app: tauri::AppHandle, vault: String, window: String) {
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return;
    }
    let trimmed = vault.trim().to_string();
    if trimmed.is_empty() {
        return;
    }
    let key = crate::features::jobs::canonicalize_async(Path::new(&trimmed))
        .await
        .to_string_lossy()
        .into_owned();
    if !app
        .state::<VaultHolders>()
        .register_lab(&key, &window, vault)
    {
        return;
    }
    {
        let mut guard = active_pollers().lock().unwrap_or_else(|e| e.into_inner());
        if !guard.insert(key.clone()) {
            return;
        }
    }

    tauri::async_runtime::spawn(async move {
        let vault_path = PathBuf::from(&key);
        loop {
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                return;
            }
            let had_running = poll_vault_once(&app, &key, &vault_path).await;
            if !had_running {
                // Check while holding the registration lock so a simultaneous
                // restart either keeps this poller alive or creates the next.
                let mut guard = active_pollers().lock().unwrap_or_else(|e| e.into_inner());
                let holders = app.state::<VaultHolders>();
                if !holders.is_held(&key) || holders.workspaces_for(&key).is_empty() {
                    guard.remove(&key);
                    return;
                }
            }
            let delay = if had_running {
                std::time::Duration::from_secs(4)
            } else {
                std::time::Duration::from_secs(15)
            };
            tokio::time::sleep(delay).await;
        }
    });
}

/// Detach this window's Lab listener registration without releasing its vault hold.
pub async fn stop_poller(app: &tauri::AppHandle, vault: &str, window: &str) {
    let trimmed = vault.trim();
    if trimmed.is_empty() {
        return;
    }
    let key = crate::features::jobs::canonicalize_async(Path::new(trimmed))
        .await
        .to_string_lossy()
        .into_owned();
    app.state::<VaultHolders>().unregister_lab(&key, window);
}

async fn poll_vault_once(app: &tauri::AppHandle, vault_str: &str, vault_path: &Path) -> bool {
    if !vault_path.is_dir() {
        return false;
    }
    let store = LabStore::new(vault_path.to_path_buf());
    let Ok(campaigns) = store.list_campaigns() else {
        return false;
    };

    let mut had_running = false;
    for campaign in campaigns {
        let Ok(runs) = store.list_runs(&campaign.id) else {
            continue;
        };
        for run in runs {
            if run.status != RunStatus::Running {
                continue;
            }
            had_running = true;
            let Ok(machine) = resolve_machine(Some(vault_path), Some(&run.machine_id)) else {
                continue;
            };
            match poll_run(vault_path, &machine, &campaign, run).await {
                Ok(delta) => {
                    if delta.new_metrics_count > 0 || delta.became_terminal {
                        let windows = emit_lab_run_updated(
                            app,
                            vault_str,
                            &delta.run,
                            delta.new_metrics_count,
                        )
                        .await;
                        // All workspaces observe the run, but only one may
                        // continue it with a new Agent request.
                        let Some((label, vault)) = windows.last() else {
                            continue;
                        };
                        if !delta.became_terminal {
                            continue;
                        }
                        let briefing = build_wakeup_briefing(&store, &campaign, &delta.run);
                        let _ = emit_window(
                            app,
                            label,
                            &LabWakeupEvent(LabWakeupPayload {
                                vault: vault.clone(),
                                campaign_id: campaign.id.clone(),
                                campaign_title: campaign.title.clone(),
                                run_id: delta.run.id.clone(),
                                autonomy: campaign.autonomy,
                                status: delta.run.status,
                                agent_session_id: campaign.agent_session_id.clone(),
                                briefing,
                            }),
                        );
                    }
                }
                Err(err) => {
                    log::debug!(target: "agentero::lab", "poll error: {err}");
                }
            }
        }
    }
    had_running
}

pub fn build_wakeup_briefing(
    store: &LabStore,
    campaign: &CampaignRecord,
    run: &RunRecord,
) -> String {
    let mut lines = Vec::new();
    lines.push(format!(
        "[Lab Wakeup] Campaign \"{}\" ({}) — Run `{}` finished with status `{}`.",
        campaign.title,
        campaign.id,
        run.id,
        run.status.as_str()
    ));
    if let Some(goal) = &campaign.goal {
        lines.push(format!("Goal: {goal}"));
    }
    if let Some(h) = &run.hypothesis {
        lines.push(format!("Hypothesis: {h}"));
    }
    if let Some(rc) = run.exit_code {
        lines.push(format!("Exit code: {rc}"));
    }
    if !run.latest_metrics.is_empty() {
        let mut keys: Vec<_> = run.latest_metrics.keys().collect();
        keys.sort();
        let pairs: Vec<String> = keys
            .into_iter()
            .map(|k| format!("{k}={:.4}", run.latest_metrics[k]))
            .collect();
        lines.push(format!("Latest metrics: {}", pairs.join(", ")));
    }
    if let Some(pm) = &campaign.primary_metric {
        if let Some(val) = run.latest_metrics.get(&pm.name) {
            let dir = match pm.direction {
                MetricDirection::Higher => "higher is better",
                MetricDirection::Lower => "lower is better",
            };
            let vs_base = pm
                .baseline
                .map(|b| format!(" (delta vs baseline {b:.4}: {:+.4})", val - b))
                .unwrap_or_default();
            lines.push(format!(
                "Primary metric `{}` ({dir}): {val:.4}{vs_base}",
                pm.name
            ));
        }
    }
    if let Ok(Some(md)) = store.read_run_markdown(&campaign.id, &run.id) {
        let excerpt: String = md.chars().take(1200).collect();
        lines.push(format!("\nRun summary (RUN.md):\n{excerpt}"));
    }
    if let Ok(all_runs) = store.list_runs(&campaign.id) {
        if let Some(max_runs) = campaign.budget.max_runs {
            let finished = all_runs.iter().filter(|r| r.status.is_terminal()).count();
            lines.push(format!(
                "\nBudget used: {finished}/{max_runs} completed runs."
            ));
        }
    }
    match campaign.autonomy {
        AutonomyMode::Copilot => {
            lines.push(format!(
                "\nNext step (Copilot mode): Review `experiments/{}/results.table.json` and linked papers/notes, decide `keep` or `discard` via `agentero run decide {} --decision ...`, update `experiments/{}/STUDY.md` if insightful, and use `agentero run propose` to queue the next hypothesis for user approval.",
                campaign.id, run.id, campaign.id
            ));
        }
        AutonomyMode::AutoResearch => {
            lines.push(format!(
                "\nNext step (AutoResearch mode): Evaluate the run against the primary metric and budget, record `agentero run decide {} --decision keep|discard`, update `experiments/{}/STUDY.md`, and if budget remains and target is not yet reached, launch the next experiment with `agentero run start`.",
                run.id, campaign.id
            ));
        }
        AutonomyMode::Eln => {}
    }
    lines.join("\n")
}

pub fn load_campaign_and_run(
    vault: &str,
    campaign_id: &str,
    run_id: &str,
) -> Result<(LabStore, CampaignRecord, RunRecord), AppError> {
    let store = LabStore::new(PathBuf::from(vault));
    let campaign = store.load_campaign(campaign_id)?;
    let run = store.load_run(campaign_id, run_id)?;
    Ok((store, campaign, run))
}
