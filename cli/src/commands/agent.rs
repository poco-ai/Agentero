//! `agentero agent` — the built-in Agentero Harness.
//!
//! ```text
//! agentero agent --acp                 # ACP over stdio (desktop sidecar, cloud runner, editors)
//! agentero agent -p "question"         # one-shot turn, streams the answer to stdout
//! agentero agent -p "…" --json         # one-shot turn as JSON Lines events
//! agentero agent sessions              # list sessions for the working directory's Vault
//! agentero agent models                # list models offered by the configured provider
//! agentero agent config                # show the resolved model configuration (no secrets)
//! ```
//!
//! Model configuration comes from `<config>/agent/settings.json` and the
//! `AGENTERO_MODEL_*` environment variables (see `agentero_harness::config`).

use agentero_harness::agent::{
    Agent, AgentConfig, AgentEvent, ApprovalMode, PermissionDecision, StaticBroker, TurnStop,
};
use agentero_harness::config::{AgentSettings, ModelConfig};
use agentero_harness::llm::ContentPart;
use agentero_harness::session::SessionStore;
use agentero_harness::tools::{research::research_tools, ToolContext, ToolRegistry};
use agentero_harness::CancellationToken;
use clap::{Arg, ArgAction, Command};
use serde_json::json;
use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;

pub const SUBCOMMAND: &str = "agent";

fn command() -> Command {
    Command::new("agentero agent")
        .about("Run the built-in Agentero agent")
        .arg(
            Arg::new("acp")
                .long("acp")
                .action(ArgAction::SetTrue)
                .help("Serve the Agent Client Protocol on stdio"),
        )
        .arg(
            Arg::new("print")
                .short('p')
                .long("print")
                .value_name("PROMPT")
                .help("Run one turn non-interactively and print the answer"),
        )
        .arg(
            Arg::new("cwd")
                .long("cwd")
                .value_name("DIR")
                .help("Working directory (default: current directory)"),
        )
        .arg(
            Arg::new("mode")
                .long("mode")
                .value_name("MODE")
                .help("Approval mode: default | accept-edits | plan | bypass"),
        )
        .arg(
            Arg::new("model")
                .long("model")
                .value_name("ID")
                .help("Model id (overrides settings)"),
        )
        .arg(
            Arg::new("session")
                .long("session")
                .value_name("ID")
                .help("Continue an existing session (print mode)"),
        )
        .arg(
            Arg::new("yes")
                .long("yes")
                .action(ArgAction::SetTrue)
                .help("Print mode: approve actions that would ask"),
        )
        .arg(
            Arg::new("json")
                .long("json")
                .action(ArgAction::SetTrue)
                .help("Print mode: emit JSON Lines events"),
        )
        .subcommand(Command::new("sessions").about("List sessions"))
        .subcommand(
            Command::new("fork")
                .about("Fork an existing session into a new session ID")
                .arg(Arg::new("id").required(true).value_name("SESSION_ID")),
        )
        .subcommand(Command::new("models").about("List models offered by the configured provider"))
        .subcommand(Command::new("config").about("Show the resolved model configuration"))
}

