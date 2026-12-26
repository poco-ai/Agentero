use super::*;
use crate::features::context::{AllowedSourceKind, ContextGrant};
use std::cell::Cell;

thread_local! {static REJECT_ALIASES: Cell<bool> = const { Cell::new(false) };}

pub(super) fn check_resolved(root: &Path, rel: &str, canonical: &Path) -> Result<()> {
    if REJECT_ALIASES.get() && root.join(rel.replace('\\', "/")) != canonical {
        return Err(denied());
    }
    Ok(())
}

/// `(tool_name, cli_command_path)` pairs authorized under a scoped desktop turn.
pub const SCOPED_OPERATIONS: &[(&str, &str)] = &[
    ("evidence_search", "search"),
    ("evidence_read", "read"),
    ("paper_relations", "paper relations"),
    ("paper_regions", "paper regions"),
    ("paper_render", "paper render"),
];

/// Keep dispatch and discovery aligned with the host grant.
pub fn scoped_operation(name: &str) -> bool {
    SCOPED_OPERATIONS.iter().any(|(tool, _)| *tool == name)
}

/// Run one operation with host-owned authority. The host serializes requests
/// for this turn, and releases only a live result.
pub fn execute_scoped(
    grant: &ContextGrant,
    name: &str,
    args: Value,
) -> Result<(Value, Vec<String>)> {
    if !scoped_operation(name) {
        return Err(denied());
    }
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            REJECT_ALIASES.set(self.0);
        }
    }
    let _reset = Reset(REJECT_ALIASES.replace(true));
    run(grant, name, args)
}

