use super::launch::local_launch_command;
use crate::acp::terminal::AcpTerminalManager;
use crate::models::{AgentDescriptor, AgentResultPayload};
use crate::registry::templates::agent_policy;
use agentero_core::error::AppError;
use agentero_core::process::windows_shell_path;

use crate::budget::{
    ACP_CLOSE_SESSION_TIMEOUT, ACP_INITIALIZE_TIMEOUT, ACP_LOAD_SESSION_TIMEOUT,
    ACP_NEW_SESSION_TIMEOUT, ACP_RESUME_SESSION_TIMEOUT, ACP_TIMEOUT,
};
use crate::env::{effective_local_agent_env, resolve_command_in_agent_env};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    ClientCapabilities, ClientSessionCapabilities, CloseSessionRequest, ElicitationCapabilities,
    ElicitationFormCapabilities, InitializeRequest, NoticeCapabilities, PlanCapabilities,
    SessionCursorsCapabilities, SessionId, SubagentCapabilities,
};
use agent_client_protocol::{v1::ConnectionTo, AcpAgent, AcpAgentConfig, Agent};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Shared ACP client builder: name + terminal handler. Call sites attach their own
/// notification / request handlers.
macro_rules! agentero_acp_builder {
    ($terminals:expr) => {
        ::agent_client_protocol::Client
            .v1()
            .name("agentero")
            .with_handler($crate::acp::terminal::AcpTerminalHandler::new($terminals))
    };
}
pub(crate) use agentero_acp_builder;

/// Terminal manager for one ACP connection (`Some(cwd)` → Vault cwd default).
pub(crate) fn acp_terminals(
    cwd: Option<std::path::PathBuf>,
) -> Arc<tokio::sync::Mutex<AcpTerminalManager>> {
    Arc::new(tokio::sync::Mutex::new(match cwd {
        Some(cwd) => AcpTerminalManager::with_cwd(cwd),
        None => AcpTerminalManager::new(),
    }))
}

/// Advertise form elicitation so codex-acp bridges `request_user_input` to the client,
/// and terminal execution so agents like Kimi Code can run shell commands.
pub(crate) fn client_initialize_request() -> InitializeRequest {
    InitializeRequest::new(ProtocolVersion::V1).client_capabilities(
        ClientCapabilities::new()
            .elicitation(ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()))
            .plan(PlanCapabilities::new())
            .subagents(SubagentCapabilities::new())
            .session(
                ClientSessionCapabilities::new()
                    .notices(NoticeCapabilities::new())
                    .cursors(SessionCursorsCapabilities::new()),
            )
            .terminal(true),
    )
}

/// Summarize an ACP stdio line for debug logs without dumping the full payload.
fn summarize_acp_line(line: &str) -> String {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
        if let Some(method) = value.get("method").and_then(|m| m.as_str()) {
            return method.to_string();
        }
        if let Some(id) = value.get("id") {
            if value.get("error").is_some() {
                return format!("error(id={id})");
            }
            return format!("response(id={id})");
        }
    }
    if line.len() > 120 {
        format!("{}...", &line[..line.floor_char_boundary(120)])
    } else {
        line.to_string()
    }
}

fn acp_agent_with_debug(agent: AcpAgent, name: &str) -> AcpAgent {
    let name = name.to_string();
    agent.with_debug(
        move |line: &str, direction: agent_client_protocol::LineDirection| {
            let summary = summarize_acp_line(line);
            log::debug!(
                target: "agentero::acp::stdio",
                "{name} {direction:?}: {summary}",
            );
            log::trace!(
                target: "agentero::acp::stdio",
                "{name} {direction:?}: {line}",
            );
        },
    )
}

/// Resolve a template's ACP entrypoint: PATH first, then a CLI that ships
/// inside an already-installed desktop app (QwenWork bundles the Qoder /
/// Qoder CN engine). Availability checks, catalog scan and the actual spawn all
/// resolve through here, so a desktop-bundled engine never reports "installed"
/// on one path and fails to spawn on another.
pub(crate) fn resolve_acp_entry(
    command: &str,
    environment: &HashMap<String, String>,
) -> Option<PathBuf> {
    resolve_command_in_agent_env(command, environment)
        .or_else(|| crate::host::desktop_bundled_cli(command))
}