/// Run when `argv` starts with `agent`; `None` means "not ours".
pub fn try_run(argv: &[OsString]) -> Option<u8> {
    if argv.first().and_then(|a| a.to_str()) != Some(SUBCOMMAND) {
        return None;
    }
    let matches = match command().try_get_matches_from(
        std::iter::once(OsString::from("agentero agent")).chain(argv[1..].iter().cloned()),
    ) {
        Ok(m) => m,
        Err(e) => {
            let _ = e.print();
            return Some(if e.use_stderr() { 2 } else { 0 });
        }
    };
    let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn"))
        .target(env_logger::Target::Stderr)
        .try_init();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("agentero agent: cannot start runtime: {e}");
            return Some(1);
        }
    };
    let cwd = matches
        .get_one::<String>("cwd")
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = agentero_core::fs::canonicalize_best_effort(&cwd);
    let mode = match matches.get_one::<String>("mode") {
        Some(m) => match ApprovalMode::parse(m) {
            Some(mode) => mode,
            None => {
                eprintln!("agentero agent: unknown mode `{m}`");
                return Some(2);
            }
        },
        None => AgentSettings::load()
            .approval_mode
            .as_deref()
            .and_then(ApprovalMode::parse)
            .unwrap_or_default(),
    };
    let model = matches.get_one::<String>("model").cloned();

    let code = runtime.block_on(async move {
        match matches.subcommand() {
            Some(("sessions", _)) => list_sessions(&cwd),
            Some(("fork", sub)) => fork_session(
                &cwd,
                sub.get_one::<String>("id")
                    .map(String::as_str)
                    .unwrap_or(""),
            ),
            Some(("models", _)) => list_models(model.as_deref()).await,
            Some(("config", _)) => show_config(model.as_deref()),
            _ if matches.get_flag("acp") => serve_acp(mode).await,
            _ => match matches.get_one::<String>("print") {
                Some(prompt) => {
                    print_turn(PrintOptions {
                        cwd,
                        prompt: prompt.clone(),
                        mode,
                        model,
                        session: matches.get_one::<String>("session").cloned(),
                        approve: matches.get_flag("yes"),
                        json: matches.get_flag("json"),
                    })
                    .await
                }
                None => {
                    let _ = command().print_help();
                    println!();
                    0
                }
            },
        }
    });
    // Do not wait for lingering blocking tasks (e.g. a killed shell's pipes).
    runtime.shutdown_timeout(std::time::Duration::from_millis(500));
    Some(code)
}

async fn serve_acp(mode: ApprovalMode) -> u8 {
    let options = agentero_harness::acp::AcpServerOptions {
        default_mode: mode,
        ..Default::default()
    };
    match agentero_harness::acp::serve_stdio(options).await {
        Ok(()) => 0,
        Err(e) => {
            log::error!(target: "agentero::agent", "ACP server stopped: {e}");
            1
        }
    }
}

fn list_sessions(cwd: &std::path::Path) -> u8 {
    let vault = agentero_harness::acp::detect_vault(cwd);
    let store = SessionStore::default_for(vault.as_deref());
    let rows = store.list();
    println!(
        "{}",
        serde_json::to_string_pretty(&rows).unwrap_or_else(|_| "[]".into())
    );
    0
}

