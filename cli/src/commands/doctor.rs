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
    let institution = agentero_core::features::import::institution_proxy::status_summary();
    let scholar_apis = json!({
        "openalexApiKeyConfigured": agentero_core::features::scholar_api::sources::openalex::OpenAlexApi::has_api_key(),
        "semanticScholarApiKeyConfigured": std::env::var("SEMANTIC_SCHOLAR_API_KEY")
            .ok()
            .is_some_and(|v| !v.trim().is_empty()),
        "ncbiApiKeyConfigured": std::env::var("NCBI_API_KEY")
            .ok()
            .is_some_and(|v| !v.trim().is_empty()),
        "networkProxyEnabled": settings.network_proxy_enabled,
    });
    if institution.configured {
        let cookie_state = if institution.has_cookie {
            "cookie saved"
        } else {
            "no cookie"
        };
        let extra = if !institution.carsi_hosts.is_empty() {
            format!(" ({})", institution.carsi_hosts.join(", "))
        } else if !institution.prefix.is_empty() {
            format!(" ({})", institution.prefix)
        } else {
            String::new()
        };
        lines.push(format!(
            "Institution Proxy  {}  {cookie_state}{extra}",
            institution.kind
        ));
    } else {
        lines.push("Institution Proxy  not configured (direct/OA only)".into());
    }
    lines.push(format!(
        "Scholar APIs  OpenAlex: {} · Semantic Scholar: {} · NCBI: {}",
        if scholar_apis["openalexApiKeyConfigured"] == true {
            "API key"
        } else {
            "polite pool"
        },
        if scholar_apis["semanticScholarApiKeyConfigured"] == true {
            "API key"
        } else {
            "free tier"
        },
        if scholar_apis["ncbiApiKeyConfigured"] == true {
            "API key"
        } else {
            "polite pool"
        }
    ));
    Ok(json!({
        "lines": lines,
        "node": report(node),
        "network": report(network),
        "agents": report(agents),
        "institution_proxy": institution,
        "scholar_apis": scholar_apis,
    }))
}
