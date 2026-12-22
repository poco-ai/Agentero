//! Tauri commands for configuring the built-in Agentero Harness.

use crate::core::blocking::run_blocking;
use crate::core::error::CommandError;
use crate::features::agent::harness::{
    self, AgentSettings, HarnessMemoryPathsDto, HarnessSettingsDto, HarnessSettingsPatch,
};
use crate::features::agent::models::AGENTERO_AGENT_ID;
use crate::features::agent::{AgentQueryPool, AgentWarmGate, AgentWarmPool};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn agent_harness_settings_get(
    pool: State<'_, Arc<AgentWarmPool>>,
    warm_gate: State<'_, AgentWarmGate>,
) -> Result<HarnessSettingsDto, CommandError> {
    let settings = AgentSettings::load();
    let (status, changed) = harness::sync_credits_key(false).await.unwrap_or_default();
    if changed {
        pool.discard_agent(AGENTERO_AGENT_ID);
        warm_gate.clear(AGENTERO_AGENT_ID);
    }
    Ok(harness::build_settings_dto(&settings, &status))
}

#[tauri::command]
pub async fn agent_harness_settings_set(
    pool: State<'_, Arc<AgentWarmPool>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    warm_gate: State<'_, AgentWarmGate>,
    patch: HarnessSettingsPatch,
) -> Result<HarnessSettingsDto, CommandError> {
    let settings = harness::apply_patch(patch).map_err(CommandError::from)?;
    pool.discard_agent(AGENTERO_AGENT_ID);
    queries.discard_agent(AGENTERO_AGENT_ID);
    warm_gate.clear(AGENTERO_AGENT_ID);
    let status = harness::sync_credits_key(false)
        .await
        .map(|(s, _)| s)
        .unwrap_or_default();
    Ok(harness::build_settings_dto(&settings, &status))
}

#[tauri::command]
pub async fn agent_harness_refresh_credits(
    pool: State<'_, Arc<AgentWarmPool>>,
    queries: State<'_, Arc<AgentQueryPool>>,
    warm_gate: State<'_, AgentWarmGate>,
) -> Result<HarnessSettingsDto, CommandError> {
    let settings = AgentSettings::load();
    let (status, _) = harness::sync_credits_key(true)
        .await
        .map_err(CommandError::from)?;
    pool.discard_agent(AGENTERO_AGENT_ID);
    queries.discard_agent(AGENTERO_AGENT_ID);
    warm_gate.clear(AGENTERO_AGENT_ID);
    Ok(harness::build_settings_dto(&settings, &status))
}

#[tauri::command]
pub async fn agent_harness_list_models() -> Result<Vec<String>, CommandError> {
    harness::list_available_models()
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn agent_harness_memory_paths(
    vault_path: Option<String>,
    ensure_user_profile: Option<bool>,
) -> Result<HarnessMemoryPathsDto, CommandError> {
    let ensure = ensure_user_profile.unwrap_or(false);
    run_blocking(move || {
        harness::resolve_memory_paths(vault_path.as_deref(), ensure).map_err(CommandError::from)
    })
    .await
}
