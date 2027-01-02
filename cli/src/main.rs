//! Headless research CLI. The desktop and MCP transports share its data operations.
mod commands;
mod config;
mod dispatch;
mod error;
mod fields;
mod interface;
mod output;
mod prompt;
mod resolve;
mod style;

use clap::Command;
use error::CliError;
use output::OutputFormat;
use resolve::GlobalOpts;
use serde_json::json;
use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub const CLI_TASK_ID: &str = "agentero-cli-task";

fn env_prefers_json() -> bool {
    std::env::var("AGENTERO_OUTPUT").is_ok_and(|v| v.trim().eq_ignore_ascii_case("json"))
}

fn rewrite_paper_read_alias(argv: &mut Vec<OsString>) -> bool {
    let mut i = 0;
    while i < argv.len() {
        let Some(word) = argv[i].to_str() else {
            return false;
        };
        if word == "--" {
            return false;
        }
        if matches!(word, "--vault" | "--color" | "--fields") {
            i += 2;
            continue;
        }
        if matches!(word, "--json" | "--text" | "--no-input" | "--quiet") {
            i += 1;
            continue;
        }
        if word.starts_with('-') {
            return false;
        }
        if word == "paper" && argv.get(i + 1).is_some_and(|next| next == "read") {
            argv.remove(i);
            return true;
        }
        return false;
    }
    false
}

fn help_target(args: &[OsString]) -> Option<(Vec<String>, Command)> {
    let mut words = args.iter().take_while(|x| x.as_os_str() != "--").peekable();
    if !words
        .clone()
        .any(|x| x.as_os_str() == "-h" || x.as_os_str() == "--help")
    {
        return None;
    }
    let mut current = interface::root();
    let mut route = Vec::new();
    while let Some(word) = words.next() {
        let Some(word) = word.to_str() else { continue };
        if matches!(word, "--vault" | "--color" | "--fields") {
            words.next();
            continue;
        }
        if word.starts_with('-') {
            continue;
        }
        if let Some(child) = current.find_subcommand(word) {
            route.push(word.to_owned());
            current = child.clone();
        } else if current.has_subcommands() {
            return None;
        } else {
            break;
        }
    }
    Some((route, current))
}

fn text_help(mut cmd: Command, long: bool) -> ExitCode {
    display_help(
        if long {
            cmd.render_long_help()
        } else {
            cmd.render_help()
        },
        false,
    )
}

fn display_help(body: impl std::fmt::Display, json: bool) -> ExitCode {
    match writeln!(io::stdout().lock(), "{body}") {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(e) => fail(e.into(), json),
    }
}

