//! The same paths drive help and preflight. List projections address one row,
//! leaving envelope fields (including the next cursor) untouched.
use crate::{error::CliError, interface::Operation};
use serde_json::Value;

fn collect(schema: &Value, prefix: &str, fields: &mut Vec<String>) {
    if let Some(properties) = schema["properties"].as_object() {
        for (name, child) in properties {
            let path = format!("{prefix}{name}");
            if child.get("properties").is_some() {
                fields.push(path.clone());
                collect(child, &format!("{path}."), fields);
            } else {
                fields.push(path);
            }
        }
    }
}

pub fn available(op: &Operation) -> Vec<String> {
    if op.path.starts_with("workflow ")
        || matches!(
            op.path,
            "job list" | "job status" | "job wait" | "job cancel"
        )
    {
        let mut fields: Vec<String> = [
            "id",
            "workflow",
            "state",
            "target",
            "seq",
            "progress",
            "phase",
            "depends_on",
            "result",
            "error",
            "error.code",
            "error.message",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        if matches!(op.path, "workflow review" | "job status" | "job wait") {
            fields.extend(
                [
                    "result.swarm_id",
                    "result.summary",
                    "result.findings",
                    "result.reviews",
                ]
                .map(str::to_owned),
            );
        }
        if op.path == "workflow review" {
            fields.extend(
                [
                    "result.manuscript",
                    "result.agent_id",
                    "result.agent_name",
                    "result.model_id",
                    "result.focus",
                    "result.confirmation",
                    "result.warning",
                    "result.install_skill",
                ]
                .map(str::to_owned),
            );
        }
        return fields;
    }
    let Some(spec) = op.tool.and_then(agentero_core::ops::get) else {
        // Native results have descriptive names, not closed object schemas.
        return vec![];
    };
    let schema = &spec.output;
    let row = schema.pointer("/properties/items/items").unwrap_or(schema);
    let mut fields = Vec::new();
    collect(row, "", &mut fields);
    match op.path {
        "paper render" => fields.push("output".into()),
        "paper export" => fields.push("path".into()),
        "search" | "paper regions" if crate::commands::desktop::turn_token().is_some() => {
            // HostedTurn replaces individual search revisions with turn references.
            fields.retain(|name| name != "revision");
            fields.push("read_ref".into());
        }
        "read" if crate::commands::desktop::turn_token().is_some() => {
            fields.push("section_start.read_ref".into());
        }
        _ => {}
    }
    fields
}

pub fn parse(op: &Operation, raw: &str) -> Result<Vec<String>, CliError> {
    let fields = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if fields.is_empty() {
        return Err(CliError::usage("--fields requires at least one field name"));
    }
    let known = available(op);
    if !known.is_empty() {
        if let Some(bad) = fields.iter().find(|name| !known.contains(name)) {
            return Err(CliError::usage(format!(
                "Unknown field '{bad}' for {}. Available fields: {}",
                op.path,
                known.join(", ")
            )));
        }
    }
    Ok(fields)
}

fn lookup_field<'a>(obj: &'a serde_json::Map<String, Value>, field: &str) -> Option<&'a Value> {
    if let Some(v) = obj.get(field) {
        return Some(v);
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

pub fn project(mut data: Value, fields: &[String]) -> Value {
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
