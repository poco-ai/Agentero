use crate::commands::{
    desktop, doctor, export, import, layout, mcp, paper, sync, translate, vault, workflow, writing,
};
use crate::error::{CliError, ExitCode};
use crate::interface::{Decode, Operation};
use crate::resolve::{resolve_vault, GlobalOpts};
use agentero_core::features::evidence;
use base64::Engine;
use serde_json::{json, Value};
use std::io::{self, IsTerminal, Read};
use std::path::{Path, PathBuf};

pub(crate) fn string<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args[key].as_str()
}
pub(crate) fn strings(args: &Value, key: &str) -> Vec<String> {
    args[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}
pub(crate) fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, CliError> {
    string(args, key).ok_or_else(|| CliError::usage(format!("missing {key}")))
}
pub(crate) fn input(path: &str) -> Result<Vec<u8>, CliError> {
    if path == "-" {
        if io::stdin().is_terminal() {
            return Err(CliError::usage(
                "connect stdin to a pipe or provide an input file",
            ));
        }
        let mut buf = Vec::new();
        io::stdin().lock().read_to_end(&mut buf)?;
        Ok(buf)
    } else {
        Ok(std::fs::read(path)?)
    }
}
pub(crate) fn input_text(path: &str) -> Result<String, CliError> {
    String::from_utf8(input(path)?).map_err(|_| CliError::usage("expected UTF-8 input"))
}

fn source_from_stdin() -> Result<Value, CliError> {
    let body = input_text("-")?;
    let mut lines = body.lines().filter(|s| !s.is_empty());
    let source = lines.next().ok_or_else(|| {
        CliError::new(
            "source_not_found",
            "stdin contains no source",
            ExitCode::Vault,
        )
    })?;
    if lines.next().is_some() {
        return Err(CliError::new(
            "expected_one_source",
            "pass exactly one source; add --limit 1 to the upstream search",
            ExitCode::Usage,
        ));
    }
    Ok(json!(source))
}

fn normalize(operation: &Operation, mut a: Value) -> Result<Value, CliError> {
    let values = a.as_object_mut().expect("object parameters");
    for param in &operation.args {
        let Some(binding) = &param.binding else {
            continue;
        };
        let key = param.name.replace('-', "_");
        let Some(value) = values.remove(&key) else {
            continue;
        };
        let target = binding.field.unwrap_or(&key);
        let text = || {
            value
                .as_str()
                .ok_or_else(|| CliError::usage(format!("expected text for {}", param.name)))
        };
        let value = match binding.decode {
            Some(Decode::Omit) => continue,
            Some(Decode::SourceOrStdin) if value == "-" => source_from_stdin()?,
            Some(Decode::Pages) => json!(evidence::parse_pages(text()?)?),
            Some(Decode::Box) => {
                let parts: Vec<f64> = text()?
                    .split(',')
                    .map(|part| {
                        part.trim().parse::<f64>().map_err(|_| {
                            CliError::usage("box must be four comma-separated numbers: x,y,w,h")
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                if parts.len() != 4 || !parts.iter().all(|v| v.is_finite()) {
                    return Err(CliError::usage(
                        "box must be four finite comma-separated numbers: x,y,w,h",
                    ));
                }
                json!(parts)
            }
            Some(Decode::SectionOrSections) => {
                if let Some(items) = value.as_array() {
                    if items.len() == 1 {
                        values.insert("section".into(), items[0].clone());
                    } else if items.len() > 1 {
                        values.insert("sections".into(), Value::Array(items.clone()));
                    }
                    continue;
                }
                value
            }
            Some(Decode::FileContent)
                if values.get("encoding").and_then(Value::as_str) == Some("binary") =>
            {
                values.insert("encoding".into(), json!("base64"));
                json!(base64::engine::general_purpose::STANDARD.encode(input(text()?)?))
            }
            Some(Decode::FileContent | Decode::TextFile) => json!(input_text(text()?)?),
            Some(Decode::InlineContent)
                if values.get("encoding").and_then(Value::as_str) == Some("binary") =>
            {
                values.insert("encoding".into(), json!("base64"));
                json!(base64::engine::general_purpose::STANDARD.encode(text()?.as_bytes()))
            }
            Some(Decode::InlineContent) => json!(text()?),
            Some(Decode::JsonMember) => {
                let mut payload: Value = serde_json::from_slice(&input(text()?)?)
                    .map_err(|e| CliError::usage(format!("invalid table input: {e}")))?;
                if payload.is_array() {
                    payload
                } else {
                    payload
                        .as_object_mut()
                        .and_then(|o| o.remove(target))
                        .ok_or_else(|| {
                            CliError::usage(format!(
                                "expected a JSON array or an object containing {target}"
                            ))
                        })?
                }
            }
            Some(Decode::InlineJsonMember) => {
                let mut payload: Value = serde_json::from_str(text()?)
                    .map_err(|e| CliError::usage(format!("invalid inline JSON input: {e}")))?;
                if payload.is_array() {
                    payload
                } else {
                    payload
                        .as_object_mut()
                        .and_then(|o| o.remove(target))
                        .ok_or_else(|| {
                            CliError::usage(format!(
                                "expected a JSON array or an object containing {target}"
                            ))
                        })?
                }
            }
            Some(Decode::SourceOrStdin) | None => value,
        };
        values.insert(target.into(), value);
    }
    let op = operation.tool.expect("shared operation");
    if matches!(
        op,
        "paper_note_append" | "paper_note_replace" | "file_write"
    ) && !values.contains_key("content")
    {
        return Err(CliError::usage(
            "provide --input FILE (or -) or --content TEXT",
        ));
    }
    if matches!(op, "paper_note_append" | "annotation_add")
        || (op == "file_write" && values.get("mode") == Some(&json!("append")))
    {
        values
            .entry("request_id")
            .or_insert_with(|| json!(uuid::Uuid::new_v4().to_string()));
    }
    Ok(a)
}

pub async fn run(op: &Operation, a: Value, g: &GlobalOpts) -> Result<Value, CliError> {
    let render_output = if op.tool == Some("paper_render") {
        string(&a, "output").map(str::to_owned)
    } else {
        None
    };
    if desktop::turn_token().is_some() && !op.path.starts_with("app ") {
        if op.path.starts_with("workflow ") || op.path.starts_with("job ") {
            return Err(CliError::new(
                "scope_denied",
                "workflow and job commands are not available inside a hosted desktop turn",
                ExitCode::NeedsConfirmation,
            ));
        }
        desktop::validate_hosted_vault(g)?;
        if let Some(tool) = op.tool {
            let export_output = string(&a, "output").unwrap_or("-").to_owned();
            let mut result = desktop::run(tool, normalize(op, a)?, g).await?;
            // Hosted output files use the same permission and path checks as other writes.
            let (path, field, encoding) = match (tool, render_output) {
                ("paper_export", _) if export_output != "-" => (export_output, "content", "utf8"),
                ("paper_render", Some(path)) => (path, "data_base64", "base64"),
                _ => return Ok(result),
            };
            let mut write = json!({"path":path,"content":result[field].take(),"mode":"create"});
            if encoding == "base64" {
                write["encoding"] = json!(encoding);
            }
            desktop::run("file_write", write, g).await?;
            if tool == "paper_export" {
                return Ok(json!({"format":result["format"],"count":result["count"],"path":path}));
            }
            result.as_object_mut().unwrap().remove(field);
            result["output"] = json!(path);
            return Ok(result);
        }
        desktop::run(&op.path.replace(' ', "."), a.clone(), g).await?;
    }
    if op.path == "vault list" {
        return vault::inventory(g);
    }
    if let Some(tool) = op.tool {
        let vault = if tool == "paper_search"
            && g.vault_flag.is_none()
            && std::env::var_os("AGENTERO_VAULT").is_none()
        {
            resolve_vault(g).unwrap_or_default()
        } else {
            resolve_vault(g)?
        };
        if tool == "paper_export" {
            let output = string(&a, "output").unwrap_or("-").to_owned();
            return export::run(&vault, normalize(op, a)?, &output, g).await;
        }
        if tool == "paper_analyze" {
            return layout::dispatch(&vault, normalize(op, a.clone())?, &a, g).await;
        }
        let mut normalized = normalize(op, a)?;
        if let Some(target) = string(&normalized, "to_vault") {
            normalized["to_vault"] = json!(crate::resolve::named_vault(Path::new(target))?);
        }
        return write_render_output(
            agentero_core::ops::execute::run_local(
                &vault,
                tool,
                normalized,
                g.translator_base_url(),
            )
            .await?,
            render_output.as_deref(),
        );
    }
    use crate::interface::NativeCommand;
    let p = || required(&a, "paper").map(str::to_owned);
    match op.native.expect("local command was validated at startup") {
        NativeCommand::McpServe | NativeCommand::McpTools => mcp::run(op.path, a, g).await,
        NativeCommand::SyncStatus
        | NativeCommand::SyncConnectS3
        | NativeCommand::SyncConnectWebdav
        | NativeCommand::SyncConnectGit
        | NativeCommand::SyncTest
        | NativeCommand::SyncRun
        | NativeCommand::SyncOverwrite
        | NativeCommand::SyncDisconnect => sync::dispatch(op.path, &a, g).await,
        NativeCommand::WritingSyncStatus
        | NativeCommand::WritingSyncConnect
        | NativeCommand::WritingSyncDisconnect
        | NativeCommand::WritingSyncRun => writing::dispatch(op.path, &a, g).await,
        NativeCommand::AppOpen
        | NativeCommand::AppViews
        | NativeCommand::AppSplit
        | NativeCommand::AppClose
        | NativeCommand::AppWindow
        | NativeCommand::AppPresent => desktop::run(op.path, a, g).await,
        NativeCommand::WorkflowAnalyze => {
            let mut body = json!({ "paper": required(&a, "paper")? });
            if a["refresh"] == true {
                body["refresh"] = json!(true);
            }
            workflow::submit(
                "workflow analyze",
                body,
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::WorkflowTranslate => {
            let mut body = json!({ "paper": required(&a, "paper")? });
            if a["refresh"] == true {
                body["refresh"] = json!(true);
            }
            workflow::submit(
                "workflow translate",
                body,
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::WorkflowReview => workflow::review(&a, g).await,
        NativeCommand::WorkflowDeepRead => {
            workflow::submit(
                "workflow deep-read",
                json!({ "paper": required(&a, "paper")? }),
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::WorkflowScanCiting => {
            workflow::submit(
                "workflow scan-citing",
                json!({}),
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::WorkflowRefresh => {
            let papers = strings(&a, "papers");
            let all = a["all"] == true;
            if all == !papers.is_empty() {
                return Err(CliError::usage("specify either paper targets or --all"));
            }
            if all
                && !crate::prompt::confirm(
                    g,
                    "Refresh metadata for all papers in the vault?",
                    false,
                )?
            {
                return Err(CliError::needs_confirmation(
                    "whole-vault refresh cancelled; pass --yes to confirm non-interactively",
                ));
            }
            let mut body = json!({
                "all": all,
                "citations_only": a["citations_only"] == true,
            });
            if !all {
                body["papers"] = json!(papers);
            }
            workflow::submit(
                "workflow refresh",
                body,
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::WorkflowCheckCitations => {
            let mut body = json!({ "tex": required(&a, "tex")? });
            if a["refresh"] == true {
                body["refresh"] = json!(true);
            }
            workflow::submit(
                "workflow check-citations",
                body,
                a["async"] == true,
                a["timeout"].as_u64(),
                g,
            )
            .await
        }
        NativeCommand::JobList => workflow::job_list(a, g).await,
        NativeCommand::JobStatus => workflow::job_status(a, g).await,
        NativeCommand::JobWait => {
            workflow::wait_job(required(&a, "id")?, a["timeout"].as_u64(), g).await
        }
        NativeCommand::JobCancel => workflow::job_cancel(a, g).await,
        NativeCommand::VaultCreate => {
            vault::create_new(Path::new(required(&a, "directory")?), string(&a, "name"), g)
        }
        NativeCommand::VaultInfo => vault::info(g),
        NativeCommand::Doctor => doctor::run().await,
        NativeCommand::FileTrashPurge => purge(&a, g),
        NativeCommand::Translate => {
            let body = match (string(&a, "text"), string(&a, "input")) {
                (Some(t), None) => t.to_string(),
                (None, Some(i)) => input_text(i)?,
                _ => return Err(CliError::usage("provide TEXT or --input FILE")),
            };
            let dest = required(&a, "to")?;
            let src = string(&a, "from").unwrap_or("auto");
            let text = translate::run_raw(&body, dest, src, string(&a, "profile")).await?;
            Ok(json!({"text":text,"from":src,"to":dest}))
        }
        NativeCommand::PaperImportPdf => {
            import::import_pdf(
                g,
                &strings(&a, "inputs")
                    .into_iter()
                    .map(PathBuf::from)
                    .collect::<Vec<_>>(),
                required(&a, "into")?,
                a["no_recognize"] == true,
                a["analyze"] == true,
            )
            .await
        }
        NativeCommand::PaperImportBib => {
            import::import_bib(
                g,
                required(&a, "input")?,
                required(&a, "into")?,
                string(&a, "format").unwrap_or("auto"),
            )
            .await
        }
        NativeCommand::PaperNoteFetch => paper::fetch_notes(g, &p()?).await,
        NativeCommand::PaperDownload => paper::download_selected(&a, g).await,
        NativeCommand::PaperCopy => {
            let dest = agentero_core::fs::sanitize_vault_rel(required(&a, "into")?)
                .map_err(CliError::usage)?;
            let vault = resolve_vault(g)?;
            let link = a["link"] == true;
            let target = match (link, string(&a, "to_vault")) {
                (true, Some(to)) => {
                    let dst = crate::resolve::named_vault(Path::new(to))?;
                    if dst != vault {
                        return Err(CliError::usage(
                            "--link only supports linking within the current vault",
                        ));
                    }
                    vault
                }
                (true, None) => vault,
                (false, Some(to)) => {
                    let dst = crate::resolve::named_vault(Path::new(to))?;
                    if dst == vault {
                        return Err(CliError::usage(
                            "paper copy requires another vault; pass --link to link within this vault",
                        ));
                    }
                    dst
                }
                (false, None) => {
                    return Err(CliError::usage(
                        "pass --to-vault to copy to another vault, or --link to link within this vault",
                    ));
                }
            };
            paper::organize(g, &p()?, &target, &dest)
        }
        NativeCommand::Help => unreachable!("help is handled before dispatch"),
    }
}

fn write_render_output(mut result: Value, output_path: Option<&str>) -> Result<Value, CliError> {
    let Some(path) = output_path else {
        return Ok(result);
    };
    let Some(b64) = result
        .as_object_mut()
        .and_then(|obj| obj.remove("data_base64"))
        .and_then(|v| v.as_str().map(str::to_owned))
    else {
        return Ok(result);
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| CliError::message(format!("invalid rendered PNG data: {e}")))?;
    let dest = Path::new(path);
    if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    agentero_core::fs::atomic_write(dest, &bytes)
        .map_err(|e| CliError::message(format!("write rendered PNG to {path}: {e}")))?;
    if let Some(obj) = result.as_object_mut() {
        obj.insert("output".into(), json!(path));
    }
    Ok(result)
}

fn purge(a: &Value, g: &GlobalOpts) -> Result<Value, CliError> {
    use agentero_core::features::vault::trash;
    let vault = resolve_vault(g)?;
    let id = required(a, "id")?;
    let list = trash::list_trash(&vault)?;
    let (batch, stored) = id
        .split_once("::")
        .ok_or_else(|| CliError::usage("use a recovery ID from file trash list"))?;
    let entry = list
        .iter()
        .find(|e| e.batch_id == batch && e.stored == stored)
        .ok_or_else(|| CliError::new("not_found", "unknown trash entry", ExitCode::Vault))?;
    let preview = a["dry_run"] == true;
    if !preview {
        if !crate::prompt::confirm(g, &format!("Permanently remove {}?", entry.rel), false)? {
            return Err(CliError::needs_confirmation("purge cancelled"));
        }
        trash::purge_item(&vault, batch, stored)?;
    }
    Ok(
        json!({"changed":!preview,"preview":preview,"items":[{"id":id,"path":entry.rel,"outcome":if preview{"planned"}else{"purged"}}]}),
    )
}
