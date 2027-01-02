//! Per-paper layout analysis runtime status persisted in `.agentero/catalog.sqlite`.
//!
//! Kept as a side table (like `pdf_page_counts` and `paper_reading_progress`)
//! so recording queue / running / failure transitions never bumps
//! `papers.updated_at`, reorders the library, or rewrites synced sidecars.
//!
//! Success and warning states are derived from `{paper}/source/layout.json`
//! first; this table records transient states (`queued`, `running`) and the
//! most recent failure (`failed` + `error`) across app restarts and headless
//! CLI runs.

use super::schema::{with_catalog, with_catalog_readonly};
use crate::error::AppError;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLayoutStatus {
    /// `"queued"` | `"running"` | `"ready"` | `"warning"` | `"failed"`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub updated_at: String,
}

pub fn get_layout_status(
    vault_root: &Path,
    path: &str,
) -> Result<Option<StoredLayoutStatus>, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Ok(None);
    }
    with_catalog_readonly(vault_root, |conn| {
        conn.query_row(
            "SELECT status, provider, model, error, updated_at
             FROM paper_layout_status WHERE path = ?1",
            [path],
            |row| {
                Ok(StoredLayoutStatus {
                    status: row.get(0)?,
                    provider: row.get(1)?,
                    model: row.get(2)?,
                    error: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(AppError::from)
    })
}

pub fn set_layout_status(
    vault_root: &Path,
    path: &str,
    status: &str,
    provider: Option<&str>,
    model: Option<&str>,
    error: Option<&str>,
) -> Result<(), AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Ok(());
    }
    let now = crate::time::now_rfc3339_millis();
    with_catalog(vault_root, |conn| {
        conn.execute(
            "INSERT INTO paper_layout_status(path, status, provider, model, error, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(path) DO UPDATE SET
                 status = excluded.status,
                 provider = COALESCE(excluded.provider, paper_layout_status.provider),
                 model = COALESCE(excluded.model, paper_layout_status.model),
                 error = excluded.error,
                 updated_at = excluded.updated_at",
            params![path, status, provider, model, error, now],
        )
        .map_err(AppError::from)?;
        Ok(())
    })
}

pub fn clear_layout_status(vault_root: &Path, path: &str) -> Result<(), AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Ok(());
    }
    with_catalog(vault_root, |conn| {
        conn.execute("DELETE FROM paper_layout_status WHERE path = ?1", [path])
            .map_err(AppError::from)?;
        Ok(())
    })
}
