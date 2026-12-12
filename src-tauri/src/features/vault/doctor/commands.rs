use super::{
    apply_alias_repairs, apply_catalog_duplicate_repairs, apply_visual_mark_repairs,
    apply_wikilink_repairs, diagnose, plan_wikilink_repairs, set_ignored_alias_paths,
    AliasRepairChange, AliasRepairResult, DoctorDirtyPathsState, DoctorReport, DoctorVaultState,
    DuplicateRepairResult, VisualMarkRepairChange, VisualMarkRepairResult, WikilinkRepairChange,
    WikilinkRepairPlan, WikilinkRepairResult,
};
use crate::app::command_util::{lock_wiki_index, try_vault};
use crate::core::blocking::run_blocking;
use crate::core::error::{map_err, ApiResult, AppError};
use crate::features::markdown::wiki::WikiIndexState;
use serde::Deserialize;
use std::path::PathBuf;
use tauri::State;

// Heavy commands (full-vault diagnosis / repairs) are async and run inside
// `run_blocking` so the main thread (Windows UI message pump) never blocks.
// `doctor_set_dirty_paths` stays sync: it only touches an in-memory map.

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheckArgs {
    pub vault_path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorApplyAliasesArgs {
    pub vault_path: String,
    pub changes: Vec<AliasRepairChange>,
    #[serde(default)]
    pub dirty_paths: Vec<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorSetDirtyPathsArgs {
    pub vault_path: String,
    #[serde(default)]
    pub dirty_paths: Vec<String>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorIgnoreAliasesArgs {
    pub vault_path: String,
    #[serde(default)]
    pub paths: Vec<String>,
    /// `true` = add to ignore list; `false` = restore (remove from list).
    pub ignore: bool,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorPlanWikilinksArgs {
    pub vault_path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorApplyWikilinksArgs {
    pub vault_path: String,
    pub changes: Vec<WikilinkRepairChange>,
    #[serde(default)]
    pub dirty_paths: Vec<String>,
}

#[tauri::command]
#[specta::specta]
pub fn doctor_set_dirty_paths(
    window: tauri::WebviewWindow,
    args: DoctorSetDirtyPathsArgs,
    state: State<'_, DoctorDirtyPathsState>,
) -> ApiResult<()> {
    match state.set(window.label(), &args.vault_path, &args.dirty_paths) {
        Ok(()) => ApiResult::ok(()),
        Err(error) => map_err(AppError::message(format!(
            "doctor dirty paths lock: {error}"
        ))),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_check(args: DoctorCheckArgs) -> ApiResult<DoctorReport> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match diagnose(&vault) {
            Ok(report) => ApiResult::ok(report),
            Err(error) => map_err(error),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorFixCatalogDuplicatesArgs {
    pub vault_path: String,
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_fix_catalog_duplicates(
    args: DoctorFixCatalogDuplicatesArgs,
) -> ApiResult<DuplicateRepairResult> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match apply_catalog_duplicate_repairs(&vault) {
            Ok(result) => ApiResult::ok(result),
            Err(error) => map_err(error),
        }
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_ignore_aliases(args: DoctorIgnoreAliasesArgs) -> ApiResult<DoctorVaultState> {
    run_blocking(move || {
        let vault = PathBuf::from(&args.vault_path);
        match set_ignored_alias_paths(&vault, &args.paths, args.ignore) {
            Ok(state) => ApiResult::ok(state),
            Err(error) => map_err(error),
        }
    })
    .await
}

/// Resolve path aliases and take the latest editor snapshots on the same
/// blocking worker as the repair, immediately before checking conflicts.
async fn run_repair<T: serde::Serialize + Send + 'static>(
    dirty_state: State<'_, DoctorDirtyPathsState>,
    root: String,
    mut dirty_paths: Vec<String>,
    repair: impl FnOnce(&str, &[String]) -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    let state = dirty_state.inner().clone();
    run_blocking(move || {
        match state.get(&root) {
            Ok(paths) => dirty_paths.extend(paths),
            Err(error) => {
                return map_err(AppError::message(format!(
                    "doctor dirty paths lock: {error}"
                )))
            }
        }
        repair(&root, &dirty_paths)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_apply_aliases(
    args: DoctorApplyAliasesArgs,
    index: State<'_, WikiIndexState>,
    dirty_state: State<'_, DoctorDirtyPathsState>,
) -> Result<ApiResult<AliasRepairResult>, String> {
    let index = index.handle();
    Ok(run_repair(
        dirty_state,
        args.vault_path,
        args.dirty_paths,
        move |root, dirty_paths| {
            let vault = PathBuf::from(root);
            match apply_alias_repairs(&vault, &args.changes, dirty_paths) {
                Ok(result) => {
                    if !result.updated_paths.is_empty() {
                        let mut guard = lock_wiki_index!(index);
                        if let Err(error) = guard.rebuild(root) {
                            return map_err(AppError::message(format!(
                                "aliases updated but Wiki index rebuild failed: {error}"
                            )));
                        }
                    }
                    ApiResult::ok(result)
                }
                Err(error) => ApiResult::err_with_details(
                    AppError::message(error.to_string()),
                    serde_json::to_value(&error).unwrap_or_default(),
                ),
            }
        },
    )
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_plan_wikilinks(args: DoctorPlanWikilinksArgs) -> ApiResult<WikilinkRepairPlan> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match plan_wikilink_repairs(&vault) {
            Ok(plan) => ApiResult::ok(plan),
            Err(error) => ApiResult::err_with_details(
                AppError::message(error.to_string()),
                serde_json::to_value(&error).unwrap_or_default(),
            ),
        }
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DoctorApplyVisualMarksArgs {
    pub vault_path: String,
    pub changes: Vec<VisualMarkRepairChange>,
    #[serde(default)]
    pub dirty_paths: Vec<String>,
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_apply_visual_marks(
    args: DoctorApplyVisualMarksArgs,
    dirty_state: State<'_, DoctorDirtyPathsState>,
) -> Result<ApiResult<VisualMarkRepairResult>, String> {
    Ok(run_repair(
        dirty_state,
        args.vault_path,
        args.dirty_paths,
        move |root, dirty_paths| {
            let vault = PathBuf::from(root);
            match apply_visual_mark_repairs(&vault, &args.changes, dirty_paths) {
                Ok(result) => ApiResult::ok(result),
                Err(error) => map_err(error),
            }
        },
    )
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn doctor_apply_wikilinks(
    args: DoctorApplyWikilinksArgs,
    index: State<'_, WikiIndexState>,
    dirty_state: State<'_, DoctorDirtyPathsState>,
) -> Result<ApiResult<WikilinkRepairResult>, String> {
    let index = index.handle();
    Ok(run_repair(
        dirty_state,
        args.vault_path,
        args.dirty_paths,
        move |root, dirty_paths| {
            let vault = PathBuf::from(root);
            match apply_wikilink_repairs(&vault, &args.changes, dirty_paths) {
                Ok(result) => {
                    if !result.updated_paths.is_empty() {
                        let mut guard = lock_wiki_index!(index);
                        if let Err(error) = guard.rebuild(root) {
                            return map_err(AppError::message(format!(
                                "wikilinks updated but Wiki index rebuild failed: {error}"
                            )));
                        }
                    }
                    ApiResult::ok(result)
                }
                Err(error) => ApiResult::err_with_details(
                    AppError::message(error.to_string()),
                    serde_json::to_value(&error).unwrap_or_default(),
                ),
            }
        },
    )
    .await)
}