/// Resolve the ACP session cwd, also used by cwd-aware process launchers.
///
/// A remote target advertises its own vault path; a local one uses the open
/// Vault, falling back to [`agentero_core::paths::agent_scratch_dir`] when the
/// vault path is missing or invalid. Never Agentero's process cwd: a macOS GUI
/// app launched by LaunchServices has `/`, so an agent that scans its startup
/// cwd would walk `$HOME` and trip TCC folder prompts (#570). If neither scratch
/// location can be created, fail before spawning instead of broadening the cwd.
pub(crate) fn agent_spawn_cwd(
    remote: Option<&dyn crate::remote_host::RemoteAgentLaunch>,
    vault_path: Option<&str>,
) -> Result<PathBuf, AppError> {
    let raw = match remote {
        Some(remote) => remote.agent_cwd(),
        None => vault_path
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .map_or_else(agentero_core::paths::agent_scratch_dir, Ok)?,
    };
    Ok(windows_shell_path(&raw))
}

/// Bundled-tier spawn plan, as a plain fn so tests can stub the tier.
type BundledSpawnFn = fn(
    &str,
    &HashMap<String, String>,
) -> Option<(PathBuf, crate::registry::bundled::BundledAdapter)>;

/// Decide how to launch a local ACP agent, in tier order:
/// 1. PATH/lifecycle-installed adapter (resolved against the merged child
///    env) — always wins when present;
/// 2. the bundled adapter tier — spawn `node <entry.js> [desc args…]` and
///    point the stripped adapter at the user's host CLI
///    (`CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH`, validating user overrides);
/// 3. today's behavior — the raw descriptor command, letting the spawn
///    surface the OS error.
pub(crate) fn plan_local_launch(
    desc: &AgentDescriptor,
    child_env: &mut HashMap<String, String>,
) -> Result<(AgentDescriptor, PathBuf), AppError> {
    plan_local_launch_with(desc, child_env, registry_bundled_spawn)
}

fn registry_bundled_spawn(
    template_id: &str,
    child_env: &HashMap<String, String>,
) -> Option<(PathBuf, crate::registry::bundled::BundledAdapter)> {
    crate::registry::bundled::bundled_spawn(template_id, child_env)
}

fn plan_local_launch_with(
    desc: &AgentDescriptor,
    child_env: &mut HashMap<String, String>,
    bundled_spawn: BundledSpawnFn,
) -> Result<(AgentDescriptor, PathBuf), AppError> {
    // The built-in harness always runs from the app's own CLI sidecar.
    if desc.template == crate::models::AgentTemplate::Agentero {
        return crate::install::harness_cli()
            .map(|cli| (desc.clone(), cli))
            .ok_or_else(|| AppError::message("bundled agentero-cli sidecar not found"));
    }
    if let Some(path) = resolve_acp_entry(&desc.command, child_env) {
        #[cfg(windows)]
        if agent_policy(&desc.template).windows_npm_shim {
            if let Some((node, entry)) = crate::registry::dsh::npm_launch(
                &path,
                resolve_command_in_agent_env("node", child_env),
            )
            .map_err(AppError::message)?
            {
                let mut launch_desc = desc.clone();
                launch_desc.args.insert(0, entry.display().to_string());
                return Ok((launch_desc, node));
            }
        }
        return Ok((desc.clone(), path));
    }
    if let Some((node, adapter)) = bundled_spawn(desc.template.as_str(), child_env) {
        for (key, value) in
            crate::registry::bundled::host_env_injection(desc.template.as_str(), child_env)
                .map_err(AppError::message)?
        {
            // Resolution honors explicit overrides, but npm shims must be
            // replaced by their SDK-compatible entrypoint even when explicit.
            child_env.insert(key, value);
        }
        let mut launch_desc = desc.clone();
        let mut args = Vec::with_capacity(desc.args.len() + 1);
        // Tauri resource paths can carry a Windows extended-length prefix;
        // Node's entry-script resolution rejects it before ACP initializes.
        args.push(windows_shell_path(&adapter.entry_js).display().to_string());
        args.extend(desc.args.iter().cloned());
        launch_desc.args = args;
        return Ok((launch_desc, node));
    }
    Ok((desc.clone(), PathBuf::from(&desc.command)))
}

