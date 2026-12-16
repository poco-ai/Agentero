//! The user-facing command catalog drives clap, machine help and the CLI adapter.
use crate::error::CliError;
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::LazyLock;

#[derive(Deserialize, Serialize)]
pub struct Operation {
    #[serde(skip)]
    pub native: Option<NativeCommand>,
    pub path: &'static str,
    about: String,
    about_en: String,
    behavior: Option<String>,
    returns: Option<String>,
    example: String,
    pub tool: Option<&'static str>,
    pub result: Option<&'static str>,
    /// Hide this command from help listings (still dispatchable).
    #[serde(default, skip_serializing_if = "is_false")]
    hidden: bool,
    pub args: Vec<Parameter>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Deserialize, Serialize)]
pub struct Parameter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<Binding>,
    pub name: &'static str,
    help: String,
    help_en: String,
    #[serde(default)]
    positional: bool,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    many: bool,
    kind: Option<&'static str>,
    default: Option<&'static str>,
    choices: Option<Vec<&'static str>>,
    min: Option<f64>,
    max: Option<f64>,
}

#[derive(Deserialize, Serialize)]
pub struct Binding {
    pub field: Option<&'static str>,
    pub decode: Option<Decode>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Decode {
    Omit,
    SourceOrStdin,
    Pages,
    SectionOrSections,
    FileContent,
    TextFile,
    InlineContent,
    JsonMember,
    InlineJsonMember,
}

/// Local command names are parsed when the catalog loads. Adding a command requires
/// an executable match arm in the terminal dispatcher.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeCommand {
    PaperImportPdf,
    PaperImportBib,
    PaperNoteFetch,
    PaperDownload,
    PaperExtract,
    PaperAnalyze,
    PaperLink,
    PaperCopy,
    FileTrashPurge,
    FeedList,
    FeedAdd,
    FeedRefresh,
    FeedItemList,
    FeedItemMark,
    FeedRemove,
    Translate,
    VaultInfo,
    VaultCreate,
    VaultCheck,
    VaultRepair,
    SyncStatus,
    SyncConnectS3,
    SyncConnectWebdav,
    SyncConnectGit,
    SyncTest,
    SyncRun,
    SyncOverwrite,
    SyncDisconnect,
    AppOpen,
    AppViews,
    AppSplit,
    AppClose,
    AppWindow,
    AppPresent,
    McpServe,
    McpTools,
    Help,
}

pub static OPERATIONS: LazyLock<Vec<Operation>> = LazyLock::new(|| {
    let mut catalog: Vec<Operation> = serde_json::from_str(agentero_core::ops::CLI_INTERFACE_JSON)
        .expect("valid built-in command catalog");
    for op in &mut catalog {
        if op.result.is_some() && op.tool.is_none() {
            let route = Value::String(op.path.replace(' ', "_"));
            op.native = Some(
                serde_json::from_value(route)
                    .unwrap_or_else(|_| panic!("no CLI handler for {}", op.path)),
            );
        }
    }
    catalog
});

fn is_turn_allowed_path(path: &str, tool: Option<&str>) -> bool {
    tool.is_some_and(agentero_core::features::evidence::scoped_operation)
        || path == "app present"
        || path.starts_with("app ")
        || path.starts_with("machine ")
        || path.starts_with("campaign ")
        || path.starts_with("run ")
        || path.starts_with("metric ")
}

fn compact_param(p: &Parameter) -> Value {
    let mut map = Map::new();
    map.insert("name".into(), Value::String(p.name.into()));
    map.insert("help".into(), Value::String(p.help_en.clone()));
    if p.positional {
        map.insert("positional".into(), Value::Bool(true));
    }
    if p.required {
        map.insert("required".into(), Value::Bool(true));
    }
    if p.many {
        map.insert("many".into(), Value::Bool(true));
    }
    if let Some(kind) = p.kind {
        map.insert("kind".into(), Value::String(kind.into()));
    }
    if let Some(default) = p.default {
        map.insert("default".into(), Value::String(default.into()));
    }
    if let Some(choices) = &p.choices {
        map.insert("choices".into(), serde_json::json!(choices));
    }
    if let Some(min) = p.min {
        map.insert("min".into(), serde_json::json!(min));
    }
    if let Some(max) = p.max {
        map.insert("max".into(), serde_json::json!(max));
    }
    Value::Object(map)
}

