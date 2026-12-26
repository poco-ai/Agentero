//! Paper domain: catalog metadata, import/discovery, citation analysis, and
//! paper-scoped filesystem operations (tauri-free subset).

pub mod alphaxiv;
pub mod analyze;
pub mod capabilities;
pub mod catalog;
pub mod citations;
pub mod date;
pub mod discovery;
pub mod export;
pub mod identity;
pub mod import;
pub mod notes;
pub(crate) mod publication;
pub use publication::with_paper_target;
pub mod scholar_api;
pub mod source;
pub(crate) mod util;
pub mod venue;
pub mod zotero;

/// Normalize a vault-relative paper path (trim whitespace/slashes, forward slashes).
pub(crate) fn normalize_paper_path(raw: &str) -> Option<String> {
    let path = raw.trim().trim_matches('/').replace('\\', "/");
    (!path.is_empty()).then_some(path)
}
