#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
}

use crate::interface;
use serde_json::Value;

/// Use only positions that the operation actually returned.
pub fn position(locator: &Value) -> String {
    let mut parts = vec![];
    if let Some(page) = locator["page"].as_u64() {
        parts.push(format!("p.{page}"));
    }
    for field in ["section", "region"] {
        if let Some(value) = locator[field].as_str() {
            parts.push(value.to_owned());
        }
    }
    if let Some(from) = locator["line_from"].as_u64() {
        let to = locator["line_to"].as_u64().unwrap_or(from);
        parts.push(if to == from {
            format!("L{from}")
        } else {
            format!("L{from}-{to}")
        });
    }
    parts.join(" · ")
}

pub fn show_candidates(details: &Value, source: Option<&str>) -> bool {
    let Some(rows) = details["candidates"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    else {
        return false;
    };
    let prefix = interface::prefix();
    let mut first = None;
    for (i, row) in rows.iter().enumerate() {
        let loc = row.get("locator").unwrap_or(row);
        let mut label = position(loc);
        if let (Some(start), Some(end)) = (loc["char_from"].as_u64(), loc["char_to"].as_u64()) {
            label.push_str(&format!(" · chars {start}-{end}"));
        }
        if let Some(handle) = row["read_ref"].as_str() {
            label.push_str(&format!(" · {handle}"));
            first.get_or_insert_with(|| format!("{prefix} read {handle}"));
        } else if let (Some(path), Some(from)) = (source, loc["line_from"].as_u64()) {
            let to = loc["line_to"].as_u64().unwrap_or(from);
            let lines = format!("--lines {from}-{to}");
            if path
                .chars()
                .all(|c| c.is_alphanumeric() || "/._-".contains(c))
                && path != "-"
            {
                first.get_or_insert_with(|| format!("{prefix} read {path} {lines}"));
            } else {
                label.push_str(&format!(" · {lines}"));
            }
        }
        if let Some(name) = row.as_str().or_else(|| row["path"].as_str()) {
            label.push_str(name);
        }
        if label.is_empty() {
            label = loc.to_string();
        }
        eprintln!("{}. {label}", i + 1);
    }
    if let Some(cmd) = first {
        eprintln!("To read the first match, run: {cmd}");
    } else {
        eprintln!("Choose a location or use --json to inspect candidate details.");
    }
    true
}