pub(crate) fn to_acp_agent_local(
    desc: &AgentDescriptor,
    cwd: Option<&Path>,
) -> Result<AcpAgent, AppError> {
    let mut child_env = effective_local_agent_env(desc);
    // ZCode's adapter needs the desktop app's runtime provider table and a
    // backend CLI that still supports the provider-registry push. Skip keys
    // already present (descriptor env and any user shell export), so explicit
    // user settings always win over auto-discovery.
    if agent_policy(&desc.template).zcode_runtime_env {
        for (key, value) in crate::registry::templates::zcode_runtime_env() {
            child_env.entry(key).or_insert(value);
        }
    }
    if desc.template == crate::models::AgentTemplate::Agentero {
        crate::harness::inject_harness_runtime_env(&mut child_env);
    }
    // Dsh derives its config root from whatever environment it inherits, so a
    // GUI launch (Windows has no login shell to fill in a user's export) or a
    // second CLI installation can read a different root than the desktop app
    // and than the local history reader (#1429). Pin the root the merged
    // environment resolves to; an explicit `DSH_HOME` still decides which.
    if agent_policy(&desc.template).dsh_home_env {
        if let Some(home) = cwd
            .map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok())
            .and_then(|cwd| crate::registry::templates::dsh_home(&child_env, &cwd).ok())
        {
            child_env.insert("DSH_HOME".to_string(), home.display().to_string());
        }
    }
    let (launch_desc, command) = plan_local_launch(desc, &mut child_env)?;

    // Unix agents must not inherit `/` from a Finder-launched app (#570).
    // Windows wraps only the templates whose policy sets `windows_cwd`
    // (Zcode's serve mode reads the process cwd; the rest stay direct
    // children until native cwd and process tree teardown exist).
    let (command, args) = local_launch_command(&launch_desc, command, &mut child_env, cwd);

    let config = AcpAgentConfig::new(command).args(args).envs(child_env);
    Ok(acp_agent_with_debug(AcpAgent::new(config), &desc.name))
}

/// Build ACP agent process. When `remote` is SSH, wrap launch as `ssh … 'cd vault && exec agent'`.
/// Local-sim remotes validate their vault and reuse the local platform launch policy.
pub(crate) fn to_acp_agent(
    desc: &AgentDescriptor,
    cwd: Option<&Path>,
    remote: Option<&dyn crate::remote_host::RemoteAgentLaunch>,
) -> Result<AcpAgent, AppError> {
    if let Some(r) = remote {
        if r.is_ssh() {
            let (command, env) = if desc.template == crate::models::AgentTemplate::Agentero {
                let mut env = desc.env.clone();
                crate::harness::inject_remote_harness_env(&mut env);
                // `remote_install_cli` installs `$HOME/.local/bin/agentero`.
                ("agentero", env)
            } else {
                (desc.command.as_str(), desc.env.clone())
            };
            let (program, args) = r.ssh_stdio(command, &desc.args, &env)?;
            let config = AcpAgentConfig::new(program).args(args);
            return Ok(acp_agent_with_debug(AcpAgent::new(config), &desc.name));
        }
        // A stale local-sim handle must not silently run against scratch (or
        // fail later with an opaque shell/ACP handshake error). SSH paths were
        // handled above and must never be checked against the local filesystem.
        let remote_cwd = r.agent_cwd();
        if r.is_local_sim() && !remote_cwd.is_dir() {
            return Err(AppError::message(format!(
                "local-sim vault directory is unavailable: {}",
                remote_cwd.display()
            )));
        }
    }
    to_acp_agent_local(desc, cwd)
}

pub(crate) async fn wait_for_cancellation(cancellation: &mut watch::Receiver<bool>) {
    if *cancellation.borrow() {
        return;
    }
    let _ = cancellation.changed().await;
}

/// Shared by history browsing and continuing a session (cold or pooled).
pub(crate) async fn timed_acp_load_session<T, E>(
    agent_id: &str,
    session_id: &str,
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    // A dropped request future (e.g. the turn's cancellation select) must also
    // leave a terminal log, rather than looking like a stuck load request.
    struct LoadTimer<'a> {
        agent_id: &'a str,
        session_id: &'a str,
        started: std::time::Instant,
        outcome: &'static str,
    }
    impl Drop for LoadTimer<'_> {
        fn drop(&mut self) {
            log::info!(
                "acp session/load agent={} session={} outcome={} elapsed_ms={}",
                self.agent_id,
                self.session_id,
                self.outcome,
                self.started.elapsed().as_millis(),
            );
        }
    }
    let mut timer = LoadTimer {
        agent_id,
        session_id,
        started: std::time::Instant::now(),
        outcome: "cancelled",
    };
    log::info!(
        "acp session/load agent={agent_id} session={session_id} started budget_s={}",
        ACP_LOAD_SESSION_TIMEOUT.as_secs(),
    );
    let result = timed_acp_request_with(ACP_LOAD_SESSION_TIMEOUT, "session/load", request).await;
    timer.outcome = if result.is_ok() { "success" } else { "failed" };
    if let Err(error) = &result {
        log::warn!("acp session/load agent={agent_id} session={session_id}: {error}");
    }
    result
}