fn main() -> ExitCode {
    if let Some(status) = agentero_core::features::import::pdf_parse::try_run_pdf_parse_worker() {
        return ExitCode::from(status as u8);
    }
    let mut argv: Vec<_> = std::env::args_os().skip(1).collect();
    // Private desktop transport, deliberately excluded from the public command tree.
    if argv.first().is_some_and(|arg| arg == "--instructions-v1") {
        use agentero_core::features::{context::TURN_ENV, vault::instructions};
        if argv.len() != 3
            || std::env::var_os(TURN_ENV).is_some()
            || argv[1].to_str() != Some(instructions::bundle_id().as_str())
        {
            return fail(
                CliError::usage("A matching standalone instruction bundle is required"),
                true,
            );
        }
        let result = (|| -> Result<_, agentero_core::error::AppError> {
            let request = serde_json::from_str(&argv[2].to_string_lossy())?;
            instructions::maintain(&std::env::current_dir()?, request)
        })();
        return match result {
            Ok(plan) => display_help(json!(plan), true),
            Err(e) => fail(e.into(), true),
        };
    }
    // ACP process-tree wrapper. Intercepted before argument parsing: it must not
    // appear in help, and the wrapped agent's own flags (including `--help`)
    // belong to the agent, not to this CLI.
    if let Some(code) = commands::acp_wrap::try_run(&argv) {
        return ExitCode::from(code as u8);
    }
    // Private prefix supplied by the desktop. It conveys no authority by itself.
    let hosted = argv
        .first()
        .is_some_and(|arg| arg == agentero_core::features::context::HOSTED_FLAG);
    if let Err(err) = commands::desktop::check_binding(hosted) {
        return fail(err, true);
    }
    if hosted {
        argv.remove(0);
    }
    let aliased_paper_read = rewrite_paper_read_alias(&mut argv);
    let has = |flag: &str| {
        argv.iter()
            .take_while(|a| a.as_os_str() != "--")
            .filter_map(|a| a.to_str())
            .any(|a| a.split('=').next() == Some(flag))
    };
    let json_mode = has("--json")
        || (!has("--text") && !has("--plain") && (has("--fields") || env_prefers_json()));
    if let Some((route, cmd)) = help_target(&argv) {
        if has("--json") {
            return display_help(interface::json_help(&route.join(" "), has("--full")), true);
        }
        return text_help(cmd, has("--help"));
    }
    let root = interface::root();
    let matches = match root.clone().try_get_matches_from(
        std::iter::once(OsString::from(root.get_bin_name().unwrap_or("agentero"))).chain(argv),
    ) {
        Ok(m) => m,
        Err(err) if !err.use_stderr() => {
            let _ = err.print();
            return ExitCode::SUCCESS;
        }
        Err(err) => return fail(CliError::usage(err.to_string()), json_mode),
    };
    let mut m = &matches;
    let mut route = Vec::new();
    while let Some((sub, child)) = m.subcommand() {
        route.push(sub);
        m = child;
    }
    let path = route.join(" ");
    let op = interface::operation(&path).expect("registered command");
    let explicit_json = m.get_flag("json");
    let explicit_text = m.get_flag("text");
    if op.result.is_none() || path == "help" {
        let target = if path == "help" {
            m.get_many::<String>("command")
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect::<Vec<_>>()
        } else {
            route
        };
        let mut cmd = &root;
        for word in &target {
            let Some(child) = cmd.find_subcommand(word) else {
                return fail(
                    CliError::usage(format!("unknown help topic: {word}")),
                    explicit_json || (!explicit_text && env_prefers_json()),
                );
            };
            cmd = child;
        }
        let full = path == "help" && m.get_flag("full");
        if explicit_json {
            return display_help(
                interface::json_help(&target.join(" "), full && !m.get_flag("brief")),
                true,
            );
        }
        return text_help(cmd.clone(), full);
    }
    let desktop_turn = commands::desktop::turn_token().is_some();
    let plain = m.try_get_one::<bool>("plain").ok().flatten() == Some(&true);
    // clap checks conflicts per subcommand. Global flags on opposite sides
    // of a subcommand are only available together on the final matches.
    if (explicit_text || plain) && (explicit_json || m.contains_id("fields")) {
        return fail(
            CliError::usage("--json and --fields cannot be combined with --text or --plain"),
            explicit_json,
        );
    }
    let json = explicit_json
        || (!explicit_text
            && !plain
            && (env_prefers_json()
                || m.contains_id("fields")
                || (desktop_turn && !output::compact(&path))));
    let args = match interface::arguments(op, m) {
        Ok(v) => v,
        Err(e) => return fail(e, json),
    };
    let fields = match m
        .get_one::<String>("fields")
        .map(|s| fields::parse(op, s))
        .transpose()
    {
        Ok(fields) => fields,
        Err(err) => return fail(err, json),
    };
    if aliased_paper_read && !json && !m.get_flag("quiet") {
        eprintln!("note: `paper read` is an alias for top-level `read`");
    }
    let format = if json {
        OutputFormat::Json
    } else {
        OutputFormat::Text
    };
    let color = match m.get_one::<String>("color").map(String::as_str) {
        Some("always") => style::ColorWhen::Always,
        Some("never") => style::ColorWhen::Never,
        _ => style::ColorWhen::Auto,
    };
    let g = GlobalOpts {
        vault_flag: m.get_one::<String>("vault").map(Into::into),
        yes: args["yes"] == true,
        // A hosted command may have a terminal. Only the desktop can request approval.
        no_input: m.get_flag("no-input") || json || desktop_turn,
        quiet: m.get_flag("quiet"),
        translator_url: None,
        format,
        style: if json {
            style::Style::new(false)
        } else {
            style::Style::from_when(color)
        },
    };
    if !json && !g.quiet {
        let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn"))
            .try_init();
    }
    if let Ok(loaded) = agentero_core::features::settings::AppSettingsStore::load().get() {
        let _ = agentero_core::http::configure_proxy(
            loaded.settings.network_proxy_enabled,
            &loaded.settings.network_proxy_url,
        );
    }
    agentero_core::features::import::institution_proxy::load_institution_proxy_from_settings();
    agentero_core::features::import::openreview::load_openreview_from_settings();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return fail(e.into(), json),
    };
    let cancelled = Arc::new(AtomicBool::new(false));
    let probe = Arc::clone(&cancelled);
    agentero_core::cancel::install_cancel_probe(move |id| {
        id == CLI_TASK_ID && probe.load(Ordering::Acquire)
    });
    let source = m.try_get_one::<String>("source").ok().flatten();
    let part = m
        .try_get_one::<String>("part")
        .ok()
        .flatten()
        .map(String::as_str);
    let (interrupted, mut result) = runtime.block_on(async {
        let work = dispatch::run(op, args, &g);
        tokio::pin!(work);
        if path == "mcp serve" {
            return (false, Some(work.await));
        }
        tokio::select! {
            output=&mut work=>(false,Some(output)),
            _=tokio::signal::ctrl_c()=>{
                cancelled.store(true,Ordering::Release);
                let finish_write = !path.starts_with("workflow ")
                    && agentero_core::ops::get(&path.replace(' ', ".")).is_some_and(|o| {
                        matches!(
                            o.side_effects,
                            agentero_core::ops::OpSideEffect::Write
                                | agentero_core::ops::OpSideEffect::Destructive
                        )
                    });
                let receipt=if finish_write{Some(work.await)}else{None};
                (true,receipt)
            }
        }
    });
    // Only the normal text renderer needs the private change list.
    if (json || interrupted) && path == "paper update" {
        if let Some(Ok(serde_json::Value::Object(receipt))) = &mut result {
            receipt.remove("_changed_fields");
        }
    }
    if interrupted {
        let details = match result {
            Some(Ok(receipt)) => json!({"completed":receipt}),
            Some(Err(err)) => {
                json!({"cause":{"code":err.code,"message":err.message,"details":err.details}})
            }
            None => json!({}),
        };
        if json {
            eprintln!(
                "{}",
                json!({"error":{"code":"interrupted","message":"interrupted","details":details,"hint":"Inspect the operation receipt before retrying."}})
            )
        } else {
            eprintln!("Interrupted. {details}")
        }
        return ExitCode::from(130);
    }
    let result = result.expect("completed operation has an outcome");
    let partial = result.as_ref().is_ok_and(|v| {
        v["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|i| i["outcome"] == "failed"))
    });
    match result {
        Ok(result) => {
            let result = match fields.as_deref() {
                Some(cols) => fields::project(result, cols),
                None => result,
            };
            match output::print(&path, result, json, plain, g.style) {
                Ok(()) if partial => fail(
                    CliError::message("Some items failed. Retry only the failed items."),
                    json,
                ),
                Ok(()) => ExitCode::SUCCESS,
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
                Err(e) => fail(e.into(), json),
            }
        }
        Err(e) => fail_command(e, json, source.map(String::as_str), part),
    }
}

