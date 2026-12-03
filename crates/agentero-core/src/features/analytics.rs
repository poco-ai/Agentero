//! DuckDB analytics over Vault research tables.
//!
//! Tables are loaded into an in-memory DuckDB per call; the engine never
//! writes Vault data except an explicit Parquet export. SQL is restricted to
//! a single read-only statement and external file/network access is disabled,
//! so a query cannot reach beyond the loaded tables.

use crate::error::AppError;
use crate::features::research_table;
use duckdb::types::ValueRef;
use duckdb::{Config, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsQueryArgs {
    pub vault_path: String,
    pub sql: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsExportArgs {
    pub vault_path: String,
    pub path: String,
    pub dest: String,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsTableInfo {
    pub table: String,
    pub path: String,
    pub rows: u64,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsQueryResult {
    pub columns: Vec<String>,
    #[specta(type = Vec<std::collections::HashMap<String, crate::json::Json>>)]
    pub items: Vec<serde_json::Map<String, Value>>,
    pub truncated: bool,
    pub tables: Vec<AnalyticsTableInfo>,
    pub loaded_rows: u64,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsExportResult {
    pub path: String,
    pub rows: u64,
    pub revision: String,
}

const MAX_TABLES: usize = 200;
const MAX_TOTAL_ROWS: usize = 500_000;
const MAX_RESULT_ROWS: usize = 5_000;
const INSERT_BATCH: usize = 500;

fn err(msg: impl Into<String>) -> AppError {
    AppError::domain("analytics", msg)
}

/// SQL identifier quoting: double quotes, internal quotes doubled.
fn ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn sql_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn cell_sql(value: &Value) -> String {
    match value {
        Value::Null => "NULL".into(),
        Value::Bool(bit) => if *bit { "TRUE" } else { "FALSE" }.into(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => sql_string(text),
        _ => "NULL".into(),
    }
}

/// SQL-safe table name derived from the file stem, unique per vault.
fn table_name(path: &str, used: &mut HashSet<String>) -> String {
    let stem = path
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .trim_end_matches(".table.json");
    let mut base: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    if base.is_empty() || base.starts_with(|c: char| c.is_ascii_digit()) {
        base = format!("t_{base}");
    }
    let mut name = base.clone();
    let mut suffix = 2;
    while used.contains(&name) {
        name = format!("{base}_{suffix}");
        suffix += 1;
    }
    used.insert(name.clone());
    name
}

fn column_type(field_type: &str) -> &'static str {
    match field_type {
        "number" => "DOUBLE",
        "boolean" => "BOOLEAN",
        _ => "VARCHAR",
    }
}

fn load_table(
    conn: &Connection,
    name: &str,
    snap: &research_table::QueryOut,
) -> Result<usize, AppError> {
    let mut columns = vec![format!("{} VARCHAR", ident("row_id"))];
    for field in &snap.fields {
        columns.push(format!(
            "{} {}",
            ident(&field.name),
            column_type(&field.field_type)
        ));
    }
    conn.execute_batch(&format!(
        "CREATE TABLE {} ({})",
        ident(name),
        columns.join(", ")
    ))
    .map_err(|e| err(format!("create table: {e}")))?;
    let mut total = 0;
    for batch in snap.rows.chunks(INSERT_BATCH) {
        let values: Vec<String> = batch
            .iter()
            .map(|row| {
                let mut cells = vec![sql_string(&row.public_id)];
                for field in &snap.fields {
                    cells.push(cell_sql(
                        row.values.get(&field.name).unwrap_or(&Value::Null),
                    ));
                }
                format!("({})", cells.join(","))
            })
            .collect();
        conn.execute_batch(&format!(
            "INSERT INTO {} VALUES {}",
            ident(name),
            values.join(",")
        ))
        .map_err(|e| err(format!("load rows: {e}")))?;
        total += batch.len();
    }
    Ok(total)
}

fn open_engine() -> Result<Connection, AppError> {
    let config = Config::default()
        .enable_external_access(false)
        .map_err(|e| err(format!("config: {e}")))?;
    let conn = Connection::open_in_memory_with_flags(config)
        .map_err(|e| err(format!("open duckdb: {e}")))?;
    conn.execute_batch("SET lock_configuration = true")
        .map_err(|e| err(format!("lock config: {e}")))?;
    Ok(conn)
}

/// Walk `*.table.json` files, skipping managed and hidden directories.
fn table_paths(vault: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    for entry in walkdir::WalkDir::new(vault)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            e.depth() == 0
                || !(name.eq_ignore_ascii_case(".agentero")
                    || name.eq_ignore_ascii_case(".git")
                    || name == "node_modules"
                    || name.starts_with('.'))
        })
        .flatten()
    {
        if paths.len() >= MAX_TABLES {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.to_ascii_lowercase().ends_with(".table.json") {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(vault) {
            paths.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    paths.sort();
    paths
}

fn load_all(conn: &Connection, vault: &Path) -> Result<(Vec<AnalyticsTableInfo>, usize), AppError> {
    let mut used = HashSet::new();
    let mut loaded = Vec::new();
    let mut total = 0;
    for path in table_paths(vault) {
        let Ok(snap) = research_table::snapshot(vault, &path) else {
            continue;
        };
        if total + snap.rows.len() > MAX_TOTAL_ROWS {
            break;
        }
        let name = table_name(&path, &mut used);
        let rows = load_table(conn, &name, &snap)?;
        total += rows;
        loaded.push(AnalyticsTableInfo {
            table: name,
            path,
            rows: rows as u64,
        });
    }
    Ok((loaded, total))
}

fn value_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Boolean(bit) => json!(bit),
        ValueRef::TinyInt(v) => json!(v),
        ValueRef::SmallInt(v) => json!(v),
        ValueRef::Int(v) => json!(v),
        ValueRef::BigInt(v) => json!(v),
        ValueRef::HugeInt(v) => json!(v.to_string()),
        ValueRef::UTinyInt(v) => json!(v),
        ValueRef::USmallInt(v) => json!(v),
        ValueRef::UInt(v) => json!(v),
        ValueRef::UBigInt(v) => json!(v),
        ValueRef::Float(v) => json!(v),
        ValueRef::Double(v) => json!(v),
        ValueRef::Decimal(v) => json!(format!("{v:?}")),
        ValueRef::Text(bytes) => json!(String::from_utf8_lossy(bytes)),
        ValueRef::Blob(bytes) => json!(hex::encode(bytes)),
        other => json!(format!("{other:?}")),
    }
}

/// Run one read-only SQL statement over the vault's research tables.
pub fn query(
    vault: &Path,
    sql: &str,
    limit: Option<usize>,
) -> Result<AnalyticsQueryResult, AppError> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Err(err("Empty SQL"));
    }
    if trimmed.contains(';') {
        return Err(err("One statement per query"));
    }
    let head = trimmed
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(
        head.as_str(),
        "select" | "with" | "describe" | "show" | "explain"
    ) {
        return Err(err(
            "Only SELECT / WITH / DESCRIBE / SHOW / EXPLAIN are allowed",
        ));
    }
    let limit = limit.unwrap_or(200).clamp(1, MAX_RESULT_ROWS);
    let conn = open_engine()?;
    let (tables, total_rows) = load_all(&conn, vault)?;
    let mut stmt = conn
        .prepare(trimmed)
        .map_err(|e| err(format!("sql: {e}")))?;
    let mut rows = stmt.query([]).map_err(|e| err(format!("sql: {e}")))?;
    // duckdb-rs only exposes the result schema after the first execution.
    let column_names: Vec<String> = rows
        .as_ref()
        .map(|stmt| stmt.column_names())
        .unwrap_or_default();
    let mut items = Vec::new();
    let mut truncated = false;
    while let Some(row) = rows.next().map_err(|e| err(format!("row: {e}")))? {
        if items.len() >= limit {
            truncated = true;
            break;
        }
        let mut cells = serde_json::Map::new();
        for (index, name) in column_names.iter().enumerate() {
            let value = row.get_ref(index).map_err(|e| err(format!("cell: {e}")))?;
            cells.insert(name.clone(), value_to_json(value));
        }
        items.push(cells);
    }
    Ok(AnalyticsQueryResult {
        columns: column_names,
        items,
        truncated,
        tables,
        loaded_rows: total_rows as u64,
    })
}

/// Export one research table to a new Vault-relative `.parquet` file.
pub fn export_parquet(
    vault: &Path,
    table_path: &str,
    dest: &str,
) -> Result<AnalyticsExportResult, AppError> {
    let root = vault.canonicalize()?;
    let rel = crate::fs::sanitize_vault_rel(dest).map_err(|_| err("Invalid destination path"))?;
    if !rel.to_ascii_lowercase().ends_with(".parquet") {
        return Err(err("Destination must end with .parquet"));
    }
    let target = crate::features::vault::files::contained_write_target(&root, &rel)?;
    if target.exists() {
        return Err(err("Destination already exists"));
    }
    let snap = research_table::snapshot(vault, table_path)
        .map_err(|e| AppError::domain(e.stable_code(), e.to_string()))?;
    // COPY TO needs file access; this connection only runs our own statement
    // over a sanitized destination, never user SQL.
    let conn = Connection::open_in_memory().map_err(|e| err(format!("open duckdb: {e}")))?;
    conn.execute_batch("SET lock_configuration = true")
        .map_err(|e| err(format!("lock config: {e}")))?;
    let name = "export_source";
    load_table(&conn, name, &snap)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    conn.execute_batch(&format!(
        "COPY (SELECT * FROM {}) TO {} (FORMAT parquet)",
        ident(name),
        sql_string(&target.to_string_lossy())
    ))
    .map_err(|e| err(format!("export: {e}")))?;
    let revision = crate::features::evidence::file_revision(&target)?;
    Ok(AnalyticsExportResult {
        path: rel,
        rows: snap.rows.len() as u64,
        revision,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault_with_table() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("data")).unwrap();
        std::fs::write(
            dir.path().join("data/results.table.json"),
            r#"{
  "format": "agentero-table",
  "version": 1,
  "id": "t1",
  "name": "Results",
  "kind": "result",
  "revision": 1,
  "fields": [
    {"id":"method","name":"method","type":"text","unit":"","options":[]},
    {"id":"acc","name":"accuracy","type":"number","unit":"%","options":[]},
    {"id":"ok","name":"ok","type":"boolean","unit":"","options":[]}
  ],
  "rows": [
    {"id":"r1","registryId":"EXP-0001","values":{"method":"A","acc":80,"ok":true}},
    {"id":"r2","registryId":"EXP-0002","values":{"method":"A","acc":90,"ok":false}},
    {"id":"r3","registryId":"EXP-0003","values":{"method":"B","acc":null,"ok":true}},
    {"id":"r4","registryId":"EXP-0004","archivedAt":"2026-01-01T00:00:00.000Z","values":{"method":"C","acc":99}}
  ]
}"#,
        )
        .unwrap();
        dir
    }

    #[test]
    fn aggregates_group_and_exclude_nulls_and_archived() {
        let dir = vault_with_table();
        let out = query(
            dir.path(),
            "SELECT method, AVG(accuracy) AS mean, COUNT(accuracy) AS n FROM results GROUP BY method ORDER BY method",
            None,
        )
        .unwrap();
        let items = &out.items;
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["method"], "A");
        assert_eq!(items[0]["mean"], 85.0);
        assert_eq!(items[0]["n"], 2);
        assert_eq!(items[1]["method"], "B");
        assert!(items[1]["mean"].is_null());
        assert_eq!(items[1]["n"], 0);
        assert_eq!(out.loaded_rows, 3);
    }

    #[test]
    fn rejects_writes_multiple_statements_and_external_access() {
        let dir = vault_with_table();
        for sql in [
            "DROP TABLE results",
            "INSERT INTO results VALUES ('x')",
            "SELECT 1; SELECT 2",
            "COPY results TO '/tmp/x.csv'",
            "SELECT * FROM read_csv('/etc/passwd')",
            "",
        ] {
            assert!(query(dir.path(), sql, None).is_err(), "{sql}");
        }
    }

    #[test]
    fn limit_truncates_and_reports() {
        let dir = vault_with_table();
        let out = query(dir.path(), "SELECT * FROM results", Some(2)).unwrap();
        assert_eq!(out.items.len(), 2);
        assert!(out.truncated);
    }

    #[test]
    fn parquet_export_round_trips_through_duckdb() {
        let dir = vault_with_table();
        let out = export_parquet(
            dir.path(),
            "data/results.table.json",
            "data/results.parquet",
        )
        .unwrap();
        assert_eq!(out.rows, 3);
        let path = dir.path().join("data/results.parquet");
        assert!(path.is_file());
        let conn = Connection::open_in_memory().unwrap();
        let count: i64 = conn
            .query_row(
                &format!(
                    "SELECT COUNT(*) FROM read_parquet('{}')",
                    path.to_string_lossy()
                ),
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 3);
        assert!(export_parquet(
            dir.path(),
            "data/results.table.json",
            "data/results.parquet"
        )
        .is_err());
        assert!(
            export_parquet(dir.path(), "data/results.table.json", "../escape.parquet").is_err()
        );
        assert!(export_parquet(dir.path(), "data/results.table.json", "data/x.csv").is_err());
    }
}