/// `session/new` variant of [`timed_acp_request`]; see [`ACP_NEW_SESSION_TIMEOUT`].
pub(crate) async fn timed_acp_new_session<T, E>(
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    timed_acp_request_with(ACP_NEW_SESSION_TIMEOUT, "new_session", request).await
}

/// `session/resume` variant of [`timed_acp_request`]; see [`ACP_RESUME_SESSION_TIMEOUT`].
pub(crate) async fn timed_acp_resume_session<T, E>(
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    timed_acp_request_with(ACP_RESUME_SESSION_TIMEOUT, "session/resume", request).await
}

/// Best-effort `session/close` so a pooled connection releases active session
/// resources (and exclusive writer locks such as Codex's `thread_active_writer`)
/// once it no longer owns that session.
pub(crate) async fn close_acp_session_best_effort(
    connection: &ConnectionTo<Agent>,
    agent_id: &str,
    session_id: &SessionId,
    supports_close: bool,
) -> bool {
    if !supports_close || connection.is_incoming_closed() {
        return false;
    }
    match timed_acp_request_with(
        ACP_CLOSE_SESSION_TIMEOUT,
        "session/close",
        connection
            .send_request(CloseSessionRequest::new(session_id.clone()))
            .block_task(),
    )
    .await
    {
        Ok(_) => true,
        Err(error) => {
            log::debug!(
                target: "agentero::agent",
                "agent={agent_id} session/close failed for {session_id}: {error}"
            );
            false
        }
    }
}

pub(crate) async fn timed_acp_request<T, E>(
    label: &str,
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    timed_acp_request_with(ACP_TIMEOUT, label, request).await
}

/// `initialize` variant of [`timed_acp_request`]; see [`ACP_INITIALIZE_TIMEOUT`].
pub(crate) async fn timed_acp_initialize<T, E>(
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    timed_acp_request_with(ACP_INITIALIZE_TIMEOUT, "initialize", request).await
}