fn fork_session(cwd: &std::path::Path, id: &str) -> u8 {
    let vault = agentero_harness::acp::detect_vault(cwd);
    let store = SessionStore::default_for(vault.as_deref());
    match store.fork(id, None, Some(cwd)) {
        Ok(forked) => {
            println!("{}", forked.id);
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

async fn list_models(model: Option<&str>) -> u8 {
    let config = match ModelConfig::resolve(&AgentSettings::load(), model) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    match config.list_models().await {
        Ok(models) => {
            for m in models {
                println!("{m}");
            }
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

fn show_config(model: Option<&str>) -> u8 {
    match ModelConfig::resolve(&AgentSettings::load(), model) {
        Ok(c) => {
            let value = json!({
                "provider": c.provider,
                "protocol": c.protocol,
                "baseUrl": c.base_url,
                "model": c.model,
                "apiKey": c.api_key.as_ref().map(|_| "(set)"),
                "strict": c.strict,
                "contextWindow": c.info.context_window,
                "maxOutputTokens": c.info.max_output_tokens,
                "settingsFile": AgentSettings::path(),
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&value).unwrap_or_default()
            );
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

struct PrintOptions {
    cwd: PathBuf,
    prompt: String,
    mode: ApprovalMode,
    model: Option<String>,
    session: Option<String>,
    approve: bool,
    json: bool,
}

async fn print_turn(opts: PrintOptions) -> u8 {
    let settings = AgentSettings::load();
    let mut config = match ModelConfig::resolve(&settings, opts.model.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    if config.model.trim().is_empty() {
        if let Ok(Some(first)) = config.list_models().await.map(|m| m.into_iter().next()) {
            config = match ModelConfig::resolve(&settings, Some(&first)) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
        }
    }
    let client = match config.client() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let vault = agentero_harness::acp::detect_vault(&opts.cwd);
    let mut tools = ToolRegistry::with_builtins();
    if vault.is_some() {
        for t in research_tools() {
            tools.register(t);
        }
    }
    if agentero_harness::tools::desktop::desktop_available() {
        for t in agentero_harness::tools::desktop::desktop_tools() {
            tools.register(t);
        }
    }
    let mcp_specs = agentero_harness::mcp::McpServerSpec::from_settings(&settings.mcp_servers);
    if !mcp_specs.is_empty() {
        for t in agentero_harness::mcp::connect_tools(&mcp_specs, &opts.cwd).await {
            tools.register(t);
        }
    }
    let ctx = ToolContext::new(opts.cwd.clone(), vault.clone());
    let mut agent = Agent::new(client, tools, ctx, opts.mode, AgentConfig::default());
    if let Some(fast_client) = config.resolve_fast(&settings).and_then(|c| c.client().ok()) {
        agent.set_fast_model(Some(fast_client));
    }
    if let Some(vision_client) = config
        .resolve_vision(&settings)
        .and_then(|c| c.client().ok())
    {
        agent.set_vision_model(Some(vision_client));
    }
    let store = SessionStore::default_for(vault.as_deref());
    let session = match &opts.session {
        Some(id) => store.open(id),
        None => store.create(&opts.cwd, vault.as_deref()),
    };
    let mut session = match session {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };

    let json_mode = opts.json;
    if json_mode {
        emit_json(json!({"type": "session", "id": session.id, "model": config.model}));
    }
    let sink = move |event: AgentEvent| {
        if json_mode {
            emit_json(event_json(&event));
            return;
        }
        match event {
            AgentEvent::TextDelta(t) => {
                print!("{t}");
                let _ = std::io::stdout().flush();
            }
            AgentEvent::ToolCallStarted { title, .. } => eprintln!("\n· {title}"),
            AgentEvent::ToolCallFinished { status, output, .. } => {
                if status != agentero_harness::agent::ToolCallStatus::Completed {
                    let first: String = output
                        .lines()
                        .next()
                        .unwrap_or("")
                        .chars()
                        .take(200)
                        .collect();
                    eprintln!("  ✗ {first}");
                }
            }
            AgentEvent::Notice(n) => eprintln!("\n[{n}]"),
            _ => {}
        }
    };
    let decision = if opts.approve {
        PermissionDecision::AllowOnce
    } else {
        PermissionDecision::RejectOnce
    };
    let cancel = CancellationToken::new();
    let ctrl_c = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            ctrl_c.cancel();
        }
    });
    let result = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text(opts.prompt)],
            &sink,
            &StaticBroker(decision),
            cancel,
        )
        .await;
    match result {
        Ok(outcome) => {
            if json_mode {
                emit_json(json!({
                    "type": "done",
                    "stop": format!("{:?}", outcome.stop),
                    "usage": outcome.usage,
                    "costUsd": outcome.cost_usd,
                    "session": session.id,
                }));
            } else {
                println!();
            }
            match outcome.stop {
                TurnStop::EndTurn => 0,
                TurnStop::Cancelled => 130,
                _ => 3,
            }
        }
        Err(e) => {
            if json_mode {
                emit_json(json!({"type": "error", "message": e.to_string()}));
            } else {
                eprintln!("\nerror: {e}");
            }
            1
        }
    }
}

fn emit_json(value: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn event_json(event: &AgentEvent) -> serde_json::Value {
    match event {
        AgentEvent::TextDelta(t) => json!({"type": "text", "delta": t}),
        AgentEvent::ReasoningDelta(t) => json!({"type": "reasoning", "delta": t}),
        AgentEvent::ToolCallStarted {
            call_id,
            name,
            title,
            args,
            ..
        } => {
            json!({"type": "tool_start", "id": call_id, "name": name, "title": title, "args": args})
        }
        AgentEvent::ToolCallProgress { call_id, output } => {
            json!({"type": "tool_progress", "id": call_id, "output": output})
        }
        AgentEvent::ToolCallFinished {
            call_id,
            status,
            output,
            diffs,
        } => json!({
            "type": "tool_end",
            "id": call_id,
            "status": format!("{status:?}").to_lowercase(),
            "output": output,
            "files": diffs.iter().map(|d| d.path.display().to_string()).collect::<Vec<_>>(),
        }),
        AgentEvent::Plan(items) => json!({"type": "plan", "items": items}),
        AgentEvent::Usage {
            last,
            total,
            context_tokens,
            context_window,
            cost_usd,
        } => json!({
            "type": "usage", "last": last, "total": total,
            "contextTokens": context_tokens, "contextWindow": context_window,
            "costUsd": cost_usd,
        }),
        AgentEvent::Notice(n) => json!({"type": "notice", "message": n}),
    }
}
