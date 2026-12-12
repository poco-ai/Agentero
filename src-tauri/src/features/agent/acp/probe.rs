use crate::features::agent::acp::client::{
    acp_err, acp_terminals, agent_spawn_cwd, agentero_acp_builder, client_initialize_request,
    to_acp_agent,
};
use crate::features::agent::acp::interaction::permission_response;
use crate::features::agent::budget::ACP_INITIALIZE_TIMEOUT;
use crate::features::agent::doctor::{diagnose_claude_auth, diagnose_codex_auth, CodexAuthStatus};
use crate::features::agent::models::{AcpSessionCapabilities, AgentDescriptor, ProbeResult};
use crate::features::agent::registry::templates::{agent_policy, HostCli};
use agent_client_protocol::v1::schema::{
    AuthState, AuthStatusRequest, Meta, RequestPermissionRequest,
};
use agent_client_protocol::{v1::ConnectionTo, Agent};
use std::sync::{Arc, Mutex};
use tauri::Manager;

#[derive(Clone)]
struct ProbeCapabilities {
    auth: Option<AuthState>,
    name: String,
    version: String,
    session: AcpSessionCapabilities,
    steering_supported: bool,
}

pub(crate) fn steering_supported_from_meta(meta: Option<&Meta>) -> bool {
    meta.and_then(|meta| meta.get("steering"))
        .and_then(|steering| steering.get("supported"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

/// Parse `_meta.steering.supported` from `initialize` and sync the registry if it changed.
pub(crate) fn sync_steering_capability(
    app: &tauri::AppHandle,
    agent_id: &str,
    meta: Option<&Meta>,
) -> bool {
    let supported = steering_supported_from_meta(meta);
    if let Some(reg) = app.try_state::<crate::features::agent::AgentRegistry>() {
        if reg
            .set_supports_steering(agent_id, supported)
            .unwrap_or(false)
        {
            crate::features::agent::service::emit_registry_changed(app);
        }
    }
    supported
}

/// Spawn agent, initialize ACP, report agent info. Does not send a user prompt.
/// When `remote` is set, the agent process is launched on the remote host (SSH).
pub async fn probe_agent(
    desc: &AgentDescriptor,
    remote: Option<&dyn crate::features::agent::remote_host::RemoteAgentLaunch>,
) -> ProbeResult {
    let agent_id = desc.id.clone();
    // Unix probes use scratch (or the remote vault) instead of inheriting `/`
    // from LaunchServices. Windows probes skip the cwd wrapper: a probe never
    // runs a prompt, so it does not need the working directory. The launch is
    // still guarded — `local_launch_command` applies the acp-wrap process-tree
    // wrapper on Windows regardless of cwd.
    let cwd = if cfg!(windows) {
        Ok(None)
    } else {
        agent_spawn_cwd(remote, None).map(Some)
    };
    let acp = match cwd.and_then(|cwd| to_acp_agent(desc, cwd.as_deref(), remote)) {
        Ok(a) => a,
        Err(e) => {
            return ProbeResult {
                agent_id,
                available: false,
                steering_supported: false,
                agent_name: None,
                protocol_version: None,
                error: Some(e.to_string()),
                session_capabilities: None,
            };
        }
    };

    let captured: Arc<Mutex<Option<ProbeCapabilities>>> = Arc::new(Mutex::new(None));
    let captured_clone = captured.clone();
    let check_auth = remote.is_none() && agent_policy(&desc.template).auth_probe.is_some();
    let terminals = acp_terminals(None);

    let auth_budget = std::time::Duration::from_secs(2);
    let connect = agentero_acp_builder!(terminals)
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                let _ = responder.respond(permission_response(&request, false));
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp, {
            let captured = captured_clone;
            move |connection: ConnectionTo<Agent>| async move {
                let init = connection
                    .send_request(client_initialize_request())
                    .block_task()
                    .await
                    .map_err(|e| acp_err(format!("initialize failed: {e}")))?;

                let name = init
                    .agent_info
                    .as_ref()
                    .map(|i| i.name.clone())
                    .unwrap_or_else(|| "unknown".into());
                let version = format!("{:?}", init.protocol_version);
                let session_caps = {
                    let sc = &init.agent_capabilities.session_capabilities;
                    AcpSessionCapabilities {
                        list: sc.list.is_some(),
                        resume: sc.resume.is_some(),
                        load: init.agent_capabilities.load_session,
                        delete: sc.delete.is_some(),
                        fork: sc.fork.is_some(),
                    }
                };
                let auth = if check_auth && init.agent_capabilities.auth.status.is_some() {
                    tokio::time::timeout(
                        auth_budget,
                        connection
                            .send_request(AuthStatusRequest::new())
                            .block_task(),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .map(|reply| reply.state)
                } else {
                    None
                };
                if let Ok(mut g) = captured.lock() {
                    *g = Some(ProbeCapabilities {
                        auth,
                        name,
                        version,
                        session: session_caps,
                        steering_supported: steering_supported_from_meta(init.meta.as_ref()),
                    });
                }
                Ok(())
            }
        });

    let result = match tokio::time::timeout(ACP_INITIALIZE_TIMEOUT + auth_budget, connect).await {
        Ok(r) => r,
        Err(_) => {
            return ProbeResult {
                agent_id,
                available: false,
                steering_supported: false,
                agent_name: None,
                protocol_version: None,
                error: Some(format!(
                    "probe timed out after {}s (check Agent proxy / network)",
                    ACP_INITIALIZE_TIMEOUT.as_secs()
                )),
                session_capabilities: None,
            };
        }
    };

    match result {
        Ok(()) => {
            let info = captured.lock().ok().and_then(|g| g.clone());
            match info {
                Some(capabilities) => {
                    // ACP adapters initialize fine without host-CLI auth, so OAuth-gated
                    // templates get an explicit login-status probe of their own.
                    if remote.is_none() {
                        let policy = agent_policy(&desc.template);
                        let unauthenticated = match capabilities.auth {
                            Some(AuthState::Unauthenticated) => true,
                            Some(AuthState::Authenticated | AuthState::NotRequired) => false,
                            _ => match policy.auth_probe {
                                Some(HostCli::Codex) => {
                                    diagnose_codex_auth(desc).await.status
                                        == CodexAuthStatus::Unauthenticated
                                }
                                Some(HostCli::Claude) => {
                                    diagnose_claude_auth(desc).await.status
                                        == CodexAuthStatus::Unauthenticated
                                }
                                None => false,
                            },
                        };
                        if unauthenticated {
                            let host = match policy.auth_probe {
                                Some(HostCli::Claude) => "Claude",
                                _ => "Codex",
                            };
                            return ProbeResult {
                                agent_id,
                                available: false,
                                steering_supported: capabilities.steering_supported,
                                agent_name: Some(capabilities.name),
                                protocol_version: Some(capabilities.version),
                                error: Some(format!("{host} is not logged in")),
                                session_capabilities: Some(capabilities.session),
                            };
                        }
                    }
                    ProbeResult {
                        agent_id,
                        available: true,
                        steering_supported: capabilities.steering_supported,
                        agent_name: Some(capabilities.name),
                        protocol_version: Some(capabilities.version),
                        error: None,
                        session_capabilities: Some(capabilities.session),
                    }
                }
                None => ProbeResult {
                    agent_id,
                    available: false,
                    steering_supported: false,
                    agent_name: None,
                    protocol_version: None,
                    error: Some("no initialize response".into()),
                    session_capabilities: None,
                },
            }
        }
        Err(e) => ProbeResult {
            agent_id,
            available: false,
            steering_supported: false,
            agent_name: None,
            protocol_version: None,
            error: Some(e.to_string()),
            session_capabilities: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::steering_supported_from_meta;
    use agent_client_protocol::v1::schema::Meta;

    fn meta_from_json(value: serde_json::Value) -> Meta {
        serde_json::from_value(value).expect("valid ACP meta map")
    }

    #[test]
    fn parses_steering_capability_from_initialize_meta() {
        assert!(!steering_supported_from_meta(None));
        assert!(!steering_supported_from_meta(Some(&meta_from_json(
            serde_json::json!({})
        ))));
        assert!(steering_supported_from_meta(Some(&meta_from_json(
            serde_json::json!({ "steering": { "supported": true } })
        ))));
        assert!(!steering_supported_from_meta(Some(&meta_from_json(
            serde_json::json!({ "steering": { "supported": false } })
        ))));
        assert!(!steering_supported_from_meta(Some(&meta_from_json(
            serde_json::json!({ "steering": { "supported": "true" } })
        ))));
        assert!(!steering_supported_from_meta(Some(&meta_from_json(
            serde_json::json!({ "steering": true })
        ))));
    }
}
