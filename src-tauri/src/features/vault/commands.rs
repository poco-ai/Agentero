use crate::core::blocking::run_blocking;
use crate::core::command_util::{try_vault, vault_path_arg};
use crate::core::error::CommandError;
use crate::core::log_util::{trunc, OpTimer};
use crate::features::vault::tree::VaultTreeNode;
use crate::features::vault::{self, tree, CreateVaultResult};
use tauri::State;

/// Create / scaffold a Agentero vault at the given absolute path.
#[tauri::command]
pub async fn vault_create(
    path: String,
    locale: Option<String>,
) -> Result<CreateVaultResult, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with("vault_create", format!("path={}", trunc(&path, 200)));
        let locale = vault::resolve_vault_locale(locale.as_deref().unwrap_or(""));
        match vault_path_arg(&path) {
            Ok(p) => op.finish_result(vault::create_vault(&p, locale)),
            Err(err) => {
                op.finish_err(&err);
                Err(CommandError::from(err))
            }
        }
    })
    .await
}

/// Ensure directories, localized onboarding and fresh-vault instructions.
#[tauri::command]
pub async fn vault_ensure(
    path: String,
    locale: Option<String>,
) -> Result<CreateVaultResult, CommandError> {
    run_blocking(move || {
        let op = OpTimer::start_with("vault_ensure", format!("path={}", trunc(&path, 200)));
        let locale = vault::resolve_vault_locale(locale.as_deref().unwrap_or(""));
        match vault_path_arg(&path) {
            Ok(p) => op.finish_result(vault::ensure_vault(&p, locale)),
            Err(err) => {
                op.finish_err(&err);
                Err(CommandError::from(err))
            }
        }
    })
    .await
}

/// Build the whole vault file tree in one pass (single IPC).
#[tauri::command]
pub async fn vault_tree_build(
    vault_path: String,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
) -> Result<Vec<VaultTreeNode>, CommandError> {
    let caps = caps.inner().clone();
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_tree_build",
            format!("vault={}", trunc(&vault_path, 200)),
        );
        let root = try_vault!(&vault_path, op);
        op.finish_result(Ok(tree::build_tree(&root, &caps)))
    })
    .await
}

/// List one directory's children (lazy expand / targeted tree refresh).
#[tauri::command]
pub async fn vault_tree_children(
    vault_path: String,
    dir_path: String,
    caps: State<'_, crate::features::paper::catalog::CapsCache>,
) -> Result<Vec<VaultTreeNode>, CommandError> {
    let caps = caps.inner().clone();
    run_blocking(move || {
        let op = OpTimer::start_with(
            "vault_tree_children",
            format!("dir={}", trunc(&dir_path, 200)),
        );
        let root = match vault_path_arg(&vault_path) {
            Ok(root) => root,
            Err(err) => {
                op.finish_err(&err);
                return Err(CommandError::from(err));
            }
        };
        let dir = match vault_path_arg(&dir_path) {
            Ok(dir) => dir,
            Err(err) => {
                op.finish_err(&err);
                return Err(CommandError::from(err));
            }
        };
        op.finish_result(tree::list_children(&root, &dir, &caps))
    })
    .await
}

#[tauri::command]
pub async fn vault_commit_text<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    expected: Option<String>,
    content: String,
) -> Result<bool, CommandError> {
    use tauri_plugin_fs::FsExt;
    run_blocking(move || {
        let path = std::path::Path::new(&path);
        let target = if expected.is_some() {
            path.canonicalize()?
        } else {
            let parent = path.parent().ok_or("missing parent")?.canonicalize()?;
            parent.join(path.file_name().ok_or("missing file name")?)
        };
        if !path.is_absolute() || !app.fs_scope().is_allowed(&target) {
            return Err(CommandError::message("File outside allowed scope"));
        }
        Ok(agentero_core::fs::commit_text(
            &target,
            expected.as_deref(),
            &content,
        )?)
    })
    .await
}
