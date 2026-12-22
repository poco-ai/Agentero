//! Active Vault holder tracking shared across features and the app shell.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;

/// Which windows currently hold each vault open (canonical vault key →
/// window labels).
///
/// The Host's release sequence (cancel in-flight jobs / clear the caps cache /
/// evict the catalog connection) is vault-global, while the frontend activates
/// a vault per window. The main window registers a hold from its
/// `vault:opened` scope; a document or feature window calls `vault_hold`
/// after it opens the vault and `vault_release` when it leaves. The global
/// release only runs when [`VaultHolders::release`] drops the last holder.
/// A key with no record returns `None`, so a mismatched release cannot drop
/// resources another window still holds. Window destruction drains the dying
/// window so a missed teardown cannot pin a vault.
///
/// Keys are pre-normalized by the `vault_hold` / `vault_release` commands via
/// [`holder_key`], so one vault spelled `D:\v` by one window and `\\?\D:\v`
/// by another collapses into the same entry. `drain_window` yields the stored
/// (already canonical) keys.
#[derive(Default)]
pub struct VaultHolders {
    inner: Mutex<Holders>,
    // A new holder cannot become active in the middle of last-holder cleanup.
    // Path resolution and window destruction never wait on disk under this gate.
    transitions: tokio::sync::Mutex<()>,
    hold_changed: tokio::sync::Notify,
}

#[derive(Default)]
struct Holders {
    active: HashMap<String, BTreeMap<String, Holder>>,
    pending: HashMap<String, u64>,
    // A synchronous Destroyed callback cannot wait for async cleanup.
    pending_cleanup: HashSet<String>,
    next_lease: u64,
    next_generation: u64,
}

struct Holder {
    generation: u64,
    lease: u64,
    /// Raw root spelling used by the workspace after both Lab listeners attach.
    lab_root: Option<String>,
}

pub(crate) struct VaultSession<'a> {
    holders: &'a VaultHolders,
    key: String,
    generation: u64,
}

impl VaultSession<'_> {
    pub(crate) async fn enter(&self) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.holders.lock_transition().await;
        (self.holders.generation(&self.key) == Some(self.generation)).then_some(guard)
    }
}

pub(crate) fn is_workspace_label(label: &str) -> bool {
    label == "main" || label.starts_with("agentero-")
}

