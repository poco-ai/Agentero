//! Shared preflight helpers and macros for `#[tauri::command]` shells.
//!
//! Commands return `Result<T, CommandError>`. These macros stay
//! await-compatible inside async command bodies (which a closure helper cannot
//! be), and an optional trailing `$op` ([`OpTimer`](crate::core::log_util::OpTimer))
//! logs the preflight failure (`op.finish_err(&err)`) before returning.

/// Trim a path argument and reject empty input without resolving the vault.
pub(crate) fn vault_path_arg(
    path: &str,
) -> Result<std::path::PathBuf, crate::core::error::AppError> {
    let p = std::path::PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err(crate::core::error::AppError::message("path is required"));
    }
    Ok(p)
}

/// Resolve a vault path (trim + remote-handle aware) or early-return
/// `Err(CommandError)`.
macro_rules! try_vault {
    ($path:expr $(, $op:expr)?) => {
        match $crate::core::fs::resolve_vault($path) {
            Ok(vault) => vault,
            Err(err) => {
                $($op.finish_err(&err);)?
                return Err($crate::core::error::CommandError::from(err));
            }
        }
    };
}

/// Look up a remote-vault session or early-return `Err(CommandError)`.
macro_rules! try_session {
    ($registry:expr, $id:expr $(, $op:expr)?) => {
        match $registry.get($id).await {
            Ok(session) => session,
            Err(err) => {
                $($op.finish_err(&err);)?
                return Err($crate::core::error::CommandError::from(err));
            }
        }
    };
}

/// Lock the global wiki index or early-return `Err(CommandError)`.
/// Expands to the `MutexGuard` itself, so it must form the `let` initializer —
/// a helper fn cannot hand out the guard without re-introducing a `match`.
/// With a vault path (`lock_wiki_index!(index, &vault_path)`) the freshly
/// locked index is additionally switched to that vault (`ensure_vault`).
/// An optional timer is passed as `lock_wiki_index!(index, &vault, op)` or
/// `lock_wiki_index!(index; op)` (bare lock; the `;` keeps it distinct from
/// the vault-argument form).
macro_rules! lock_wiki_index {
    ($index:expr, $vault_path:expr $(, $op:expr)?) => {{
        let mut guard = match $index.lock() {
            Ok(guard) => guard,
            Err(err) => {
                let err = $crate::core::error::AppError::message(format!("wiki index lock: {err}"));
                $($op.finish_err(&err);)?
                return Err($crate::core::error::CommandError::from(err));
            }
        };
        if let Err(err) = guard.ensure_vault($vault_path) {
            let err = $crate::core::error::AppError::message(err);
            $($op.finish_err(&err);)?
            return Err($crate::core::error::CommandError::from(err));
        }
        guard
    }};
    ($index:expr $(; $op:expr)?) => {
        match $index.lock() {
            Ok(guard) => guard,
            Err(err) => {
                let err = $crate::core::error::AppError::message(format!("wiki index lock: {err}"));
                $($op.finish_err(&err);)?
                return Err($crate::core::error::CommandError::from(err));
            }
        }
    };
}

pub(crate) use lock_wiki_index;
pub(crate) use try_session;
pub(crate) use try_vault;
