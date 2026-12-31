//! Unified paper analysis: body (`PAPER.md`) and layout (`source/layout.json`).
//!
//! Uses desktop `settings.json` for both pipelines (`layout.parserBackend` and
//! `layout.backend`). When `layout.backend` is `local` (PP-DocLayoutV3 ONNX)
//! and no CLI override is given, forwards the layout step to the running
//! desktop app so the CLI matches the desktop default end-to-end.
use crate::{
    dispatch::{required, string},
    error::{CliError, ExitCode},
    resolve::{resolve_paper, GlobalOpts},
};
use agentero_core::features::pdf::layout_analyze::{self, AnalyzeLayoutArgs, AnalyzeLayoutOutcome};
use agentero_core::features::pdf::layout_region::inspect_layout_status;
use serde_json::{json, Value};
use std::path::Path;

pub async fn dispatch(
    vault: &Path,
    normalized: Value,
    raw_args: &Value,
    g: &GlobalOpts,
) -> Result<Value, CliError> {
    let target = normalized["target"].as_str().unwrap_or("all");
    let wants_body = matches!(target, "all" | "body");
    let wants_layout = matches!(target, "all" | "layout");
    let profile_name = string(raw_args, "profile");
    let has_provider = normalized["provider"].as_str().is_some();
    let use_desktop_local = wants_layout
        && profile_name.is_none()
        && !has_provider
        && layout_analyze::settings::default_layout_backend().eq_ignore_ascii_case("local");

    if profile_name.is_none() && !use_desktop_local {
        let mut out = agentero_core::ops::execute::run_local(
            vault,
            "paper_analyze",
            normalized,
            g.translator_base_url(),
        )
        .await?;
        attach_lines(&mut out);
        return Ok(out);
    }

    let paper = resolve_paper(vault, required(&normalized, "paper")?, g)?;
    let refresh = normalized["refresh"] == true;
    let mut assets = Vec::new();
    let mut body_ok = false;
    let mut body_failed = false;
    let mut body_err: Option<CliError> = None;

    if wants_body {
        let mut body_args = normalized.clone();
        body_args["target"] = json!("body");
        if let Some(m) = body_args.as_object_mut() {
            m.remove("provider");
            m.remove("pages");
        }
        match agentero_core::ops::execute::run_local(
            vault,
            "paper_analyze",
            body_args,
            g.translator_base_url(),
        )
        .await
        {
            Ok(res) => {
                if let Some(items) = res["assets"].as_array() {
                    body_ok = items.iter().any(|i| i["outcome"] == "available");
                    assets.extend(items.iter().cloned());
                }
            }
            Err(err) => {
                let err: CliError = err.into();
                // For `--target all`, a paper with TeX source simply skips PAPER.md.
                if target == "all" && err.message.contains("has TeX source") {
                    assets.push(json!({
                        "id": "body",
                        "outcome": "skipped",
                        "message": "paper has TeX source; PAPER.md is optional",
                    }));
                } else {
                    body_failed = true;
                    assets.push(json!({
                        "id": "body",
                        "outcome": "failed",
                        "message": err.message,
                    }));
                    body_err = Some(err);
                }
            }
        }
    }

    let mut layout_ok = false;
    let mut layout_failed = false;
    let mut layout_err: Option<CliError> = None;

    if wants_layout {
        let layout_res = if let Some(name) = profile_name {
            run_with_profile(vault, &paper.path, &normalized, name).await
        } else {
            run_local_via_desktop(&paper.path, refresh, g).await
        };
        match layout_res {
            Ok(items) => {
                layout_ok = true;
                assets.extend(items);
            }
            Err(err) => {
                layout_failed = true;
                assets.push(json!({
                    "id": "layout",
                    "outcome": "failed",
                    "message": err.message,
                }));
                layout_err = Some(err);
            }
        }
    }

    if !body_ok && !layout_ok && (body_failed || layout_failed) {
        return Err(layout_err
            .or(body_err)
            .unwrap_or_else(|| CliError::message("analysis failed")));
    }

    let mut out = json!({
        "paper": paper.path,
        "assets": assets,
        "layout": inspect_layout_status(vault, &paper.path),
    });
    if body_failed || layout_failed {
        out["partial"] = json!(true);
    }
    attach_lines(&mut out);
    Ok(out)
}