impl VaultHolders {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) async fn lock_transition(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.transitions.lock().await
    }

    pub fn vault_keys(&self) -> Vec<String> {
        self.lock().active.keys().cloned().collect()
    }

    pub(crate) fn holds(&self, key: &str, label: &str) -> bool {
        self.lock()
            .active
            .get(key)
            .is_some_and(|windows| windows.contains_key(label))
    }

    /// The session lives until the final holder leaves, even if the
    /// original window closes before the other holders.
    pub(crate) fn generation(&self, key: &str) -> Option<u64> {
        Some(self.lock().active.get(key)?.values().next()?.generation)
    }

    /// Capture synchronously before spawning or canonicalizing a path. A new
    /// first holder has a higher generation, even if its lease was pending.
    pub(crate) fn epoch(&self) -> u64 {
        self.lock().next_generation
    }

    pub(crate) async fn session(&self, vault: &std::path::Path) -> Option<VaultSession<'_>> {
        self.session_at(vault, self.epoch()).await
    }

    pub(crate) async fn session_at(
        &self,
        vault: &std::path::Path,
        epoch: u64,
    ) -> Option<VaultSession<'_>> {
        let key = holder_key(&vault.to_string_lossy()).await;
        let generation = self.generation(&key)?;
        (generation <= epoch).then_some(VaultSession {
            holders: self,
            key,
            generation,
        })
    }

    pub fn is_held(&self, key: &str) -> bool {
        self.lock().active.contains_key(key)
    }

    /// Canonicalization happens before the transition lock. Wait for a real
    /// hold or withdrawal, without blocking either operation on that lock.
    pub async fn ready_workspace_holders(&self, key: &str) -> Vec<String> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            // Enable the Notify waiter *before* checking state so a concurrent
            // `notify_waiters()` between `self.lock()` and `.await` is never lost.
            let changed = self.hold_changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let pending = self
                .lock()
                .pending
                .keys()
                .any(|label| is_workspace_label(label));
            let labels = self.workspace_holders_for(key);
            if !labels.is_empty() || !pending {
                return labels;
            }
            if tokio::time::timeout_at(deadline, changed).await.is_err() {
                return self.workspace_holders_for(key);
            }
        }
    }

    /// Workspace windows (`main` or `agentero-*`) currently holding `key`,
    /// sorted deterministically by window label.
    pub fn workspace_holders_for(&self, key: &str) -> Vec<String> {
        let state = self.lock();
        state
            .active
            .get(key)
            .map(|windows| {
                windows
                    .keys()
                    .filter(|label| is_workspace_label(label))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Deterministic single workspace owner for `key` (preferring `"main"` when
    /// it holds the vault, otherwise the lexicographically first workspace).
    pub fn primary_workspace_for(&self, key: &str) -> Option<String> {
        let holders = self.workspace_holders_for(key);
        if holders.iter().any(|label| label == "main") {
            Some("main".to_string())
        } else {
            holders.into_iter().next()
        }
    }

    pub fn register_lab(&self, key: &str, label: &str, root: String) -> bool {
        let mut state = self.lock();
        let Some(holder) = state
            .active
            .get_mut(key)
            .and_then(|windows| windows.get_mut(label))
        else {
            return false;
        };
        holder.lab_root = Some(root);
        true
    }

    pub fn unregister_lab(&self, key: &str, label: &str) {
        let mut state = self.lock();
        if let Some(holder) = state
            .active
            .get_mut(key)
            .and_then(|windows| windows.get_mut(label))
        {
            holder.lab_root = None;
        }
    }

    /// Only workspaces with active listeners may receive Lab wakeups.
    pub fn workspaces_for(&self, key: &str) -> Vec<(String, String)> {
        let state = self.lock();
        let Some(holders) = state.active.get(key) else {
            return Vec::new();
        };
        holders
            .iter()
            .filter_map(|(label, holder)| Some((label.clone(), holder.lab_root.clone()?)))
            .collect()
    }

    // Reserve before asynchronous canonicalization. Destroy or a newer hold
    // invalidates the reservation, including when a popout label is reused.
    pub(crate) fn reserve(&self, label: &str) -> u64 {
        let mut state = self.lock();
        state.next_lease += 1;
        let lease = state.next_lease;
        state.pending.insert(label.to_owned(), lease);
        lease
    }

    pub(crate) fn hold(&self, key: &str, label: &str, lease: u64) -> bool {
        let mut state = self.lock();
        if state.pending.get(label) != Some(&lease) {
            return false;
        }
        state.pending.remove(label);
        self.hold_changed.notify_waiters();
        if key.is_empty() || label.is_empty() {
            return false;
        }
        let generation = if let Some(holder) = state
            .active
            .get(key)
            .and_then(|windows| windows.values().next())
        {
            holder.generation
        } else {
            state.next_generation += 1;
            state.next_generation
        };
        let windows = state.active.entry(key.to_owned()).or_default();
        windows.insert(
            label.to_owned(),
            Holder {
                generation,
                lease,
                lab_root: None,
            },
        );
        true
    }

    /// None means stale. Only a matched release may revoke window-scoped grants.
    pub(crate) fn release(&self, key: &str, label: &str, lease: u64) -> Option<bool> {
        let mut state = self.lock();
        let labels = state.active.get_mut(key)?;
        if labels.get(label)?.lease != lease {
            return None;
        }
        labels.remove(label);
        let last = labels.is_empty();
        if last {
            state.active.remove(key);
        }
        Some(last)
    }

    pub fn drain_window(&self, label: &str) -> Vec<String> {
        let mut state = self.lock();
        state.pending.remove(label);
        self.hold_changed.notify_waiters();
        let mut drained = Vec::new();
        state.active.retain(|vault, labels| {
            labels.remove(label);
            if labels.is_empty() {
                drained.push(vault.clone());
            }
            !labels.is_empty()
        });
        state.pending_cleanup.extend(drained.iter().cloned());
        drained
    }

    /// Called under the transition gate by either destroy cleanup or the
    /// next holder, whichever gets there first.
    pub(crate) fn take_cleanup(&self, key: &str) -> bool {
        self.lock().pending_cleanup.remove(key)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Holders> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Normalize a caller-provided vault path into the holder-map key by
/// canonicalizing it — the same best-effort identity used by the job dedupe
/// key and the catalog connection cache — so different spellings of one vault
/// (`D:\v` vs `\\?\D:\v`, symlinked roots, trailing separators) share one
/// entry.
///
/// `canonicalize_best_effort` performs a synchronous `fs::canonicalize`, so
/// the async commands run it on the blocking pool (same precedent as
/// `JobCenter::enqueue_core`); a blocking-join failure falls back to the
/// trimmed raw string. When the directory is already deleted the helper itself
/// falls back to the raw string too: the lookup then misses the canonical
/// entry, `VaultHolders::release` returns `None`, and the global release
/// does not run. The stale canonical entry is removed when the holding
/// window is destroyed (`drain_window`).
pub(crate) async fn holder_key(path: &str) -> String {
    let trimmed = path.trim().to_string();
    let for_blocking = trimmed.clone();
    tokio::task::spawn_blocking(move || {
        crate::core::fs::canonicalize_best_effort(std::path::Path::new(&for_blocking))
            .to_string_lossy()
            .to_string()
    })
    .await
    .unwrap_or(trimmed)
}

#[cfg(test)]
mod tests {
    use super::{holder_key, VaultHolders};

    fn hold(holders: &VaultHolders, key: &str, label: &str) -> u64 {
        let lease = holders.reserve(label);
        holders.hold(key, label, lease);
        lease
    }

    #[test]
    fn release_without_a_record_does_not_release() {
        let holders = VaultHolders::new();
        assert_eq!(holders.release("/vault-a", "main", 0), None);
        let lease = hold(&holders, "/vault-b", "agentero-2");
        assert_eq!(holders.release("/vault-a", "agentero-2", lease), None);
        assert_eq!(holders.release("/vault-b", "agentero-2", lease), Some(true));
    }

    #[test]
    fn release_fires_only_when_the_last_holder_leaves() {
        let holders = VaultHolders::new();
        let old = hold(&holders, "/vault-a", "main");
        let other = hold(&holders, "/vault-a", "agentero-2");
        assert!(holders.register_lab("/vault-a", "main", "/vault-a".to_string()));
        assert_eq!(holders.workspaces_for("/vault-a").len(), 1);
        let current = hold(&holders, "/vault-a", "main");
        assert!(holders.workspaces_for("/vault-a").is_empty());
        assert_eq!(holders.release("/vault-a", "main", old), None);
        assert_eq!(holders.release("/vault-a", "main", current), Some(false));
        assert_eq!(holders.release("/vault-a", "agentero-2", other), Some(true));
        assert_eq!(holders.release("/vault-a", "main", current), None);
    }

    #[tokio::test]
    async fn holder_key_collapses_trailing_separator_spellings() {
        let dir = std::env::temp_dir().join("agentero-vault-holder-key-test");
        std::fs::create_dir_all(&dir).expect("create temp vault dir");
        let with_sep = format!("{}{}", dir.display(), std::path::MAIN_SEPARATOR);
        assert_eq!(
            holder_key(&with_sep).await,
            holder_key(&dir.to_string_lossy()).await
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn holder_key_falls_back_to_the_raw_string_for_a_missing_dir() {
        let missing = "/definitely/not/a/real/agentero-vault";
        assert_eq!(holder_key(missing).await, missing.to_string());
    }

    #[test]
    fn drain_window_returns_only_vaults_losing_their_last_holder() {
        let holders = VaultHolders::new();
        let main = hold(&holders, "/vault-a", "main");
        hold(&holders, "/vault-a", "agentero-2");
        hold(&holders, "/vault-b", "agentero-2");
        assert_eq!(
            holders.drain_window("agentero-2"),
            vec!["/vault-b".to_string()]
        );
        assert!(holders.drain_window("agentero-3").is_empty());
        // `main` still holds /vault-a, so only its own release is global.
        assert_eq!(holders.release("/vault-a", "main", main), Some(true));
    }

    #[test]
    fn hold_ignores_blank_inputs() {
        let holders = VaultHolders::new();
        hold(&holders, "", "main");
        hold(&holders, "/vault-a", "");
        // Neither registered anything, so this release is not a last holder.
        assert!(!holders.is_held("/vault-a"));
        assert!(holders.drain_window("main").is_empty());
    }

    #[test]
    fn workspace_holders_and_primary_exclude_popouts_and_prefer_main() {
        let holders = VaultHolders::new();
        hold(&holders, "/vault-a", "doc-abc");
        hold(&holders, "/vault-a", "feature-agent");
        assert!(holders.workspace_holders_for("/vault-a").is_empty());
        assert_eq!(holders.primary_workspace_for("/vault-a"), None);

        hold(&holders, "/vault-a", "agentero-2");
        hold(&holders, "/vault-a", "agentero-1");
        assert_eq!(
            holders.workspace_holders_for("/vault-a"),
            vec!["agentero-1".to_string(), "agentero-2".to_string()]
        );
        assert_eq!(
            holders.primary_workspace_for("/vault-a").as_deref(),
            Some("agentero-1")
        );

        hold(&holders, "/vault-a", "main");
        assert_eq!(
            holders.primary_workspace_for("/vault-a").as_deref(),
            Some("main")
        );
    }

    #[test]
    fn unregister_lab_detaches_without_releasing_vault_hold() {
        let holders = VaultHolders::new();
        hold(&holders, "/vault-a", "main");
        assert!(holders.register_lab("/vault-a", "main", "/vault-a".to_string()));
        assert_eq!(holders.workspaces_for("/vault-a").len(), 1);
        holders.unregister_lab("/vault-a", "main");
        assert!(holders.workspaces_for("/vault-a").is_empty());
        assert!(holders.is_held("/vault-a"));
    }
}
