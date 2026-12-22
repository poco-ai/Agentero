//! Zotero integration — Tauri shell over `agentero_core::features::paper::zotero`.

pub use agentero_core::features::paper::import::sources::zotero::*;
pub use agentero_core::features::paper::zotero::{
    db, migrate_zotero, scan_zotero, MigrateProgress, ZoteroMigrateArgs, ZoteroMigrateResult,
    ZoteroScan, ZoteroScanArgs,
};

pub mod commands;
pub mod sync;
