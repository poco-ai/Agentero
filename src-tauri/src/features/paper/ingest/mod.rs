//! Desktop auto-ingest wiring: the FS-watcher trigger and startup reconcile
//! around the tauri-free adoption kernel
//! (`agentero_core::features::paper::import::auto_ingest`).
//!
//! Managed folders are excluded before waiting for a stable PDF. The
//! watcher and startup reconciliation share reservations and a vault budget.

use futures_util::StreamExt;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;
use tokio_util::sync::CancellationToken;

use crate::features::paper::import::auto_ingest::{
    adopt_paper_folder, classify_papers_subfolder, prepare_loose_pdf, wait_until_pdf_settled_while,
    AdoptOptions, FolderClass,
};

/// Gap between the two size snapshots that prove a copy finished.
const SETTLE_GAP: Duration = Duration::from_millis(700);
/// Upper bound for the settle probe; a still-growing folder is retried by the
/// next watcher batch instead of being adopted half-copied.
const SETTLE_MAX_WAIT: Duration = Duration::from_secs(8);

const MAX_PROBES: usize = 4;

/// One scope per canonical vault, shared by every window and both triggers.
#[derive(Default)]
pub struct IngestQueue {
    vaults: Mutex<HashMap<PathBuf, Arc<IngestScope>>>,
}

struct IngestScope {
    active: Mutex<HashSet<PathBuf>>,
    probes: tokio::sync::Semaphore,
    cancel: CancellationToken,
}

impl IngestQueue {
    pub fn cancel_vault(&self, vault: &Path) {
        if let Some(scope) = self
            .vaults
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(vault)
        {
            scope.cancel.cancel();
            scope.probes.close();
        }
    }

    /// Cancel all active vault ingest scopes (app shutdown).
    pub fn cancel_all(&self) {
        let scopes: Vec<_> = self
            .vaults
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, scope)| scope)
            .collect();
        for scope in scopes {
            scope.cancel.cancel();
            scope.probes.close();
        }
    }

    fn scope(&self, app: &tauri::AppHandle, vault: &Path) -> Option<Arc<IngestScope>> {
        let mut vaults = self.vaults.lock().unwrap_or_else(|e| e.into_inner());
        if !app
            .state::<crate::core::vault_session::VaultHolders>()
            .is_held(&vault.to_string_lossy())
        {
            return None;
        }
        Some(
            vaults
                .entry(vault.to_owned())
                .or_insert_with(|| {
                    Arc::new(IngestScope {
                        active: Mutex::default(),
                        probes: tokio::sync::Semaphore::new(MAX_PROBES),
                        cancel: CancellationToken::new(),
                    })
                })
                .clone(),
        )
    }
}

/// The vault root reserves a whole scan, child paths reserve individual probes.
/// Only the owner can release a reservation, including on cancellation or panic.
struct Reservation {
    scope: Arc<IngestScope>,
    path: PathBuf,
}

impl IngestScope {
    fn reserve(self: &Arc<Self>, path: PathBuf) -> Option<Reservation> {
        if self.cancel.is_cancelled()
            || !self
                .active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(path.clone())
        {
            return None;
        }
        Some(Reservation {
            scope: self.clone(),
            path,
        })
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.scope
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.path);
    }
}

/// `autoIngest` setting (default on; unreadable store degrades to on).
fn auto_ingest_enabled(app: &tauri::AppHandle) -> bool {
    app.state::<crate::features::system::settings::AppSettingsStore>()
        .get()
        .map(|r| r.settings.auto_ingest)
        .unwrap_or(true)
}

/// The `papers/` direct-child folder a changed path belongs to, if any:
/// `papers/x` itself, or the parent of `papers/x/…`.
fn papers_child_candidate(vault: &Path, path: &Path) -> Option<PathBuf> {
    let canonical = agentero_core::fs::canonicalize_best_effort(vault);
    let rel = path
        .strip_prefix(&canonical)
        .or_else(|_| path.strip_prefix(vault))
        .ok()?;
    let rel = rel.to_string_lossy().replace('\\', "/");
    let segments: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    match segments.as_slice() {
        ["papers", _]
            if path.is_dir()
                || path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")) =>
        {
            Some(path.to_path_buf())
        }
        ["papers", folder, _, ..] => Some(vault.join("papers").join(folder)),
        _ => None,
    }
}

/// Watcher-thread hook for one debounced FS batch. Only schedules work —
/// must never block the watcher loop.
pub fn on_fs_batch(app: &tauri::AppHandle, vault_root: &str, kind: &str, paths: &[String]) {
    // Adoption reacts to things appearing; removes/modifies are covered by
    // the create event of the same burst (and modifies would churn on every
    // NOTES.md save in every existing paper folder).
    if kind != "create" && kind != "rename" {
        return;
    }
    if !auto_ingest_enabled(app) {
        return;
    }
    let vault = agentero_core::fs::canonicalize_best_effort(Path::new(vault_root));
    let Some(scope) = app.state::<IngestQueue>().scope(app, &vault) else {
        return;
    };
    for path in paths {
        let Some(folder) = papers_child_candidate(Path::new(vault_root), Path::new(path)) else {
            continue;
        };
        let Some(name) = folder.file_name() else {
            continue;
        };
        let Some(reservation) = scope.reserve(vault.join("papers").join(name)) else {
            continue;
        };
        let app = app.clone();
        let vault = vault.clone();
        tauri::async_runtime::spawn(async move {
            run_adoption(&app, &vault, reservation).await;
        });
    }
}

