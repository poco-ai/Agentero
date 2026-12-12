//! Per-vault FIFO async write lock for Swarm member turns.
//!
//! `ReadOnly` turns never wait or hold a lock, so any number of read-only
//! researchers/reviewers run fully in parallel. `ReadWrite` turns targeting
//! the same canonical vault path acquire a 1-permit Tokio `Semaphore` (which
//! maintains a strict FIFO waiter queue), serializing workspace mutations
//! without blocking independent vaults.

use crate::features::agent::swarm::types::SwarmAccessMode;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

/// RAII guard releasing the vault write permit on drop.
pub struct WorkspaceWriteGuard {
    #[allow(dead_code)]
    permit: OwnedSemaphorePermit,
}

/// Outcome of a cancellable lock acquisition attempt.
pub enum LockAcquireOutcome {
    /// Lock acquired (or `None` when `ReadOnly`, which needs no lock).
    Acquired(Option<WorkspaceWriteGuard>),
    /// Wait was aborted because the turn's cancellation channel fired.
    Cancelled,
}

/// Per-canonical-path FIFO write lock registry shared across Swarm turns.
#[derive(Clone, Default)]
pub struct WorkspaceTurnLock {
    locks: Arc<Mutex<HashMap<PathBuf, Arc<Semaphore>>>>,
}

impl WorkspaceTurnLock {
    pub fn new() -> Self {
        Self::default()
    }

    fn key_for(vault_path: Option<&str>) -> PathBuf {
        let Some(raw) = vault_path.map(str::trim).filter(|s| !s.is_empty()) else {
            return PathBuf::from("__agentero_swarm_default_workspace__");
        };
        crate::core::fs::canonicalize_best_effort(Path::new(raw))
    }

    fn semaphore_for(&self, key: PathBuf) -> Arc<Semaphore> {
        let mut guard = self.locks.lock().unwrap_or_else(|err| err.into_inner());
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Semaphore::new(1)))
            .clone()
    }

    /// True when a `ReadWrite` turn currently holds the lock for `vault_path`.
    pub fn is_contended(&self, vault_path: Option<&str>, mode: SwarmAccessMode) -> bool {
        if mode == SwarmAccessMode::ReadOnly {
            return false;
        }
        let key = Self::key_for(vault_path);
        let guard = self.locks.lock().unwrap_or_else(|err| err.into_inner());
        guard
            .get(&key)
            .is_some_and(|sem| sem.available_permits() == 0)
    }

    /// Acquire the per-vault write lock in FIFO order.
    ///
    /// Returns `None` immediately for `SwarmAccessMode::ReadOnly`.
    pub async fn acquire(
        &self,
        vault_path: Option<&str>,
        mode: SwarmAccessMode,
    ) -> Option<WorkspaceWriteGuard> {
        if mode == SwarmAccessMode::ReadOnly {
            return None;
        }
        let sem = self.semaphore_for(Self::key_for(vault_path));
        let permit = sem.acquire_owned().await.ok()?;
        Some(WorkspaceWriteGuard { permit })
    }

    /// Acquire the per-vault write lock in FIFO order, aborting promptly if
    /// `cancel` fires while queued.
    pub async fn acquire_cancellable(
        &self,
        vault_path: Option<&str>,
        mode: SwarmAccessMode,
        cancel: &mut watch::Receiver<bool>,
    ) -> LockAcquireOutcome {
        if mode == SwarmAccessMode::ReadOnly {
            return LockAcquireOutcome::Acquired(None);
        }
        if *cancel.borrow() {
            return LockAcquireOutcome::Cancelled;
        }
        let sem = self.semaphore_for(Self::key_for(vault_path));
        tokio::select! {
            biased;
            () = wait_cancelled(cancel) => {
                LockAcquireOutcome::Cancelled
            }
            permit = sem.acquire_owned() => {
                match permit {
                    Ok(permit) => LockAcquireOutcome::Acquired(Some(WorkspaceWriteGuard { permit })),
                    Err(_) => LockAcquireOutcome::Cancelled,
                }
            }
        }
    }
}