pub fn compact_operation(op: &Operation) -> Value {
    let scoped = std::env::var_os("AGENTERO_CONTEXT_GRANT").is_some();
    let mut map = Map::new();
    map.insert("path".into(), Value::String(op.path.into()));
    map.insert("about".into(), Value::String(op.about_en.clone()));
    if !op.example.is_empty() {
        map.insert("example".into(), Value::String(op.example.clone()));
    }
    if let Some(returns) = &op.returns {
        map.insert("returns".into(), Value::String(returns.clone()));
    }
    if let Some(tool) = op.tool {
        map.insert("tool".into(), Value::String(tool.into()));
    }
    if let Some(spec) = agentero_core::ops::get(&op.path.replace(' ', ".")) {
        map.insert("permission".into(), serde_json::json!(spec.permission));
    }
    if scoped {
        let evidence = op
            .tool
            .is_some_and(agentero_core::features::evidence::scoped_operation);
        map.insert("evidence".into(), Value::Bool(evidence));
        map.insert(
            "turn_allowed".into(),
            Value::Bool(is_turn_allowed_path(op.path, op.tool)),
        );
    }
    if !op.args.is_empty() {
        map.insert(
            "args".into(),
            Value::Array(op.args.iter().map(compact_param).collect()),
        );
    }
    Value::Object(map)
}

pub fn brief_help(prefix: &str) -> Value {
    let scoped = std::env::var_os("AGENTERO_CONTEXT_GRANT").is_some();
    let mut children = Vec::new();
    for op in OPERATIONS
        .iter()
        .filter(|op| !op.hidden && !op.path.is_empty())
    {
        if op.path.rsplit_once(' ').map_or("", |(group, _)| group) != prefix {
            continue;
        }
        let mut child = serde_json::json!({
            "path": op.path,
            "summary": op.about_en,
            "example": op.example.lines().next(),
        });
        let child_prefix = format!("{} ", op.path);
        let is_group = op.result.is_none();
        if scoped {
            if is_group {
                let ev_cmds: Vec<&str> = OPERATIONS
                    .iter()
                    .filter(|c| {
                        !c.hidden
                            && c.path.starts_with(&child_prefix)
                            && c.tool
                                .is_some_and(agentero_core::features::evidence::scoped_operation)
                    })
                    .map(|c| c.path)
                    .collect();
                let group_allowed = !ev_cmds.is_empty()
                    || OPERATIONS.iter().any(|c| {
                        !c.hidden
                            && c.path.starts_with(&child_prefix)
                            && is_turn_allowed_path(c.path, c.tool)
                    });
                child["evidence"] = Value::Bool(!ev_cmds.is_empty());
                child["turn_allowed"] = Value::Bool(group_allowed);
                if !ev_cmds.is_empty() {
                    child["evidence_commands"] = serde_json::json!(ev_cmds);
                }
            } else {
                child["evidence"] = Value::Bool(
                    op.tool
                        .is_some_and(agentero_core::features::evidence::scoped_operation),
                );
                child["turn_allowed"] = Value::Bool(is_turn_allowed_path(op.path, op.tool));
            }
        }
        if let Some(spec) = agentero_core::ops::get(&op.path.replace(' ', ".")) {
            child["permission"] = serde_json::json!(spec.permission);
        }
        children.push(child);
    }
    if children.is_empty() {
        if let Some(op) = operation(prefix) {
            children.push(compact_operation(op));
        }
    }
    serde_json::json!({"path":prefix,"commands":children})
}

pub fn json_help(prefix: &str, full: bool) -> Value {
    if !full {
        return brief_help(prefix);
    }
    let children: Vec<_> = OPERATIONS
        .iter()
        .filter(|op| {
            prefix.is_empty() || op.path == prefix || op.path.starts_with(&format!("{prefix} "))
        })
        .collect();
    serde_json::json!({"path": prefix, "commands": children})
}

pub fn operation(path: &str) -> Option<&'static Operation> {
    OPERATIONS.iter().find(|op| op.path == path)
}