async fn run_adoption(app: &tauri::AppHandle, vault: &Path, reservation: Reservation) -> bool {
    let scope = &reservation.scope;
    let folder = &reservation.path;
    let Ok(_permit) = scope.probes.acquire().await else {
        return false;
    };
    if !auto_ingest_enabled(app) || scope.cancel.is_cancelled() {
        return false;
    }
    let probe_vault = vault.to_path_buf();
    let probe_folder = folder.clone();
    let cancel = scope.cancel.clone();
    let settled = tauri::async_runtime::spawn_blocking(move || {
        !cancel.is_cancelled()
            && !probe_folder.is_symlink()
            && (probe_folder.is_file()
                || matches!(
                    classify_papers_subfolder(&probe_vault, &probe_folder),
                    FolderClass::Adopt { .. }
                ))
            && wait_until_pdf_settled_while(&probe_folder, SETTLE_GAP, SETTLE_MAX_WAIT, || {
                !cancel.is_cancelled()
            })
    })
    .await;
    if !matches!(settled, Ok(true)) || scope.cancel.is_cancelled() || !auto_ingest_enabled(app) {
        return false;
    }
    // Once the first file moves, finish the adoption. Dropping a half-written
    // shell would make it look managed to the next reconciliation.
    let candidate = if folder.is_file() {
        match prepare_loose_pdf(vault, folder) {
            Ok(path) => path,
            Err(error) => {
                log::warn!(target: "agentero::ingest", "loose PDF preparation failed: {error}");
                return false;
            }
        }
    } else {
        folder.clone()
    };
    let _loose_reservation = if candidate != *folder {
        // A watcher might already have claimed the new directory.
        let Some(guard) = scope.reserve(candidate.clone()) else {
            return false;
        };
        Some(guard)
    } else {
        None
    };
    let cache = app.state::<crate::features::paper::catalog::CapsCache>();
    let host_app = crate::features::host_hooks::wrap(app);
    let note_mode = crate::features::paper::import::note_mode_from_app(app);
    let result = adopt_paper_folder(
        vault,
        &candidate,
        AdoptOptions {
            note_mode,
            cache: Some(&cache),
            app: Some(&host_app),
        },
    )
    .await;
    if let Err(e) = &result {
        log::warn!(target: "agentero::ingest", "auto-ingest failed for {}: {e}", folder.display());
    }
    result.is_ok()
}

/// At most one scan per open vault. Re-check the durable membership markers
/// in `adopt_paper_folder` after each copy has settled.
pub async fn reconcile_folders(app: &tauri::AppHandle, vault: &Path) -> usize {
    let vault = agentero_core::fs::canonicalize_best_effort(vault);
    let Some(scope) = app.state::<IngestQueue>().scope(app, &vault) else {
        return 0;
    };
    let Some(_scan) = scope.reserve(vault.clone()) else {
        return 0;
    };
    if !auto_ingest_enabled(app) {
        return 0;
    }
    let papers = vault.join("papers");
    let Ok(Ok(paths)) = tauri::async_runtime::spawn_blocking(move || {
        let paths = std::fs::read_dir(papers)?
            .flatten()
            .map(|entry| entry.path())
            .filter(|p| {
                p.is_dir()
                    || p.extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
            })
            .collect::<Vec<_>>();
        Ok::<_, std::io::Error>(paths)
    })
    .await
    else {
        return 0;
    };
    let work = futures_util::stream::iter(
        paths
            .into_iter()
            .take_while(|_| !scope.cancel.is_cancelled())
            .filter_map(|path| scope.reserve(path)),
    )
    .map(|reservation| run_adoption(app, &vault, reservation))
    .buffer_unordered(MAX_PROBES);
    work.fold(0usize, |n, adopted| async move { n + usize::from(adopted) })
        .await
}

pub mod commands;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watcher_routes_loose_pdfs_but_not_unrelated_root_files() {
        let vault = std::env::temp_dir().join("agentero-ingest-route");
        let pdf = vault.join("papers/book.PDF");
        assert_eq!(papers_child_candidate(&vault, &pdf), Some(pdf));
        assert_eq!(
            papers_child_candidate(&vault, &vault.join("papers/index.md")),
            None
        );
        assert_eq!(
            papers_child_candidate(&vault, &vault.join("notes/book.pdf")),
            None
        );
        let nested = vault.join("papers/book/main.pdf");
        assert_eq!(
            papers_child_candidate(&vault, &nested),
            Some(vault.join("papers/book"))
        );
    }
}