fn fail(e: CliError, json_mode: bool) -> ExitCode {
    fail_command(e, json_mode, None, None)
}

fn fail_command(
    e: CliError,
    json_mode: bool,
    source: Option<&str>,
    part: Option<&str>,
) -> ExitCode {
    let exit = e.exit_code();
    let hint = match e.code.as_str() {
        "paper_ambiguous" | "ambiguous" if !json_mode => {
            "Retry with the exact vault-relative path."
        }
        "ambiguous_quote" | "ambiguous_section" | "paper_ambiguous" | "ambiguous" => {
            "Choose one of the candidates in details and retry with its citation, locator, or path."
        }
        "revision_conflict" => "Read the current revision before retrying.",
        "context_scope" => "Remove --vault and keep the desktop binding.",
        "invalid_citation" => {
            "Copy the read_ref or complete agentero://cite/ URI unchanged, or read the source path."
        }
        "missing_layout" | "layout_index_missing" => {
            "Use an available text section or body search. Do not infer PDF locations."
        }
        "source_not_found" => "Check the source path, outline and available assets.",
        "scope_denied" => "Check the active Vault, path and desktop turn.",
        "permission_denied" => "Check the operation's permissions before retrying.",
        "vault_required" | "vault_not_found" if commands::desktop::turn_token().is_some() => {
            "Check the desktop vault binding."
        }
        "vault_required" | "vault_not_found" => "Run agentero vault list or specify --vault.",
        "stale_citation" | "stale_cursor" => "Repeat the original search or listing.",
        "usage" if e.details.get("next").is_some() => "See help read --json.",
        "usage" => "Run the command with --help.",
        _ => "",
    };
    if json_mode {
        let retryable = matches!(
            e.code.as_str(),
            "busy"
                | "rate_limited"
                | "service_unavailable"
                | "provider_unavailable"
                | "layout_provider_unavailable"
        );
        let mut details = *e.details;
        let next = details.as_object_mut().and_then(|map| map.remove("next"));
        let mut error = json!({"code":e.code,"message":e.message,"details":details,"hint":hint,"retryable":retryable});
        if let Some(next) = next {
            error["next"] = next;
        }
        eprintln!("{}", json!({"error":error}))
    } else {
        eprintln!("{} ({})", e.message, e.code);
        if output::show_candidates(&e.details, source, part) {
            return ExitCode::from(exit as u8);
        }
        if !hint.is_empty() {
            eprintln!("{hint}")
        }
    }
    ExitCode::from(exit as u8)
}
