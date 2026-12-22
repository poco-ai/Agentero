//! Cross-feature lifecycle coordination for the active Vault session.

use crate::core::command_util::vault_path_arg;
use crate::core::error::{AppError, CommandError};
use crate::core::log_util::{trunc, OpTimer};
use crate::core::vault_session::{holder_key, VaultHolders};
use crate::features::jobs::{emit_job_changed, JobCenter};
use crate::features::paper::catalog::CapsCache;
use tauri::Manager;

/// Register this window as a holder of `vault`.
///
/// Paired with [`vault_release`]: a window holds a vault for as long as its
/// frontend `vault:opened` scope is live (hold in setup, release in teardown),
/// so the vault-global release below only runs when the last window lets go.
/// Returns the lease required to release this activation.
#[tauri::command]
pub async fn vault_hold(window: tauri::WebviewWindow, path: String) -> Result<u64, CommandError> {
    let op = OpTimer::start_with("vault_hold", format!("path={}", trunc(&path, 200)));
    if let Err(err) = vault_path_arg(&path) {
        op.finish_err(&err);
        return Err(CommandError::from(err));
    }
    let holders = window.state::<VaultHolders>();
    let lease = holders.reserve(window.label());
    let key = holder_key(&path).await;
    let _transition = holders.lock_transition().await;
    if holders.take_cleanup(&key) {
        cleanup_locked(window.app_handle(), std::path::Path::new(&key)).await;
    }
    if !holders.hold(&key, window.label(), lease) {
        return op.finish_result(Err(AppError::message("vault hold superseded")));
    }
    op.finish_result(Ok(lease))
}

/// Release Host-side resources held for a vault the app switched away from.
///
/// Feature-specific cleanup remains owned by each feature; the app shell only
/// orchestrates the cross-feature release sequence, and only once the calling
/// window was the last holder of the vault (see [`VaultHolders`]).
#[tauri::command]
pub async fn vault_release(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
    lease: u64,
) -> Result<(), CommandError> {
    let op = OpTimer::start_with("vault_release", format!("path={}", trunc(&path, 200)));
    if let Err(err) = vault_path_arg(&path) {
        op.finish_err(&err);
        return Err(CommandError::from(err));
    }
    // Same key normalization as `vault_hold`; the canonical key doubles as the
    // vault path for the release sequence (`cancel_for_vault` /
    // `evict_catalog_conn` re-canonicalize internally, so this is idempotent).
    let key = holder_key(&path).await;

    let holders = window.state::<VaultHolders>();
    let transition = holders.lock_transition().await;
    if let Some(last) = holders.release(&key, window.label(), lease) {
        let vault = std::path::Path::new(&key);
        crate::features::agent::hosted_turn::revoke_window(window.label(), Some(vault));
        if last {
            cleanup_locked(&app, vault).await;
        } else {
            let jobs = app.state::<JobCenter>().handle();
            let cancelled = jobs.cancel_owned_for_window(window.label(), vault).await;
            drop(transition);
            if !cancelled.is_empty() {
                for snapshot in cancelled {
                    emit_job_changed(&app, snapshot);
                }
                jobs.drain_and_spawn(&app).await;
            }
        }
    }
    op.finish_result(Ok(()))
}

/// The vault-global release sequence: cancel in-flight jobs for the vault,
/// drain freed slots, clear the paper caps cache and evict the catalog
/// connection. Shared by [`vault_release`] and the window-destroyed holder
/// cleanup in `app::mod`.
pub(crate) async fn release_vault_resources(app: &tauri::AppHandle, vault: &std::path::Path) {
    let holders = app.state::<VaultHolders>();
    let _transition = holders.lock_transition().await;
    if holders.take_cleanup(&vault.to_string_lossy()) {
        cleanup_locked(app, vault).await;
    }
}

// Lock order: vault transition → JobCenter. A new session cannot be
// published until every cleanup operation on the previous session returns.
async fn cleanup_locked(app: &tauri::AppHandle, vault: &std::path::Path) {
    app.state::<crate::features::paper::ingest::IngestQueue>()
        .cancel_vault(vault);
    let jobs = app.state::<JobCenter>().handle();
    let cancelled = jobs.cancel_for_vault(vault).await;
    for snapshot in cancelled {
        emit_job_changed(app, snapshot);
    }
    jobs.drain_and_spawn(app).await;

    app.state::<CapsCache>().clear_vault(vault);
    crate::features::paper::catalog::evict_catalog_conn(vault);
    app.state::<crate::features::web::html_preview::HtmlPreviewGrants>()
        .revoke_vault(vault);
}
