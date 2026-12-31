//! Native file references for pasting vault items into other desktop apps.

use crate::core::blocking::run_blocking;
use crate::core::command_util::try_vault;
use crate::core::error::CommandError;
use crate::core::vault_session::VaultHolders;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

// Linux serves clipboard requests from the owner, which must outlive the IPC.
// Open lazily so an unavailable clipboard never prevents startup.
#[derive(Default)]
pub(crate) struct FileClipboard(Mutex<Option<arboard::Clipboard>>);

impl FileClipboard {
    fn copy(&self, paths: &[PathBuf]) -> Result<(), arboard::Error> {
        let mut clipboard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let clipboard = match clipboard.as_mut() {
            Some(clipboard) => clipboard,
            None => clipboard.insert(arboard::Clipboard::new()?),
        };
        clipboard.set().file_list(paths)
    }
}

fn clipboard_paths(root: &Path, paths: Vec<PathBuf>) -> Result<Vec<PathBuf>, CommandError> {
    if paths.is_empty() {
        return Err(CommandError::message("No files selected"));
    }
    paths
        .into_iter()
        .map(|path| {
            if !path.is_absolute() {
                return Err(CommandError::message("Expected a local file path"));
            }
            let path = path.canonicalize()?;
            let kind = path.metadata()?.file_type();
            if path == root || !path.starts_with(root) || !(kind.is_file() || kind.is_dir()) {
                return Err(CommandError::message(
                    "Expected a file or folder in the active vault",
                ));
            }
            Ok(path)
        })
        .collect()
}

/// Copy local files and folders to the system clipboard as a file list.
#[tauri::command]
pub async fn vault_copy_files(
    window: tauri::WebviewWindow,
    vault_path: String,
    paths: Vec<PathBuf>,
) -> Result<(), CommandError> {
    run_blocking(move || {
        let root = try_vault!(&vault_path).canonicalize()?;
        if !window
            .state::<VaultHolders>()
            .holds(&root.to_string_lossy(), window.label())
        {
            return Err(CommandError::message("Vault is not open in this window"));
        }
        // Validate the entire selection before replacing the current clipboard.
        let paths = clipboard_paths(&root, paths)?;
        window
            .state::<FileClipboard>()
            .copy(&paths)
            .map_err(|e| CommandError::message(e.to_string()))
    })
    .await
}
