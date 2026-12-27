//! Headless research CLI. The desktop and MCP transports share its data operations.
mod commands;
mod config;
mod dispatch;
mod error;
mod interface;
mod output;
mod prompt;
mod resolve;
mod style;

use clap::Command;
use error::CliError;
use output::OutputFormat;
use resolve::GlobalOpts;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub const CLI_TASK_ID: &str = "agentero-cli-task";

fn env_prefers_json() -> bool {
    use agentero_core::features::context::TURN_ENV;
    std::env::var_os(TURN_ENV).is_some_and(|v| !v.is_empty())
        || std::env::var("AGENTERO_OUTPUT")
            .ok()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("json"))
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
    let explicit_json = argv
        .iter()
        .take_while(|x| x.as_os_str() != "--")
        .any(|x| x.as_os_str() == "--json");
    let explicit_text_or_plain = argv
        .iter()
        .take_while(|x| x.as_os_str() != "--")
        .any(|x| x.as_os_str() == "--text" || x.as_os_str() == "--plain");
    let json_mode = explicit_json || (!explicit_text_or_plain && env_prefers_json());
    if let Some((route, mut cmd)) = help_target(&argv) {
        if explicit_json {
            let full = argv
                .iter()
                .take_while(|x| x.as_os_str() != "--")
                .any(|x| x.as_os_str() == "--full");
            return display_help(interface::json_help(&route.join(" "), full), true);
        }
        return display_help(cmd.render_long_help(), false);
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
        if explicit_json {
            let prefix = target.join(" ");
            let full = path == "help" && m.get_flag("full") && !m.get_flag("brief");
            return display_help(interface::json_help(&prefix, full), true);
        } else {
            return display_help(cmd.clone().render_long_help(), false);
        }
    }
    let args = match interface::arguments(op, m) {
        Ok(v) => v,
        Err(e) => return fail(e, json_mode),
    };
    let plain = args["plain"] == true;
    let json = explicit_json || (!explicit_text && !plain && env_prefers_json());
    let fields: Option<Vec<String>> = match m.get_one::<String>("fields") {
        Some(raw) => {
            let cols: Vec<String> = raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if cols.is_empty() {
                return fail(
                    CliError::usage("--fields requires at least one field name"),
                    json,
                );
            }
            Some(cols)
        }
        None => None,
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
        no_input: m.get_flag("no-input") || json || commands::desktop::turn_token().is_some(),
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
    let (interrupted,result)=runtime.block_on(async {
        let work=dispatch::run(op,args,&g);
        tokio::pin!(work);
        if path == "mcp serve" { return (false, Some(work.await)); }
        tokio::select!{
            output=&mut work=>(false,Some(output)),
            _=tokio::signal::ctrl_c()=>{
                cancelled.store(true,Ordering::Release);
                let finish_write=agentero_core::ops::get(&path.replace(' ',".")).is_some_and(|o|matches!(o.side_effects,agentero_core::ops::OpSideEffect::Write|agentero_core::ops::OpSideEffect::Destructive));
                let receipt=if finish_write{Some(work.await)}else{None};
                (true,receipt)
            }
        }
    });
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
                Some(cols) => project_fields(result, cols),
                None => result,
            };
            match print_result(&path, result, json, plain, g.style) {
                Ok(()) if partial => fail(
                    CliError::message("Some items failed. Retry only the failed items."),
                    json,
                ),
                Ok(()) => ExitCode::SUCCESS,
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
                Err(e) => fail(e.into(), json),
            }
        }
        Err(e) => fail(e, json),
    }
}

fn lookup_field<'a>(obj: &'a serde_json::Map<String, Value>, field: &str) -> Option<&'a Value> {
    if let Some(v) = obj.get(field) {
        return Some(v);
    }
    if !field.contains('.') {
        return None;
    }
    let mut parts = field.split('.');
    let mut current = obj.get(parts.next()?)?;
    for part in parts {
        current = current.as_object()?.get(part)?;
    }
    Some(current)
}

