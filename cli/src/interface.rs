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
    Box,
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
    PaperCopy,
    FileTrashPurge,
    Translate,
    VaultInfo,
    VaultCreate,
    Doctor,
    SyncStatus,
    SyncConnectS3,
    SyncConnectWebdav,
    SyncConnectGit,
    SyncTest,
    SyncRun,
    SyncOverwrite,
    SyncDisconnect,
    WritingSyncStatus,
    WritingSyncConnect,
    WritingSyncDisconnect,
    WritingSyncRun,
    AppOpen,
    AppViews,
    AppSplit,
    AppClose,
    AppWindow,
    AppPresent,
    WorkflowAnalyze,
    WorkflowTranslate,
    WorkflowDeepRead,
    WorkflowReview,
    WorkflowScanCiting,
    WorkflowRefresh,
    WorkflowCheckCitations,
    JobList,
    JobStatus,
    JobWait,
    JobCancel,
    McpServe,
    McpTools,
    Help,
}

static HOSTED_PREFIX: LazyLock<Option<String>> = LazyLock::new(|| {
    crate::commands::desktop::turn_token()?;
    let exe = std::env::args_os().next().unwrap_or_default();
    Some(agentero_core::features::context::hosted_cli_prefix(
        std::path::Path::new(&exe),
    ))
});

pub fn prefix() -> &'static str {
    HOSTED_PREFIX.as_deref().unwrap_or("agentero")
}

pub static OPERATIONS: LazyLock<Vec<Operation>> = LazyLock::new(|| {
    let mut catalog: Vec<Operation> = serde_json::from_str(agentero_core::ops::CLI_INTERFACE_JSON)
        .expect("valid built-in command catalog");
    if let Some(prefix) = HOSTED_PREFIX.as_deref() {
        let example_prefix = format!("{prefix} ");
        catalog.retain_mut(|op| {
            if op.path == "workflow"
                || op.path.starts_with("workflow ")
                || op.path == "job"
                || op.path.starts_with("job ")
                || agentero_core::ops::get(&op.path.replace(' ', "."))
                    .is_some_and(|spec| spec.requires_standalone_cli())
            {
                return false;
            }
            op.args
                .retain(|p| !matches!(p.name, "to-vault" | "allow-vault"));
            if op.path == "mcp" {
                op.example = "agentero mcp tools --json".into();
            } else if op.path == "mcp tools" {
                op.example = "agentero mcp tools --allow write --json".into();
            } else if op.path == "file move" {
                op.behavior = Some("在当前知识库内移动文件或论文。dry-run 返回受影响条目。".into());
            }
            op.example = op.example.replace("agentero ", &example_prefix);
            true
        });
    }
    for op in &mut catalog {
        if op.result.is_some() && op.tool.is_none() {
            let route = Value::String(op.path.replace([' ', '-'], "_"));
            op.native = Some(
                serde_json::from_value(route)
                    .unwrap_or_else(|_| panic!("no CLI handler for {}", op.path)),
            );
        }
    }
    catalog
});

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
    let fields = crate::fields::available(op);
    if !fields.is_empty() {
        map.insert("fields".into(), serde_json::json!(fields));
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
        .map(|op| {
            let mut command = serde_json::json!(op);
            let fields = crate::fields::available(op);
            if !fields.is_empty() {
                command["fields"] = serde_json::json!(fields);
            }
            command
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
    let fields = crate::fields::available(op);
    if !fields.is_empty() {
        let label = if chinese {
            "可选字段（列表按条目选择）"
        } else {
            "Fields (per item for lists)"
        };
        footer.push_str(&format!(
            "\n\n{label} · --json --fields\n  {}",
            fields.join(", ")
        ));
    }
    let mut brief = String::new();
    if op.path == "paper regions" {
        brief.push_str(if chinese {
            "需要版面分析，缺失的 PNG 可能自动生成。\n"
        } else {
            "Requires layout. May generate missing PNGs.\n"
        });
    }
    if op.result.is_some() {
        if let Some(example) = op.example.lines().next() {
            brief.push_str(&format!("  {example}\n"));
        }
    } else {
        let target = format!("{} {}", prefix(), op.path);
        brief.push_str(&format!("  {} <command> -h\n", target.trim_end()));
    }
    brief.push_str(if chinese {
        "使用 --help 查看完整参数和输出字段。"
    } else {
        "See --help for all options and output fields."
    });
    let mut cmd = Command::new(name)
        .about(if chinese {
            op.about.clone()
        } else {
            op.about_en.clone()
        })
        .after_help(brief)
        .after_long_help(footer)
        .disable_help_subcommand(true);
    if op.hidden {
        cmd = cmd.hide(true);
    }
    if op.path.is_empty() {
        cmd = cmd.version(env!("CARGO_PKG_VERSION"))
            .after_long_help(format!("Examples:\n  {}\n\nDocs: https://docs.agentero.app\nFeedback: https://github.com/poco-ai/Agentero/issues",op.example.replace('\n',"\n  ")));
    }
    for param in &op.args {
        let mut arg = Arg::new(param.name)
            .global(op.path.is_empty())
            .hide_short_help(op.path.is_empty())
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
        if param.name == "async" && op.args.iter().any(|p| p.name == "timeout") {
            arg = arg.conflicts_with("timeout");
        }
        if op.path == "workflow review" && param.name == "preview" {
            arg = arg.conflicts_with_all(["confirm", "async", "timeout"]);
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
    if let Some(prefix) = HOSTED_PREFIX.as_deref() {
        cmd = cmd.bin_name(prefix);
    }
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
