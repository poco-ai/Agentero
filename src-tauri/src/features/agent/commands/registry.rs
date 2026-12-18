//! Registry / catalog / lifecycle Tauri commands.

use super::AgentUserAgentResponse;
use crate::core::blocking::run_blocking;
use crate::core::error::{AppError, CommandError};
use crate::features::agent::models::{
    AgentListResponse, AgentOnly, AgentSkill, CatalogScanResponse, ProbeResult, UpsertAgentRequest,
};
use crate::features::agent::remote_host::RemoteAgentHosts;
use crate::features::agent::service::{self, emit_registry_changed};
use crate::features::agent::tauri_host::TauriAgentHost;
use crate::features::agent::{list_agent_skills, probe_agent, AgentRegistry};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

#[tauri::command]
pub async fn agent_list_agents(app: AppHandle) -> Result<AgentListResponse, CommandError> {
    run_blocking(
        move || match service::list_agents(&app.state::<AgentRegistry>()) {
            Ok(s) => Ok(s),
            Err(e) => Err(CommandError::from(e)),
        },
    )
    .await
}

#[tauri::command]
pub async fn agent_list_skills(
    remote_registry: State<'_, Arc<dyn RemoteAgentHosts>>,
    vault_path: Option<String>,
) -> Result<Vec<AgentSkill>, CommandError> {
    let remote_target = match remote_registry.resolve_target(vault_path.as_deref()).await {
        Ok(target) => target,
        Err(e) => return Err(CommandError::from(e)),
    };
    if let Some(remote) = remote_target {
        if let Err(e) = remote.ensure_vault_skills(None).await {
            return Err(CommandError::from(e));
        }
        if let Err(e) = remote.materialize_skills().await {
            return Err(CommandError::from(e));
        }
        let work_root = remote.work_root().to_string_lossy().to_string();
        return Ok(list_agent_skills(Some(&work_root)));
    }
    Ok(list_agent_skills(vault_path.as_deref()))
}

#[tauri::command]
pub async fn agent_scan_catalog(app: AppHandle) -> Result<CatalogScanResponse, CommandError> {
    run_blocking(
        move || match service::scan_catalog(&app.state::<AgentRegistry>()) {
            Ok(s) => Ok(s),
            Err(e) => Err(CommandError::from(e)),
        },
    )
    .await
}

/// Scan catalog and compare installed CLI versions against silent-update
/// targets (npm latest). Settings shows Upgrade only when
/// `updateAvailable === true`. Network / `--version` I/O runs on a worker.
#[tauri::command]
pub async fn agent_check_catalog_updates(
    registry: State<'_, AgentRegistry>,
) -> Result<CatalogScanResponse, CommandError> {
    let mut scan = match service::scan_catalog(registry.inner()) {
        Ok(s) => s,
        Err(e) => return Err(CommandError::from(e)),
    };
    let (proxy_enabled, proxy_url) = registry.proxy_settings().unwrap_or_default();
    let scan = tokio::task::spawn_blocking(move || {
        crate::features::agent::registry::version_check::enrich_catalog_updates(
            &mut scan,
            proxy_enabled,
            &proxy_url,
        );
        scan
    })
    .await
    .map_err(|e| format!("catalog update check join error: {e}"))?;
    Ok(scan)
}