fn project_object(obj: &serde_json::Map<String, Value>, fields: &[String]) -> Value {
    let mut out = serde_json::Map::new();
    for field in fields {
        if let Some(val) = lookup_field(obj, field) {
            out.insert(field.clone(), val.clone());
        }
    }
    Value::Object(out)
}

fn project_fields(mut data: Value, fields: &[String]) -> Value {
    let Some(obj) = data.as_object_mut() else {
        return data;
    };
    for list_key in ["items", "tools"] {
        if let Some(rows) = obj.get_mut(list_key).and_then(Value::as_array_mut) {
            for row in rows.iter_mut() {
                if let Some(map) = row.as_object() {
                    *row = project_object(map, fields);
                }
            }
            return data;
        }
    }
    project_object(obj, fields)
}

fn print_result(
    path: &str,
    mut data: Value,
    json_mode: bool,
    plain: bool,
    style: style::Style,
) -> io::Result<()> {
    if path == "mcp serve" {
        return Ok(());
    }
    let lines = data.as_object_mut().and_then(|obj| obj.remove("lines"));
    let mut stdout = io::stdout().lock();
    if json_mode {
        writeln!(stdout, "{data}")
    } else if plain {
        // `search` and `paper regions` print a turn `read_ref` when hosted or
        // the durable `cite` otherwise; `paper search`/`discover` print the
        // importable identifier for piping into `paper import id`.
        for item in data["items"].as_array().into_iter().flatten() {
            let value = match path {
                "search" | "paper regions" => {
                    item["read_ref"].as_str().or_else(|| item["cite"].as_str())
                }
                "paper search" | "paper discover" => item["identifier"].as_str(),
                _ => item["id"].as_str(),
            };
            if let Some(id) = value {
                writeln!(stdout, "{id}")?;
            }
        }
        Ok(())
    } else if let Some(raw) = data["text"].as_str().or_else(|| data["content"].as_str()) {
        write!(stdout, "{raw}")
    } else if let Some(lines) = lines.as_ref().and_then(Value::as_array) {
        for line in lines.iter().filter_map(Value::as_str) {
            writeln!(stdout, "{line}")?;
        }
        Ok(())
    } else if let Some(items) = data["items"]
        .as_array()
        .or_else(|| data["tools"].as_array())
    {
        for item in items {
            // `identifier` beats `source` as a label: for search/discover
            // candidates the identifier is what the user pastes into
            // `paper import id`, while the source is supporting metadata.
            let label = ["id", "path", "identifier", "region", "name", "source"]
                .iter()
                .find_map(|k| item[k].as_str());
            let detail = [
                "title",
                "excerpt",
                "outcome",
                "description",
                "name",
                "message",
            ]
            .iter()
            .find_map(|k| item[k].as_str())
            .unwrap_or("");
            if let Some(label) = label {
                write!(stdout, "{}", style.path(label))?;
                if !detail.is_empty() && detail != label {
                    write!(stdout, "  {detail}")?;
                }
                writeln!(stdout)?;
                if let Some(image) = item["image"].as_str() {
                    writeln!(stdout, "  {}", style.dim(image))?;
                }
                if let Some(cite) = item["cite"].as_str() {
                    writeln!(stdout, "  {}", style.dim(cite))?;
                }
            } else {
                writeln!(stdout, "{item}")?;
            }
        }
        Ok(())
    } else if let Some(obj) = data.as_object() {
        for (key, value) in obj {
            if value.is_null() || key == "data_base64" {
                continue;
            }
            write!(stdout, "{}  ", style.bold(key))?;
            if let Some(text) = value.as_str() {
                writeln!(stdout, "{text}")?;
            } else {
                writeln!(stdout, "{value}")?;
            }
        }
        Ok(())
    } else {
        writeln!(stdout, "{data}")
    }
}

fn fail(e: CliError, json_mode: bool) -> ExitCode {
    let exit = e.exit_code();
    let hint = match e.code.as_str() {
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
        if !hint.is_empty() {
            eprintln!("{hint}")
        }
    }
    ExitCode::from(exit as u8)
}
