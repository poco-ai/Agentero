use super::*;
use crate::features::analytics;

pub(super) fn execute(vault: &Path, name: &str, a: &Value) -> Result<Value> {
    if name == "analytics_query" {
        let sql = text(a, "sql")?;
        let limit = a["limit"].as_u64().map(|v| v as usize);
        return Ok(serde_json::to_value(analytics::query(vault, sql, limit)?)?);
    }
    let path = text(a, "path")?;
    let dest = text(a, "dest")?;
    Ok(serde_json::to_value(analytics::export_parquet(
        vault, path, dest,
    )?)?)
}