fn run(grant: &ContextGrant, name: &str, mut args: Value) -> Result<(Value, Vec<String>)> {
    let vault = Path::new(&grant.vault_path);
    if let Some(target) = args.as_object_mut().and_then(|m| m.remove("vault")) {
        if target.as_str() != Some(&grant.vault_path) {
            return Err(denied());
        }
    }
    let allowed = grant
        .allowed
        .iter()
        .map(|s| {
            let rel = relative(vault, &existing(vault, &s.path)?)?;
            Ok((rel, s.kind != AllowedSourceKind::File))
        })
        .collect::<Result<Vec<_>>>()?;
    if allowed.is_empty() {
        return Err(denied());
    }
    let permitted = |rel: &str| {
        allowed
            .iter()
            .any(|(path, dir)| path == rel || (*dir && Path::new(rel).starts_with(path)))
    };
    let scope = |raw: &str| -> Result<String> {
        if raw.starts_with("agentero://cite/") {
            let cite = decode_citation(vault, raw)?;
            if !permitted(&cite.path) {
                return Err(denied());
            }
            return Ok(resolve_citation(vault, raw)?.0);
        }
        // Do not distinguish existing and missing out-of-scope files for a
        // citation-shaped path. Explicitly permitted real paths still work.
        if search::missing_prefix(raw) && !permitted(raw) {
            return Err(AppError::domain(
                "invalid_citation",
                "Citation appears to be missing agentero://cite/",
            ));
        }
        let normalized_in_scope = {
            let clean = raw.replace('\\', "/");
            let trimmed = clean.trim_start_matches("./");
            validate_rel(trimmed).is_ok() && permitted(trimmed)
        };
        let rel = search::resolve_source(vault, raw).map_err(|e| {
            if e.code() == "invalid_citation"
                || (normalized_in_scope
                    && matches!(e.code(), "source_not_found" | "paper_ambiguous"))
            {
                e
            } else {
                denied()
            }
        })?;
        if !permitted(&rel) {
            return Err(denied());
        }
        Ok(rel)
    };
    let max_read = grant.budget.read_chars as usize;
    let max_hits = grant.budget.search_limit as usize;
    let max_regions = max_hits.saturating_mul(4).clamp(20, 50);
    let mut clamped = Vec::new();
    let limit_cap = if name == "paper_regions" {
        max_regions
    } else {
        max_hits
    };
    if name != "evidence_read" && args["limit"].as_u64().is_some_and(|v| v > limit_cap as u64) {
        clamped.push("hit_limit");
    }
    let mut out = match name {
        "evidence_search" => {
            let mut input: SearchInput = serde_json::from_value(args)?;
            input.scope = if input.scope.is_empty() {
                allowed.iter().map(|s| s.0.clone()).collect()
            } else {
                input
                    .scope
                    .iter()
                    .map(|s| scope(s))
                    .collect::<Result<_>>()?
            };
            input.limit = Some(
                input
                    .limit
                    .unwrap_or(20)
                    .min(grant.budget.search_limit as usize),
            );
            search(vault, input)?
        }
        "evidence_read" => {
            let input: ReadInput = serde_json::from_value(args)?;
            scope(&input.source)?;
            if input.max_chars.unwrap_or(4000) > max_read {
                clamped.push("read_limit");
            }
            read::read_bounded(vault, input, true, max_read)?
        }
        "paper_regions" => {
            use crate::ops::execute::{operation, Permissions};
            operation(name, Permissions::default())?.validate_input(&args)?;
            let path = scope(
                args["paper"]
                    .as_str()
                    .ok_or_else(|| usage("paper is required"))?,
            )?;
            if papers::get_by_path(vault, &path)?.is_none() {
                return Err(missing("select a paper folder"));
            }
            for asset in ["layout.json", "layout-index.json"] {
                let rel = format!("{path}/source/{asset}");
                if vault.join(&rel).exists() {
                    existing(vault, &rel)?;
                }
            }
            if !vault.join(&path).join("source/layout.json").is_file() {
                return Err(AppError::domain(
                    "missing_layout",
                    "No local layout for this paper",
                ));
            }
            args["limit"] = json!(args["limit"]
                .as_u64()
                .unwrap_or(max_regions as u64)
                .min(max_regions as u64));
            crate::ops::execute::regions(vault, &path, &args)?
        }
        "paper_render" => {
            use crate::ops::execute::{operation, Permissions};
            operation(name, Permissions::default())?.validate_input(&args)?;
            let path = scope(
                args["paper"]
                    .as_str()
                    .ok_or_else(|| usage("paper is required"))?,
            )?;
            if papers::get_by_path(vault, &path)?.is_none() {
                return Err(missing("select a paper folder"));
            }
            if args["region"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
            {
                for asset in ["layout.json", "layout-index.json"] {
                    let rel = format!("{path}/source/{asset}");
                    if vault.join(&rel).exists() {
                        existing(vault, &rel)?;
                    }
                }
                let has_raw = vault.join(&path).join("source/layout.json").is_file();
                let has_index = vault.join(&path).join("source/layout-index.json").is_file();
                if !has_raw && !has_index {
                    return Err(AppError::domain(
                        "missing_layout",
                        "No local layout for this paper",
                    ));
                }
            }
            crate::ops::execute::render(vault, &path, &args)?
        }
        _ => {
            let raw = args["paper"]
                .as_str()
                .ok_or_else(|| usage("paper is required"))?;
            scope(raw)?;
            let mut res = relations_page(
                vault,
                raw,
                args["direction"].as_str().unwrap_or("references"),
                args["local_only"].as_bool().unwrap_or(false),
                args["limit"]
                    .as_u64()
                    .unwrap_or(50)
                    .min(grant.budget.search_limit as u64) as usize,
                args["cursor"].as_str(),
            )?;
            if let Some(items) = res["items"].as_array_mut() {
                for item in items.iter_mut() {
                    if item["paper"].as_str().is_some_and(|p| !permitted(p)) {
                        item["paper"] = Value::Null;
                        item["match_by"] = Value::Null
                    }
                }
                if args["local_only"] == true || args["direction"] == "related" {
                    items.retain(|i| !i["paper"].is_null());
                }
            }
            res
        }
    };
    // Record only evidence actually returned. Preserve desktop-readable links.
    let mut uris = Vec::new();
    let list = if name == "evidence_search" {
        "items"
    } else {
        "evidence"
    };
    if let Some(cards) = out.get_mut(list).and_then(Value::as_array_mut) {
        for c in cards.iter_mut() {
            if name == "evidence_search" {
                let excerpt: String = c["excerpt"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(grant.budget.card_chars as usize)
                    .collect();
                c["excerpt"] = json!(excerpt);
            }
            if c["excerpt"] == "" {
                continue;
            }
            if let Some(cite) = c["cite"].as_str() {
                uris.push(cite.to_owned());
            }
        }
        if name == "evidence_search" {
            cards.retain(|c| c["excerpt"] != "");
        }
    }
    // Detailed metadata duplicates the bounded metadata passage (notably abstracts).
    if let Some(object) = out.as_object_mut() {
        object.remove("metadata");
    }
    if let Some(cite) = out["section_start"]["cite"].as_str() {
        uris.push(cite.to_owned());
    }
    if name == "paper_regions" {
        uris.extend(
            out["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v["cite"].as_str().map(str::to_owned)),
        );
    }
    if name == "paper_render" {
        if let Some(cite) = out["cite"].as_str() {
            uris.push(cite.to_owned());
        }
    }
    if name == "paper_relations" {
        // Only the relationships that survived the scope filter are sources.
        for item in out["items"].as_array().into_iter().flatten() {
            let uri = if let Some(path) = item["paper"].as_str() {
                let Some(record) = paper(vault, path)? else {
                    continue;
                };
                let revision = content_revision(&serde_json::to_vec(&record)?);
                Some(make_citation(
                    vault,
                    path,
                    &revision,
                    "metadata",
                    &json!({}),
                )?)
            } else {
                item["identifier"].as_str().and_then(|id| {
                    use crate::features::refs::latex::{extract_arxiv_id, extract_doi};
                    extract_doi(id)
                        .map(|doi| format!("https://doi.org/{doi}"))
                        .or_else(|| {
                            extract_arxiv_id(&format!("arXiv:{id}"))
                                .map(|arxiv| format!("https://arxiv.org/abs/{arxiv}"))
                        })
                })
            };
            if let Some(uri) = uri {
                uris.push(uri);
            }
        }
    }
    out["budget"] = json!({
        "max_read": max_read,
        "max_hits": max_hits,
        "max_regions": max_regions,
        "clamped": clamped,
    });

    Ok((out, uris))
}
