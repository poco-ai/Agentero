//! CLI reference resolution and output for the shared `paper_export` operation.
use crate::dispatch::{required, strings};
use crate::error::{CliError, ExitCode};
use crate::resolve::{resolve_paper, GlobalOpts};
use agentero_core::ops::execute::{check_private_store, export_selection};
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;

pub async fn run(
    vault: &Path,
    args: Value,
    output: &str,
    globals: &GlobalOpts,
) -> Result<Value, CliError> {
    check_private_store(vault)?;
    // Keep the CLI's errors, interactive choice and literal tag values. Do
    // not look up the selected row again by path: it might be a directory alias.
    let selected = args
        .get("paper")
        .map(|_| {
            strings(&args, "paper")
                .iter()
                .map(|source| resolve_paper(vault, source, globals))
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?;
    let result = export_selection(
        vault,
        selected,
        args.get("folder")
            .and_then(Value::as_str)
            .map(str::to_owned),
        args.get("flat").and_then(Value::as_bool).unwrap_or(false),
        &strings(&args, "tag"),
        required(&args, "format")?,
        args.get("style").and_then(Value::as_str),
        globals.translator_base_url().as_deref(),
    )
    .await?;
    write_output(result, output)
}

fn write_output(result: Value, output: &str) -> Result<Value, CliError> {
    if output == "-" {
        return Ok(result);
    }
    let path = Path::new(output);
    let mut temporary = tempfile::NamedTempFile::new_in(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    temporary.write_all(result["content"].as_str().unwrap_or_default().as_bytes())?;
    temporary.persist_noclobber(path).map_err(|e| {
        if e.error.kind() == std::io::ErrorKind::AlreadyExists {
            CliError::new(
                "already_exists",
                "output file already exists",
                ExitCode::Conflict,
            )
        } else {
            CliError::from(e.error)
        }
    })?;
    Ok(json!({"format":result["format"],"count":result["count"],"path":output}))
}
