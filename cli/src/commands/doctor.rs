use crate::error::CliError;
use agentero_agent::{
    doctor::diagnose_host, doctor_agents::diagnose_agents, host::NoopAgentHost, AgentRegistry,
    AgentWarmGate,
};
use agentero_core::{features::settings::AppSettingsStore, http, network::diagnose_network};
use serde_json::{json, Value};

fn report<T: serde::Serialize, E: std::fmt::Display>(result: Result<T, E>) -> Value {
    match result {
        Ok(value) => json!(value),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

pub async fn run() -> Result<Value, CliError> {
    let settings = AppSettingsStore::load()
        .get()
        .map_err(|e| CliError::message(e.to_string()))?
        .settings;
    let proxy = http::configure_proxy(settings.network_proxy_enabled, &settings.network_proxy_url);
    let registry = AgentRegistry::load();
    let gate = AgentWarmGate::new();
    let (node, network, agents) = tokio::join!(
        diagnose_host(&registry),
        async {
            proxy?;
            diagnose_network().await
        },
        diagnose_agents(&registry, &gate, &NoopAgentHost),
    );
    let mut lines = Vec::new();
    match &node {
        Ok(host) => {
            for (name, tool) in [("Node.js", &host.node), ("npm", &host.npm)] {
                let info = tool
                    .version
                    .as_deref()
                    .or(tool.detail.as_deref())
                    .unwrap_or_default();
                lines.push(format!("{name}  {:?}  {info}", tool.status));
            }
        }
        Err(error) => lines.push(format!("Node.js / npm  {error}")),
    }
    match &network {
        Ok(report) => {
            lines.push("Network".into());
            for endpoint in &report.endpoints {
                let latency = endpoint
                    .latency_ms
                    .map(|ms| format!("  {ms} ms"))
                    .unwrap_or_default();
                lines.push(format!(
                    "  {}  {:?}{latency}",
                    endpoint.url, endpoint.status
                ));
            }
        }
        Err(error) => lines.push(format!("Network  {error}")),
    }
    match &agents {
        Ok(items) => {
            lines.push(format!("Agents ({})", items.len()));
            for agent in items {
                let status = if agent.ok {
                    "OK"
                } else {
                    agent.error.as_deref().unwrap_or("Failed")
                };
                lines.push(format!(
                    "  {}  {status}  auth: {:?}",
                    agent.name, agent.auth_status
                ));
            }
        }
        Err(error) => lines.push(format!("Agents  {error}")),
    }
    Ok(json!({
        "lines": lines,
        "node": report(node),
        "network": report(network),
        "agents": report(agents),
    }))
}