#[tauri::command]
pub fn agent_upsert_agent(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    request: UpsertAgentRequest,
) -> Result<AgentOnly, CommandError> {
    match registry.upsert(request) {
        Ok(agent) => {
            emit_registry_changed(&TauriAgentHost::new(app));
            Ok(AgentOnly { agent })
        }
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub fn agent_ensure_catalog(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    template_id: String,
    set_default: bool,
) -> Result<AgentOnly, CommandError> {
    match service::ensure_catalog(
        &TauriAgentHost::new(app),
        registry.inner(),
        &template_id,
        set_default,
    ) {
        Ok(agent) => Ok(agent),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub fn agent_remove_agent(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    id: String,
) -> Result<crate::core::json::JsonValue, CommandError> {
    match registry.remove(&id) {
        Ok(()) => {
            emit_registry_changed(&TauriAgentHost::new(app));
            Ok(crate::core::json::JsonValue::null())
        }
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub fn agent_set_default(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    id: Option<String>,
) -> Result<AgentListResponse, CommandError> {
    match registry.set_default(id) {
        Ok(s) => {
            emit_registry_changed(&TauriAgentHost::new(app));
            Ok(service::list_from_state(s))
        }
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub fn agent_set_user_agent(
    registry: State<'_, AgentRegistry>,
    user_agent: String,
    user_agent_provider_ids: String,
) -> Result<AgentUserAgentResponse, CommandError> {
    match registry.set_user_agent(user_agent, user_agent_provider_ids) {
        Ok(s) => Ok(AgentUserAgentResponse {
            user_agent: s.user_agent,
            user_agent_provider_ids: s.user_agent_provider_ids,
        }),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[tauri::command]
pub async fn agent_probe(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    id: String,
) -> Result<ProbeResult, CommandError> {
    let desc = match registry.get(&id) {
        Ok(d) => d,
        Err(e) => return Err(CommandError::from(e)),
    };
    // Built-in agents have no ACP process to probe; report them ready.
    if crate::features::agent::models::is_builtin_template(&desc.template) {
        let result = crate::features::agent::models::builtin_probe_result(&desc);
        let _ = registry.apply_probe_result(&id, &result);
        emit_registry_changed(&TauriAgentHost::new(app));
        return Ok(result);
    }
    if !desc.available {
        let result = ProbeResult {
            agent_id: id.clone(),
            available: false,
            steering_supported: false,
            agent_name: None,
            protocol_version: None,
            error: desc
                .last_error
                .or_else(|| Some(format!("command `{}` not found on PATH", desc.command))),
            session_capabilities: None,
        };
        let _ = registry.apply_probe_result(&id, &result);
        emit_registry_changed(&TauriAgentHost::new(app));
        return Ok(result);
    }
    let result = probe_agent(&desc, None).await;
    let _ = registry.apply_probe_result(&id, &result);
    emit_registry_changed(&TauriAgentHost::new(app));
    Ok(result)
}

/// Request cooperative cancellation of an in-flight tool lifecycle run; the
/// Host supervision loop kills the installer child process.
#[tauri::command]
pub fn agent_lifecycle_cancel(task_id: String) -> Result<bool, CommandError> {
    crate::features::agent::registry::lifecycle::request_lifecycle_cancel(&task_id);
    Ok(true)
}

/// Silently install, update or uninstall a catalog Agent CLI (and ACP adapter
/// when needed). Uninstall also removes the registry entry on success.
///
/// Replaces the old terminal confirm-then-run helper. Platform scripts mirror
/// CC Switch: official installer first, npm fallback; GUI apps inject the
/// login-shell PATH on macOS/Linux. UI must not pass free-form shell — only known
/// template ids and `install` | `update` | `uninstall`.
///
/// Blocking work runs on a worker thread so the async runtime is not stalled.
#[tauri::command]
pub async fn agent_run_tool_lifecycle(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    template_id: String,
    action: String,
    task_id: Option<String>,
) -> Result<crate::core::json::JsonValue, CommandError> {
    use crate::features::agent::registry::lifecycle::{
        run_template_lifecycle, ToolLifecycleAction,
    };

    let action_label = action.clone();
    let action = match ToolLifecycleAction::parse(&action) {
        Ok(a) => a,
        Err(e) => return Err(CommandError::from(AppError::message(e))),
    };
    let (proxy_enabled, proxy_url) = registry.proxy_settings().unwrap_or_default();
    let template_id_for_log = template_id.clone();
    let task_id_for_worker = task_id.clone();
    let host_for_worker = TauriAgentHost::new(app.clone());
    let app_for_emit = app;
    let result = tokio::task::spawn_blocking(move || {
        run_template_lifecycle(
            &template_id,
            action,
            Some(&host_for_worker),
            task_id_for_worker.as_deref(),
            proxy_enabled,
            &proxy_url,
        )
    })
    .await
    .map_err(|e| format!("tool lifecycle task join error: {e}"))?;
    if let Some(task_id) = task_id.as_deref() {
        crate::features::agent::registry::lifecycle::clear_lifecycle_cancel(task_id);
    }

    match result {
        Ok(()) => {
            // Refresh the catalog descriptor after managed installs so dynamic
            // commands (such as Antigravity's managed absolute path) are used
            // immediately by the next probe.
            if template_id_for_log == "antigravity-acp" {
                if let Err(e) = registry.ensure_catalog_agent(&template_id_for_log, false) {
                    log::warn!(
                        target: "agentero::agent",
                        "tool_lifecycle descriptor refresh failed template={template_id_for_log}: {e}"
                    );
                }
            }
            // Uninstall removed binaries; drop the registry entry too so the
            // row goes back to "not installed" (never leave a stale entry).
            if matches!(action, ToolLifecycleAction::Uninstall) {
                if let Err(e) = registry.remove_catalog_template(&template_id_for_log) {
                    return Err(CommandError::from(e));
                }
            }
            log::info!(
                target: "agentero::agent",
                "tool_lifecycle ok template={template_id_for_log} action={action_label}"
            );
            emit_registry_changed(&TauriAgentHost::new(app_for_emit));
            Ok(crate::core::json::JsonValue::null())
        }
        Err(e) => {
            log::warn!(
                target: "agentero::agent",
                "tool_lifecycle failed template={template_id_for_log} action={action_label}: {e}"
            );
            Err(CommandError::from(AppError::message(e)))
        }
    }
}

/// Silently uninstall only the host CLI, only the ACP adapter, or both for a
/// catalog template. Like `agent_run_tool_lifecycle`, the Host scopes the work
/// from PATH/state — the UI only passes a known template id and scope.
#[tauri::command]
pub async fn agent_run_partial_uninstall(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    template_id: String,
    scope: String,
    task_id: Option<String>,
) -> Result<crate::core::json::JsonValue, CommandError> {
    use crate::features::agent::registry::lifecycle::{
        run_partial_template_uninstall, UninstallScope,
    };

    let scope_label = scope.clone();
    let scope = match UninstallScope::parse(&scope) {
        Ok(s) => s,
        Err(e) => return Err(CommandError::from(AppError::message(e))),
    };
    let (proxy_enabled, proxy_url) = registry.proxy_settings().unwrap_or_default();
    let template_id_for_log = template_id.clone();
    let task_id_for_worker = task_id.clone();
    let host_for_worker = TauriAgentHost::new(app.clone());
    let app_for_emit = app;
    let result = tokio::task::spawn_blocking(move || {
        run_partial_template_uninstall(
            &template_id,
            scope,
            Some(&host_for_worker),
            task_id_for_worker.as_deref(),
            proxy_enabled,
            &proxy_url,
        )
    })
    .await
    .map_err(|e| format!("partial uninstall task join error: {e}"))?;
    if let Some(task_id) = task_id.as_deref() {
        crate::features::agent::registry::lifecycle::clear_lifecycle_cancel(task_id);
    }

    match result {
        Ok(()) => {
            // Removing the host binary or everything means the registry entry is
            // stale; drop it. Removing only the ACP adapter keeps the host usable.
            if matches!(scope, UninstallScope::Agent | UninstallScope::All) {
                if let Err(e) = registry.remove_catalog_template(&template_id_for_log) {
                    return Err(CommandError::from(e));
                }
            }
            log::info!(
                target: "agentero::agent",
                "partial_uninstall ok template={template_id_for_log} scope={scope_label}"
            );
            emit_registry_changed(&TauriAgentHost::new(app_for_emit));
            Ok(crate::core::json::JsonValue::null())
        }
        Err(e) => {
            log::warn!(
                target: "agentero::agent",
                "partial_uninstall failed template={template_id_for_log} scope={scope_label}: {e}"
            );
            Err(CommandError::from(AppError::message(e)))
        }
    }
}

/// What a silent uninstall of this template would remove (npm commands and
/// managed dirs); null when the template has no managed uninstall.
#[tauri::command]
pub fn agent_tool_uninstall_info(
    template_id: String,
) -> Result<Option<crate::features::agent::registry::lifecycle::UninstallInfo>, CommandError> {
    Ok(crate::features::agent::registry::lifecycle::uninstall_info(
        &template_id,
    ))
}

/// Ensure catalog agent is registered, then run ACP initialize probe.
#[tauri::command]
pub async fn agent_probe_catalog(
    app: AppHandle,
    registry: State<'_, AgentRegistry>,
    template_id: String,
) -> Result<ProbeResult, CommandError> {
    match service::probe_catalog(&TauriAgentHost::new(app), registry.inner(), &template_id).await {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}
