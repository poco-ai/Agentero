//! Zotero integration — Tauri shell over `agentero_core::features::paper::zotero`.

pub use agentero_core::features::paper::import::sources::zotero::*;
pub use agentero_core::features::paper::zotero::{
    db, migrate_zotero, scan_zotero, MigrateProgress, ZoteroMigrateArgs, ZoteroMigrateResult,
    ZoteroScan, ZoteroScanArgs,
};

#[cfg(feature = "desktop")]
pub mod commands;
#[cfg(feature = "desktop")]
pub mod sync;
