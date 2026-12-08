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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn budget_footer_names_spent_remaining_and_total() {
        let line = evidence_budget_footer(&json!({
            "text": "abc",
            "budget": {"spent_chars": 3, "remaining_chars": 9, "total_chars": 12}
        }))
        .unwrap();
        assert!(line.contains("spent 3"), "{line}");
        assert!(line.contains("remaining 9"), "{line}");
        assert!(line.contains("total 12"), "{line}");
        let continued = evidence_budget_footer(&json!({
            "budget": {
                "spent_chars": 12,
                "remaining_chars": 0,
                "total_chars": 12,
                "continue_from": "already returned"
            }
        }))
        .unwrap();
        assert!(continued.contains("already returned"), "{continued}");
    }
}
