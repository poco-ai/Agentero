//! List `*.table.json` files and the notes that embed one of them.

use crate::core::blocking::run_blocking;
use crate::core::error::{map_err, ApiResult};
use crate::core::log_util::OpTimer;
use crate::features::markdown::tables::{
    self, ResearchTableBacklinkArgs, ResearchTableBacklinkResult, ResearchTableListArgs,
    ResearchTableListResult,
};

/// Walk the vault for research tables. See `research_table::lookup`.
///
/// Async + `run_blocking`: the walk reads table files and must not run on the
/// main thread (Windows UI message pump).
#[tauri::command]
#[specta::specta]
pub async fn research_table_list(
    args: ResearchTableListArgs,
) -> ApiResult<ResearchTableListResult> {
    run_blocking(move || {
        let op = OpTimer::start("research_table_list");
        match tables::list_research_tables(args) {
            Ok(result) => {
                op.finish_ok();
                ApiResult::ok(result)
            }
            Err(error) => {
                op.finish_err(&error);
                map_err(error)
            }
        }
    })
    .await
}

/// Notes that embed a research table by path or id.
#[tauri::command]
#[specta::specta]
pub async fn research_table_backlinks(
    args: ResearchTableBacklinkArgs,
) -> ApiResult<ResearchTableBacklinkResult> {
    run_blocking(move || {
        let op = OpTimer::start("research_table_backlinks");
        match tables::research_table_backlinks(args) {
            Ok(result) => {
                op.finish_ok();
                ApiResult::ok(result)
            }
            Err(error) => {
                op.finish_err(&error);
                map_err(error)
            }
        }
    })
    .await
}

/// Run one read-only DuckDB SQL statement over the vault's research tables.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
#[specta::specta]
pub async fn analytics_query(
    args: agentero_core::features::analytics::AnalyticsQueryArgs,
) -> ApiResult<agentero_core::features::analytics::AnalyticsQueryResult> {
    run_blocking(move || {
        let op = OpTimer::start("analytics_query");
        let result = agentero_core::fs::resolve_vault(&args.vault_path).and_then(|vault| {
            agentero_core::features::analytics::query(
                &vault,
                &args.sql,
                args.limit.map(|v| v as usize),
            )
        });
        match result {
            Ok(result) => {
                op.finish_ok();
                ApiResult::ok(result)
            }
            Err(error) => {
                op.finish_err(&error);
                map_err(error)
            }
        }
    })
    .await
}

/// Export one research table to a new vault-relative Parquet file.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
#[specta::specta]
pub async fn analytics_export(
    args: agentero_core::features::analytics::AnalyticsExportArgs,
) -> ApiResult<agentero_core::features::analytics::AnalyticsExportResult> {
    run_blocking(move || {
        let op = OpTimer::start("analytics_export");
        let result = agentero_core::fs::resolve_vault(&args.vault_path).and_then(|vault| {
            agentero_core::features::analytics::export_parquet(&vault, &args.path, &args.dest)
        });
        match result {
            Ok(result) => {
                op.finish_ok();
                ApiResult::ok(result)
            }
            Err(error) => {
                op.finish_err(&error);
                map_err(error)
            }
        }
    })
    .await
}