async fn run_with_profile(
    vault: &Path,
    paper_path: &str,
    normalized: &Value,
    profile_name: &str,
) -> Result<Vec<Value>, CliError> {
    let profile = crate::config::load()?
        .extra
        .get("layout_profiles")
        .and_then(|p| p.get(profile_name))
        .cloned()
        .ok_or_else(|| CliError::usage(format!("unknown layout profile {profile_name}")))?;
    let field = |key: &str| {
        profile
            .get(key)
            .and_then(toml::Value::as_str)
            .map(str::to_owned)
    };
    let mut options = AnalyzeLayoutArgs::new(vault.to_path_buf(), paper_path.to_owned());
    options.provider = normalized["provider"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| field("provider"));
    options.force = normalized["refresh"] == true;
    options.pages = normalized["pages"].as_array().map(|items| {
        items
            .iter()
            .filter_map(Value::as_u64)
            .map(|n| n.saturating_sub(1) as u32)
            .collect()
    });
    options.api_key = field("api_key").or_else(|| std::env::var("AGENTERO_LAYOUT_API_KEY").ok());
    options.base_url = field("base_url");
    options.self_hosted = profile.get("self_hosted").and_then(toml::Value::as_bool);
    let result = layout_analyze::analyze_paper_layout(options).await?;
    Ok(vec![
        json!({"id":"layout","path":result.sidecar_path,"outcome":"available"}),
        json!({"id":"regions","path":result.index_path,"outcome":"available"}),
    ])
}

pub(crate) async fn run_local_via_desktop(
    paper_path: &str,
    refresh: bool,
    g: &GlobalOpts,
) -> Result<Vec<Value>, CliError> {
    match crate::commands::desktop::run(
        "paper analyze",
        json!({"paper": paper_path, "refresh": refresh, "wait": 300}),
        g,
    )
    .await
    {
        Ok(res) => Ok(res["assets"].as_array().cloned().unwrap_or_default()),
        Err(err) if err.code == "host_unavailable" => Err(CliError::new(
            "layout_provider_local",
            "layout analysis backend is 'local' (PP-DocLayoutV3 ONNX runs in the desktop app); open Agentero desktop, configure a remote provider in Settings → Layout, or pass --provider paddle|mineru|llamaparse",
            ExitCode::Unavailable,
        )),
        Err(err) => Err(err),
    }
}

fn attach_lines(out: &mut Value) {
    let Some(items) = out["assets"].as_array() else {
        return;
    };
    let lines: Vec<Value> = items
        .iter()
        .map(|item| {
            let id = item["id"].as_str().unwrap_or_default();
            let outcome = item["outcome"].as_str().unwrap_or_default();
            let path = item["path"].as_str().unwrap_or_default();
            let message = item["message"].as_str().unwrap_or_default();
            let line = if !message.is_empty() {
                format!("{id}  {outcome} — {message}")
            } else if !path.is_empty() {
                format!("{id}  {outcome}  {path}")
            } else {
                format!("{id}  {outcome}")
            };
            Value::String(line)
        })
        .collect();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("lines".into(), Value::Array(lines));
    }
}

/// One-line human summary of a finished analysis (`cached …` / `analyzed …`).
pub(crate) fn outcome_headline(paper_path: &str, outcome: &AnalyzeLayoutOutcome) -> String {
    if outcome.from_cache {
        format!(
            "cached {} regions ({} figures)",
            outcome.region_count, outcome.index_count
        )
    } else {
        format!(
            "analyzed {paper_path} → {} ({} regions, {} figures, {} pages, {} ms)",
            outcome.provider,
            outcome.region_count,
            outcome.index_count,
            outcome.page_count,
            outcome.elapsed_ms
        )
    }
}

/// One line for the `import pdf --analyze` scan: always names the paper (the
/// cached headline omits it, which is ambiguous in a batch).
pub(crate) fn import_layout_line(paper_path: &str, outcome: &AnalyzeLayoutOutcome) -> String {
    if outcome.from_cache {
        format!(
            "layout: cached {paper_path} ({} regions, {} figures)",
            outcome.region_count, outcome.index_count
        )
    } else {
        format!("layout: {}", outcome_headline(paper_path, outcome))
    }
}
