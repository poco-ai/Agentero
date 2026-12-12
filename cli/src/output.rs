use crate::error::CliError;
use serde::Serialize;
use serde_json::Value;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
}
pub fn to_value<T: Serialize>(v: &T) -> Result<Value, CliError> {
    Ok(serde_json::to_value(v)?)
}

/// One text line for a hosted evidence result. JSON output keeps the object.
pub fn evidence_budget_footer(data: &Value) -> Option<String> {
    let budget = data.get("budget")?;
    let spent = budget.get("spent_chars")?.as_u64()?;
    let remaining = budget.get("remaining_chars")?.as_u64()?;
    let total = budget.get("total_chars")?.as_u64()?;
    let mut line = format!("evidence budget: spent {spent}, remaining {remaining}, total {total}");
    if let Some(note) = budget.get("continue_from").and_then(Value::as_str) {
        line.push('\n');
        line.push_str(note);
    }
    Some(line)
}
