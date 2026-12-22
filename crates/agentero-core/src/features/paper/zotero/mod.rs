//! Zotero integration: local library scan/migration, bidirectional sync,
//! catalog ↔ bibliography export/import, and the sync-note codec.

pub use crate::features::paper::import::sources::zotero::*;

pub mod db;
pub mod sync;

pub use db::{
    migrate_zotero, scan_zotero, MigrateProgress, ZoteroMigrateArgs, ZoteroMigrateResult,
    ZoteroScan, ZoteroScanArgs,
};