fn build(op: &Operation, chinese: bool) -> Command {
    let name = op.path.split_whitespace().last().unwrap_or("agentero");
    let examples = op.example.replace('\n', "\n  ");
    let mut footer = format!(
        "{}\n  {examples}",
        if chinese { "示例" } else { "Examples" }
    );
    if let (true, Some(behavior)) = (chinese, &op.behavior) {
        footer.push_str(&format!("\n\n行为\n  {behavior}"));
    }
    if let Some(returns) = &op.returns {
        footer.push_str(&format!(
            "\n\n{}\n  {returns}",
            if chinese { "结果" } else { "Result" }
        ));
    }
    let mut cmd = Command::new(name)
        .about(if chinese {
            op.about.clone()
        } else {
            op.about_en.clone()
        })
        .after_help(footer)
        .disable_help_subcommand(true);
    if op.hidden {
        cmd = cmd.hide(true);
    }
    if op.path.is_empty() {
        cmd = cmd.version(env!("CARGO_PKG_VERSION"))
            .after_long_help(format!("Examples:\n  {}\n\nDocs: https://agentero-docs.poco-ai.com\nFeedback: https://github.com/poco-ai/Agentero/issues",op.example.replace('\n',"\n  ")));
    }
    for param in &op.args {
        let mut arg = Arg::new(param.name)
            .global(op.path.is_empty())
            .help(if chinese {
                param.help.clone()
            } else {
                param.help_en.clone()
            })
            .required(param.required);
        if !param.positional {
            arg = arg.long(param.name);
        }
        if param.kind == Some("bool") {
            arg = arg.action(ArgAction::SetTrue);
        } else {
            if param.many {
                arg = arg.action(ArgAction::Append);
                if param.positional {
                    arg = arg.num_args(1..);
                }
            }
            if let Some(default) = param.default {
                arg = arg.default_value(default);
            }
            if let Some(choices) = &param.choices {
                arg = arg.value_parser(clap::builder::PossibleValuesParser::new(
                    choices.iter().copied(),
                ));
            }
        }
        if param.name == "plain" || param.name == "text" {
            arg = arg.conflicts_with("json");
        }
        if matches!(param.name, "content" | "json-input")
            && op.args.iter().any(|p| p.name == "input")
        {
            arg = arg.conflicts_with("input");
        }
        if param.name == "dry-run" && op.args.iter().any(|p| p.name == "apply") {
            arg = arg.conflicts_with("apply");
        }
        cmd = cmd.arg(arg);
    }
    for child in OPERATIONS.iter().filter(|child| {
        !child.path.is_empty()
            && child.path.rsplit_once(' ').map_or("", |(parent, _)| parent) == op.path
    }) {
        cmd = cmd.subcommand(build(child, chinese));
    }
    cmd
}

pub fn root() -> Command {
    let chinese = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(std::env::var_os)
        .find(|v| !v.is_empty())
        .is_some_and(|v| v.to_string_lossy().to_ascii_lowercase().starts_with("zh"));
    let mut cmd = build(&OPERATIONS[0], chinese);
    cmd.build();
    cmd
}

pub fn arguments(op: &Operation, m: &ArgMatches) -> Result<Value, CliError> {
    let mut args = Map::new();
    for p in &op.args {
        if op.path == "mcp serve"
            && p.name == "listen"
            && m.value_source(p.name) == Some(clap::parser::ValueSource::DefaultValue)
        {
            continue;
        }
        let key = p.name.replace('-', "_");
        if p.kind == Some("bool") {
            if m.get_flag(p.name) {
                args.insert(key, Value::Bool(true));
            }
        } else if let Some(values) = m.get_many::<String>(p.name) {
            let parsed = values.map(|s| parse(p, s)).collect::<Result<Vec<_>, _>>()?;
            if p.many {
                args.insert(key, Value::Array(parsed));
            } else if let Some(v) = parsed.into_iter().next() {
                args.insert(key, v);
            }
        }
    }
    Ok(Value::Object(args))
}

fn parse(p: &Parameter, s: &str) -> Result<Value, CliError> {
    let invalid = || CliError::usage(format!("invalid {}: {s}", p.name));
    let value = match p.kind {
        Some("integer") => Value::from(s.parse::<u64>().map_err(|_| invalid())?),
        Some("number") => serde_json::Number::from_f64(s.parse().map_err(|_| invalid())?)
            .map(Value::Number)
            .ok_or_else(invalid)?,
        Some("json") => serde_json::from_str(s).map_err(|_| invalid())?,
        _ => Value::String(s.to_string()),
    };
    if let Some(n) = value.as_f64() {
        if p.min.is_some_and(|min| n < min) || p.max.is_some_and(|max| n > max) {
            return Err(invalid());
        }
    }
    Ok(value)
}