async fn wait_cancelled(cancel: &mut watch::Receiver<bool>) {
    if *cancel.borrow() {
        return;
    }
    while cancel.changed().await.is_ok() {
        if *cancel.borrow() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::sync::Arc;
    use tokio::sync::Mutex as AsyncMutex;

    #[tokio::test]
    async fn read_only_never_waits_even_while_write_lock_held() {
        let lock = WorkspaceTurnLock::new();
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_string_lossy().to_string();

        let _write_guard = lock
            .acquire(Some(&vault), SwarmAccessMode::ReadWrite)
            .await
            .expect("write lock acquired");
        assert!(lock.is_contended(Some(&vault), SwarmAccessMode::ReadWrite));
        assert!(!lock.is_contended(Some(&vault), SwarmAccessMode::ReadOnly));

        let read_guard = lock.acquire(Some(&vault), SwarmAccessMode::ReadOnly).await;
        assert!(read_guard.is_none());
    }

    #[tokio::test]
    async fn read_write_enforces_strict_fifo_order_per_vault() {
        let lock = WorkspaceTurnLock::new();
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_string_lossy().to_string();
        let order = Arc::new(AsyncMutex::new(Vec::<u32>::new()));

        let first_guard = lock
            .acquire(Some(&vault), SwarmAccessMode::ReadWrite)
            .await
            .expect("first writer acquired");

        let mut handles = Vec::new();
        for id in 1..=4u32 {
            let lock_clone = lock.clone();
            let vault_clone = vault.clone();
            let order_clone = Arc::clone(&order);
            let (queued_tx, queued_rx) = tokio::sync::oneshot::channel();
            let mut queued_tx = Some(queued_tx);
            let handle = tokio::spawn(async move {
                let fut = lock_clone.acquire(Some(&vault_clone), SwarmAccessMode::ReadWrite);
                tokio::pin!(fut);
                // Signal once polled at least once so waiters register in strict 1..=4 order.
                let guard = std::future::poll_fn(|cx| {
                    let poll = fut.as_mut().poll(cx);
                    if let Some(tx) = queued_tx.take() {
                        let _ = tx.send(());
                    }
                    poll
                })
                .await;
                order_clone.lock().await.push(id);
                drop(guard);
            });
            queued_rx.await.unwrap();
            handles.push(handle);
        }

        drop(first_guard);
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(*order.lock().await, vec![1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn different_vaults_do_not_block_each_other() {
        let lock = WorkspaceTurnLock::new();
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let vault_a = dir_a.path().to_string_lossy().to_string();
        let vault_b = dir_b.path().to_string_lossy().to_string();

        let _guard_a = lock
            .acquire(Some(&vault_a), SwarmAccessMode::ReadWrite)
            .await
            .expect("vault A acquired");
        let guard_b = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            lock.acquire(Some(&vault_b), SwarmAccessMode::ReadWrite),
        )
        .await
        .expect("vault B should not block on vault A");
        assert!(guard_b.is_some());
    }

    #[tokio::test]
    async fn cancellable_acquire_aborts_while_queued() {
        let lock = WorkspaceTurnLock::new();
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().to_string_lossy().to_string();
        let _holder = lock
            .acquire(Some(&vault), SwarmAccessMode::ReadWrite)
            .await
            .unwrap();

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let lock_clone = lock.clone();
        let vault_clone = vault.clone();
        let waiter = tokio::spawn(async move {
            lock_clone
                .acquire_cancellable(
                    Some(&vault_clone),
                    SwarmAccessMode::ReadWrite,
                    &mut cancel_rx,
                )
                .await
        });

        tokio::task::yield_now().await;
        cancel_tx.send_replace(true);
        let outcome = tokio::time::timeout(std::time::Duration::from_millis(200), waiter)
            .await
            .expect("waiter should cancel promptly")
            .unwrap();
        assert!(matches!(outcome, LockAcquireOutcome::Cancelled));
    }
}