async fn timed_acp_request_with<T, E>(
    budget: std::time::Duration,
    label: &str,
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, agent_client_protocol::Error>
where
    E: std::fmt::Display,
{
    tokio::time::timeout(budget, request)
        .await
        .map_err(|_| acp_err(format!("{label} timed out after {}s", budget.as_secs())))?
        .map_err(|error| acp_err(format!("{label}: {error}")))
}

pub(crate) fn cancelled_payload(
    session_id: String,
    message_id: String,
    provider_session_id: Option<String>,
    content: &Arc<Mutex<String>>,
    thought: &Arc<Mutex<String>>,
) -> AgentResultPayload {
    let content = content
        .lock()
        .map(|buffer| buffer.clone())
        .unwrap_or_default();
    let reasoning = thought
        .lock()
        .map(|buffer| buffer.clone())
        .unwrap_or_default();
    AgentResultPayload {
        session_id,
        message_id,
        prompt_only: false,
        sources: Vec::new(),
        artifacts: Vec::new(),
        changed_files: Vec::new(),
        content,
        reasoning: (!reasoning.is_empty()).then_some(reasoning),
        stop_reason: Some("cancelled".to_string()),
        provider_session_id,
        telemetry: None,
    }
}

pub(crate) fn acp_err(msg: impl ToString) -> agent_client_protocol::Error {
    agent_client_protocol::Error::internal_error().data(msg.to_string())
}

#[cfg(test)]
mod timeout_tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn load_session_has_an_independent_budget() {
        let slow_request = || async {
            tokio::time::sleep(std::time::Duration::from_secs(45)).await;
            Ok::<_, &str>(())
        };
        let (load, ordinary) = tokio::join!(
            timed_acp_load_session("pi", "test", slow_request()),
            timed_acp_request("session/list", slow_request()),
        );
        assert!(load.is_ok());
        assert!(ordinary.unwrap_err().to_string().contains("after 15s"));
        let started = tokio::time::Instant::now();
        let error =
            timed_acp_load_session("pi", "test", std::future::pending::<Result<(), &str>>())
                .await
                .unwrap_err();
        assert!(error
            .to_string()
            .contains("session/load timed out after 60s"));
        assert_eq!(started.elapsed(), ACP_LOAD_SESSION_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn load_session_remains_cancellable() {
        let (tx, mut cancellation) = watch::channel(false);
        let started = tokio::time::Instant::now();
        let cancel = async {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            tx.send(true).unwrap();
        };
        let load = async {
            tokio::select! {
                result = timed_acp_load_session(
                    "pi", "test", std::future::pending::<Result<(), &str>>(),
                ) => panic!("load completed before cancellation: {result:?}"),
                () = wait_for_cancellation(&mut cancellation) => {}
            }
        };
        tokio::join!(load, cancel);
        assert_eq!(started.elapsed(), std::time::Duration::from_secs(2));
    }

    #[tokio::test(start_paused = true)]
    async fn initialize_has_an_independent_budget() {
        let slow_request = || async {
            tokio::time::sleep(std::time::Duration::from_secs(20)).await;
            Ok::<_, &str>(())
        };
        let (initialize, session) = tokio::join!(
            timed_acp_initialize(slow_request()),
            timed_acp_request("session/list", slow_request()),
        );
        assert!(initialize.is_ok());
        assert!(session
            .unwrap_err()
            .to_string()
            .contains("session/list timed out after 15s"));
        let error = timed_acp_initialize(std::future::pending::<Result<(), &str>>())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("initialize timed out after 30s"));
    }

    #[tokio::test]
    async fn close_session_best_effort_respects_capability_and_ignores_errors() {
        use agent_client_protocol::v1::schema::CloseSessionResponse;
        use agent_client_protocol::{Agent, Client};

        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = closed.clone();
        let agent = Agent.v1().on_receive_request(
            async move |request: CloseSessionRequest, responder, _connection| {
                let id = request.session_id.to_string();
                recorded.lock().unwrap().push(id.clone());
                if id == "fail-close" {
                    responder.respond_with_error(acp_err("close failed"))?;
                } else {
                    responder.respond(CloseSessionResponse::new())?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        );

        Client
            .v1()
            .connect_with(agent, async |connection| {
                assert!(
                    !close_acp_session_best_effort(
                        &connection,
                        "codex",
                        &SessionId::new("skip-unsupported"),
                        false,
                    )
                    .await
                );
                assert!(
                    close_acp_session_best_effort(
                        &connection,
                        "codex",
                        &SessionId::new("ok-session"),
                        true,
                    )
                    .await
                );
                assert!(
                    !close_acp_session_best_effort(
                        &connection,
                        "codex",
                        &SessionId::new("fail-close"),
                        true,
                    )
                    .await
                );
                Ok(())
            })
            .await
            .unwrap();

        assert_eq!(
            *closed.lock().unwrap(),
            vec!["ok-session".to_string(), "fail-close".to_string()]
        );
    }
}

#[cfg(test)]
mod launch_planning_tests {
    use super::*;
    use crate::models::AgentTemplate;
    use crate::remote_host::RemoteAgentLaunch;

    fn descriptor(template: AgentTemplate) -> AgentDescriptor {
        let info = crate::registry::templates::template_info(template.as_str());
        AgentDescriptor {
            supports_shell: false,
            supports_steering: false,
            id: template.as_str().into(),
            name: template.as_str().into(),
            command: info
                .as_ref()
                .map(|info| info.command.clone())
                .unwrap_or_else(|| "agent.exe".into()),
            args: info.map(|info| info.args).unwrap_or_default(),
            template,
            env: HashMap::new(),
            available: true,
            last_error: None,
            last_probe_ok: None,
            last_probe_agent_name: None,
            last_probe_error: None,
            last_probed_at: None,
        }
    }

    struct RemoteTarget {
        cwd: PathBuf,
        ssh: bool,
    }

    #[async_trait::async_trait]
    impl RemoteAgentLaunch for RemoteTarget {
        fn is_ssh(&self) -> bool {
            self.ssh
        }
        fn is_local_sim(&self) -> bool {
            !self.ssh
        }
        fn host(&self) -> &str {
            "test-host"
        }
        fn agent_cwd(&self) -> PathBuf {
            self.cwd.clone()
        }
        fn work_root(&self) -> &Path {
            &self.cwd
        }
        fn ssh_stdio(
            &self,
            _command: &str,
            _args: &[String],
            _env: &HashMap<String, String>,
        ) -> Result<(PathBuf, Vec<String>), AppError> {
            Ok((
                PathBuf::from("ssh"),
                vec![self.cwd.to_string_lossy().into_owned()],
            ))
        }
        async fn which(&self, _bin: &str) -> Result<Option<String>, AppError> {
            unreachable!()
        }
        async fn materialize_skills(&self) -> Result<(), AppError> {
            unreachable!()
        }
        async fn ensure_vault_skills(
            &self,
            _locale: Option<&str>,
        ) -> Result<agentero_core::features::vault::CreateVaultResult, AppError> {
            unreachable!()
        }
    }

    /// Fake bin dir with runnable shims (`fake-agent`, `claude`, `codex`) so
    /// PATH resolution and host-env injection stay hermetic on any machine.
    fn fake_agent_bin(names: &[&str]) -> (tempfile::TempDir, HashMap<String, String>) {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for name in names {
            let file = bin.join(name);
            std::fs::write(&file, "#!/bin/sh\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            // Windows resolution probes PATHEXT-style suffixes.
            #[cfg(windows)]
            std::fs::write(bin.join(format!("{name}.cmd")), "@echo off\r\n").unwrap();
            #[cfg(windows)]
            if *name == "claude" {
                let cli = bin
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("cli.js");
                std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
                std::fs::write(cli, "").unwrap();
            }
        }
        let mut env = HashMap::new();
        env.insert(
            "PATH".to_string(),
            std::env::join_paths(std::iter::once(bin))
                .unwrap()
                .to_string_lossy()
                .to_string(),
        );
        (tmp, env)
    }

    /// Static fn-pointer payload for `plan_local_launch_with`: a fake bundled
    /// claude adapter plan (no capture needed, so it fits the fn type).
    fn fake_bundled_claude(
        _template_id: &str,
        _child_env: &HashMap<String, String>,
    ) -> Option<(PathBuf, crate::registry::bundled::BundledAdapter)> {
        Some((
            PathBuf::from("/fake/node"),
            crate::registry::bundled::BundledAdapter {
                entry_js: PathBuf::from("/fake/adapters/claude-agent-acp/dist/index.js"),
                version: "0.0.0-test".to_string(),
                node_major: Some(22),
            },
        ))
    }

    #[test]
    fn plan_local_launch_prefers_path_tier_over_bundled() {
        let (_tmp, mut env) = fake_agent_bin(&["fake-agent"]);
        let mut desc = descriptor(AgentTemplate::Custom);
        desc.command = "fake-agent".to_string();
        desc.args = vec!["--flag".to_string()];
        let (launch_desc, command) =
            plan_local_launch_with(&desc, &mut env, fake_bundled_claude).unwrap();
        // Resolved PATH tier: args untouched, no entry injection. (Windows
        // resolution lands on the `.cmd` shim, so match by substring.)
        assert!(
            command.to_string_lossy().contains("fake-agent"),
            "command: {command:?}"
        );
        assert_eq!(launch_desc.args, vec!["--flag".to_string()]);
        assert!(!env.contains_key("CLAUDE_CODE_EXECUTABLE"));
    }

    #[test]
    fn plan_local_launch_falls_back_to_bundled_node_entry_and_host_env() {
        // No adapter on PATH, but the host CLI (`claude`) is: the bundled tier
        // spawns `node <entry>` and points the adapter at the host.
        let (_tmp, mut env) = fake_agent_bin(&["claude"]);
        let desc = descriptor(AgentTemplate::ClaudeAcp);
        assert_ne!(
            desc.command, "claude",
            "adapter command must differ from host"
        );
        let (launch_desc, command) =
            plan_local_launch_with(&desc, &mut env, fake_bundled_claude).unwrap();
        assert_eq!(command, PathBuf::from("/fake/node"));
        assert_eq!(
            launch_desc.args,
            vec!["/fake/adapters/claude-agent-acp/dist/index.js".to_string()]
        );
        let injected = env
            .get("CLAUDE_CODE_EXECUTABLE")
            .expect("host env injected");
        assert!(injected.contains("claude"), "injected: {injected}");

        // An explicit, valid host overrides the PATH host.
        let (tmp2, mut env2) = fake_agent_bin(&["claude"]);
        let chosen = tmp2.path().join("chosen-cli.js");
        std::fs::write(&chosen, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&chosen, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        env2.insert(
            "CLAUDE_CODE_EXECUTABLE".to_string(),
            chosen.display().to_string(),
        );
        plan_local_launch_with(&desc, &mut env2, fake_bundled_claude).unwrap();
        assert_eq!(
            env2.get("CLAUDE_CODE_EXECUTABLE"),
            Some(&chosen.display().to_string())
        );
    }

    #[test]
    fn plan_local_launch_falls_back_to_bundled_with_descriptor_args() {
        // Bundled entry is prepended before the descriptor's own args.
        let (_tmp, mut env) = fake_agent_bin(&[]);
        let mut desc = descriptor(AgentTemplate::Custom);
        desc.command = "nowhere-agent".to_string();
        desc.args = vec!["--flag".to_string(), "value".to_string()];
        let (launch_desc, command) =
            plan_local_launch_with(&desc, &mut env, fake_bundled_claude).unwrap();
        assert_eq!(command, PathBuf::from("/fake/node"));
        assert_eq!(
            launch_desc.args,
            vec![
                "/fake/adapters/claude-agent-acp/dist/index.js".to_string(),
                "--flag".to_string(),
                "value".to_string(),
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn bundled_claude_rejects_invalid_override_but_path_adapter_keeps_priority() {
        let (_tmp, mut env) = fake_agent_bin(&["claude"]);
        let desc = descriptor(AgentTemplate::ClaudeAcp);
        env.insert(
            "CLAUDE_CODE_EXECUTABLE".to_string(),
            "missing-claude.cmd".to_string(),
        );
        assert!(plan_local_launch_with(&desc, &mut env, fake_bundled_claude).is_err());
        let (_tmp, mut env) = fake_agent_bin(&["claude-agent-acp"]);
        env.insert(
            "CLAUDE_CODE_EXECUTABLE".to_string(),
            "missing-claude.cmd".to_string(),
        );
        let (_, command) = plan_local_launch_with(&desc, &mut env, fake_bundled_claude).unwrap();
        assert!(command.to_string_lossy().contains("claude-agent-acp"));
        assert_eq!(env["CLAUDE_CODE_EXECUTABLE"], "missing-claude.cmd");
    }

    #[test]
    fn plan_local_launch_normalizes_bundled_windows_entry() {
        for template in [AgentTemplate::CodexAcp, AgentTemplate::ClaudeAcp] {
            let (_tmp, mut env) = fake_agent_bin(&["claude", "codex"]);
            let mut desc = descriptor(template);
            desc.args = vec!["--flag".to_string(), "value with spaces".to_string()];
            let (launch_desc, command) = plan_local_launch_with(&desc, &mut env, |_, _| {
                Some((
                    PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
                    crate::registry::bundled::BundledAdapter {
                        entry_js: PathBuf::from(
                            r"\\?\C:\Users\Test User\Agentero\adapters\dist\index.js",
                        ),
                        version: "0.0.0-test".to_string(),
                        node_major: Some(22),
                    },
                ))
            })
            .unwrap();
            assert_eq!(command, PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
            assert_eq!(
                launch_desc.args,
                vec![
                    r"C:\Users\Test User\Agentero\adapters\dist\index.js".to_string(),
                    "--flag".to_string(),
                    "value with spaces".to_string(),
                ]
            );
        }
    }

    #[test]
    fn plan_local_launch_keeps_raw_command_without_tiers() {
        let (_tmp, mut env) = fake_agent_bin(&[]);
        let desc = descriptor(AgentTemplate::CodexAcp);
        let raw = desc.command.clone();
        let (launch_desc, command) =
            plan_local_launch_with(&desc, &mut env, |_template_id, _child_env| None).unwrap();
        assert_eq!(command, PathBuf::from(&raw));
        assert_eq!(launch_desc.args, desc.args);
        assert!(!env.contains_key("CODEX_PATH"));
    }

    /// Dsh derives its config root from the inherited environment, so a
    /// GUI-launched Agentero (or a second CLI installation) can read a
    /// different root than the desktop app and than the local history reader
    /// (#1429). The launch must hand the child one explicit, resolved root.
    #[test]
    fn dsh_launch_pins_the_config_root_the_history_reader_resolves() {
        let vault = tempfile::tempdir().unwrap();
        let mut desc = descriptor(AgentTemplate::Dsh);
        let agent = to_acp_agent_local(&desc, Some(vault.path())).unwrap();
        let resolved =
            crate::registry::templates::dsh_home(&effective_local_agent_env(&desc), vault.path())
                .expect("the ambient environment resolves a config root");
        assert_eq!(
            agent.config().environment().get("DSH_HOME"),
            Some(&resolved.display().to_string())
        );

        // A relative or `~`-prefixed root reaches the child resolved, so the
        // CLI cannot re-resolve it against a cwd of its own.
        desc.env
            .insert("DSH_HOME".to_string(), "relative-root".to_string());
        let agent = to_acp_agent_local(&desc, Some(vault.path())).unwrap();
        assert_eq!(
            agent.config().environment().get("DSH_HOME"),
            Some(&vault.path().join("relative-root").display().to_string())
        );

        // Other templates keep the inherited environment untouched.
        let desc = descriptor(AgentTemplate::Opencode);
        let agent = to_acp_agent_local(&desc, Some(vault.path())).unwrap();
        assert_eq!(
            agent.config().environment().get("DSH_HOME"),
            effective_local_agent_env(&desc).get("DSH_HOME")
        );
    }

    #[test]
    fn stale_local_sim_is_rejected_without_checking_ssh_paths_locally() {
        let root = tempfile::tempdir().unwrap();
        let mut remote = RemoteTarget {
            cwd: root.path().join("missing-vault"),
            ssh: false,
        };
        let desc = descriptor(AgentTemplate::CodexAcp);
        // None is also the Windows probe path: validation must not depend on
        // whether the platform needs a cwd shell wrapper.
        for cwd in [None, Some(remote.cwd.as_path())] {
            let Err(error) = to_acp_agent(&desc, cwd, Some(&remote)) else {
                panic!("stale local-sim vault must fail before spawning an agent");
            };
            assert!(error.to_string().contains("local-sim"));
            assert!(error.to_string().contains("missing-vault"));
        }
        remote.ssh = true;
        assert_eq!(agent_spawn_cwd(Some(&remote), None).unwrap(), remote.cwd);
        assert!(to_acp_agent(&desc, Some(&remote.cwd), Some(&remote)).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn sdk_launch_accepts_windows_drive_env_and_batch_shims() {
        let dir = tempfile::tempdir().unwrap();
        let batch = dir.path().join("agent shim.cmd");
        std::fs::write(
            &batch,
            "@echo off\r\nif not \"%~1\"==\"hello world\" exit /b 1\r\nexit /b 0\r\n",
        )
        .unwrap();
        let mut desc = descriptor(AgentTemplate::Opencode);
        desc.command = windows_shell_path(&batch).display().to_string();
        desc.args = vec!["hello world".into()];
        // Windows exposes per-drive cwd entries through std::env::vars().
        // Replaying one through windows-spawn rejected the name before launch.
        desc.env.insert("=C:".into(), r"C:\".into());
        let agent = to_acp_agent_local(&desc, None).unwrap();
        // SDK v5 owns the spawn and keeps `spawn_process` private. Mirror its
        // launch from the public config so a rejected drive entry or a batch
        // shim still fails here instead of inside the app (#772).
        let config = agent.config();
        let status = std::process::Command::new(config.command())
            .args(config.arguments())
            .envs(
                config
                    .environment()
                    .iter()
                    .map(|(name, value)| (name.as_str(), value.as_str())),
            )
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn agent_spawn_cwd_prefers_the_vault_and_never_the_process_cwd() {
        let vault = std::env::temp_dir().join(format!("agentero-cwd-{}", std::process::id()));
        std::fs::create_dir_all(&vault).unwrap();

        assert_eq!(
            agent_spawn_cwd(None, vault.to_str()).unwrap(),
            windows_shell_path(&vault)
        );
        // Missing/invalid vault -> private scratch dir, never the process cwd.
        assert_eq!(
            agent_spawn_cwd(None, vault.join("missing").to_str()).unwrap(),
            windows_shell_path(&agentero_core::paths::agent_scratch_dir().unwrap())
        );

        let _ = std::fs::remove_dir(&vault);
    }
}
