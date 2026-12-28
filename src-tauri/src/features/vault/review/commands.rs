//! Tauri command surface for vault-external baseline snapshots and diff review.

use crate::core::blocking::run_blocking;
use crate::core::command_util::try_vault;
use crate::core::error::CommandError;
use crate::core::log_util::{trunc, OpTimer};
use crate::features::vault::review::{
    self, ReviewFileDiff, ReviewSummary, ReviewVersion, VaultReviewChangedPayload,
};
use std::path::PathBuf;
use tauri::AppHandle;

pub(crate) fn emit_review_changed(
    app: &AppHandle,
    vault_path: &str,
    pending_count: u32,
    touched_paths: Vec<String>,
) {
    let _ = crate::features::events_contract::emit_global(
        app,
        &crate::features::events_contract::VaultReviewChangedEvent(VaultReviewChangedPayload {
            vault_path: vault_path.to_string(),
            pending_count,
            touched_paths,
        }),
    );
}

/// Initialize or sync the vault-external baseline snapshot cache and return pending changes.
#[tauri::command]
pub async fn vault_review_init(vault_path: String) -> Result<ReviewSummary, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_init",
            format!("vault={}", trunc(&vault_path, 200)),
        );
        let root = try_vault!(&vault_path, op);
        op.finish_result(review::init_or_sync_vault(&root))
    })
    .await
}

/// Scan and return all pending unreviewed changes and recently confirmed items for the vault.
#[tauri::command]
pub async fn vault_review_list(vault_path: String) -> Result<ReviewSummary, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_list",
            format!("vault={}", trunc(&vault_path, 200)),
        );
        let root = try_vault!(&vault_path, op);
        op.finish_result(review::list_changes(&root))
    })
    .await
}

/// Read the before/after diff payload for a vault-relative file (live vs baseline, or snapshot pair).
#[tauri::command]
pub async fn vault_review_get_diff(
    vault_path: String,
    rel_path: String,
    before_snapshot_id: Option<String>,
    after_snapshot_id: Option<String>,
) -> Result<ReviewFileDiff, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_get_diff",
            format!("rel={}", trunc(&rel_path, 160)),
        );
        let root = try_vault!(&vault_path, op);
        op.finish_result(review::get_file_diff(
            &root,
            &rel_path,
            before_snapshot_id.as_deref(),
            after_snapshot_id.as_deref(),
        ))
    })
    .await
}

/// Accept (confirm) pending changes for the specified relative paths, or all pending changes.
#[tauri::command]
pub async fn vault_review_accept(
    app: AppHandle,
    vault_path: String,
    rel_paths: Vec<String>,
    accept_all: bool,
    expected: Option<ReviewVersion>,
) -> Result<ReviewSummary, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_accept",
            format!("count={} all={}", rel_paths.len(), accept_all),
        );
        let root = try_vault!(&vault_path, op);
        let result = review::accept_changes(&root, &rel_paths, accept_all, expected.as_ref());
        match result {
            Ok((summary, touched)) => {
                if !touched.is_empty() {
                    emit_review_changed(&app, &vault_path, summary.pending.len() as u32, touched);
                }
                op.finish_result(Ok(summary))
            }
            Err(err) => op.finish_result(Err(err)),
        }
    })
    .await
}

/// Advance a single file's baseline directly (used for per-hunk Accept).
#[tauri::command]
pub async fn vault_review_set_baseline(
    app: AppHandle,
    vault_path: String,
    rel_path: String,
    baseline_text: String,
    expected: Option<ReviewVersion>,
) -> Result<ReviewSummary, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_set_baseline",
            format!("rel={}", trunc(&rel_path, 160)),
        );
        let root = try_vault!(&vault_path, op);
        let result = review::set_file_baseline(&root, &rel_path, &baseline_text, expected.as_ref());
        match result {
            Ok(summary) => {
                emit_review_changed(
                    &app,
                    &vault_path,
                    summary.pending.len() as u32,
                    vec![rel_path],
                );
                op.finish_result(Ok(summary))
            }
            Err(err) => op.finish_result(Err(err)),
        }
    })
    .await
}

/// Update baseline on a user editor save when the file has no unreviewed external/agent diff.
#[tauri::command]
pub async fn vault_review_note_user_save(
    vault_path: String,
    abs_path: String,
    content: String,
    previous_saved: Option<String>,
) -> Result<bool, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_note_user_save",
            format!("path={}", trunc(&abs_path, 160)),
        );
        let root = try_vault!(&vault_path, op);
        let abs = PathBuf::from(abs_path);
        op.finish_result(review::note_user_save(
            &root,
            &abs,
            &content,
            previous_saved.as_deref(),
        ))
    })
    .await
}

/// Read a stored snapshot blob by ID (for safe frontend revert/undo).
#[tauri::command]
pub async fn vault_review_read_snapshot(
    vault_path: String,
    snapshot_id: String,
) -> Result<String, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_review_read_snapshot",
            format!("id={}", trunc(&snapshot_id, 32)),
        );
        let root = try_vault!(&vault_path, op);
        op.finish_result(review::read_snapshot(&root, &snapshot_id))
    })
    .await
}

#[tauri::command]
pub async fn vault_review_replace(
    app: AppHandle,
    vault_path: String,
    rel_path: String,
    expected: ReviewVersion,
    text: Option<String>,
) -> Result<ReviewVersion, CommandError> {
    use tauri_plugin_fs::FsExt;
    run_blocking(move || {
        let root = try_vault!(&vault_path);
        if !app.fs_scope().is_allowed(root.join(&rel_path)) {
            return Err(CommandError::message("File outside allowed scope"));
        }
        Ok(review::replace_review_file(
            &root,
            &rel_path,
            &expected,
            text.as_deref(),
        )?)
    })
    .await
}
