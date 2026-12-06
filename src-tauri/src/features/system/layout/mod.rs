//! Persistent UI layout store — XDG data files under `agentero_data_dir()/layout/`.
//!
//! Keeps device-local UI geometry (`chrome.json`) and per-vault dock/tree snapshots
//! (`workspaces/<sha256>.json`) cleanly outside user Vault directories so Git and
//! cloud-synced vaults never accumulate window-layout noise.

pub mod commands;

use crate::core::error::AppError;
use crate::core::fs::json_store;
use crate::core::paths::{
    chrome_layout_path, normalize_vault_layout_key, workspace_layout_stem, workspace_layouts_dir,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

/// Tauri event broadcast to all windows whenever global chrome layout mutates.
pub const LAYOUT_CHROME_CHANGED_EVENT: &str = "layout:chrome-changed";

/// Schema version written into `chrome.json` and workspace snapshots.
pub const LAYOUT_SCHEMA_VERSION: u32 = 1;

/// Maximum number of per-vault workspace snapshot files retained in XDG storage.
const MAX_WORKSPACE_SNAPSHOTS: usize = 50;

/// Maximum number of expanded tree paths persisted per vault.
const MAX_TREE_EXPANDED: usize = 500;

pub const LEFT_RAIL_DEFAULT_PX: u32 = 200;
pub const LEFT_RAIL_MIN_PX: u32 = 160;
pub const LEFT_RAIL_MAX_PX: u32 = 480;

pub const RIGHT_RAIL_DEFAULT_PX: u32 = 320;
pub const RIGHT_RAIL_MIN_PX: u32 = 260;
pub const RIGHT_RAIL_MAX_PX: u32 = 960;

pub const PAPER_INFO_DEFAULT_HEIGHT_PX: u32 = 320;
pub const PAPER_INFO_MIN_HEIGHT_PX: u32 = 120;
pub const PAPER_INFO_MAX_HEIGHT_PX: u32 = 1200;

pub const NOTES_SPLIT_DEFAULT_RATIO: f64 = 0.45;
pub const NOTES_SPLIT_MIN_RATIO: f64 = 0.15;
pub const NOTES_SPLIT_MAX_RATIO: f64 = 0.85;

pub const TEX_SPLIT_DEFAULT_RATIO: f64 = 0.58;
pub const TEX_SPLIT_MIN_RATIO: f64 = 0.24;
pub const TEX_SPLIT_MAX_RATIO: f64 = 0.80;

pub const TEX_REVIEW_DEFAULT_WIDTH_PX: u32 = 384;
pub const TEX_REVIEW_MIN_WIDTH_PX: u32 = 176;
pub const TEX_REVIEW_MAX_WIDTH_PX: u32 = 560;

pub const SIDEBAR_FILES_TREE_DEFAULT_WIDTH_PX: u32 = 240;
pub const SIDEBAR_FILES_TREE_MIN_WIDTH_PX: u32 = 140;
pub const SIDEBAR_FILES_TREE_MAX_WIDTH_PX: u32 = 480;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum LayoutPresetSlot {
    #[default]
    None,
    Agent,
    Notes,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RailLayout {
    #[serde(default)]
    pub open: bool,
    #[serde(default)]
    pub width_px: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperInfoPanelLayout {
    #[serde(default = "default_true")]
    pub open: bool,
    #[serde(default = "default_paper_info_height")]
    pub height_px: u32,
}

impl Default for PaperInfoPanelLayout {
    fn default() -> Self {
        Self {
            open: true,
            height_px: PAPER_INFO_DEFAULT_HEIGHT_PX,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SidebarFilesTreeLayout {
    #[serde(default = "default_true")]
    pub open: bool,
    #[serde(default = "default_sidebar_files_tree_width")]
    pub width_px: u32,
}

impl Default for SidebarFilesTreeLayout {
    fn default() -> Self {
        Self {
            open: true,
            width_px: SIDEBAR_FILES_TREE_DEFAULT_WIDTH_PX,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubPanelLayouts {
    #[serde(default)]
    pub paper_info: PaperInfoPanelLayout,
    #[serde(default = "default_notes_split_ratio")]
    pub notes_split_ratio: f64,
    #[serde(default = "default_tex_split_ratio")]
    pub tex_split_ratio: f64,
    #[serde(default = "default_tex_review_width")]
    pub tex_review_width_px: u32,
    #[serde(default)]
    pub sidebar_files_tree: SidebarFilesTreeLayout,
}

impl Default for SubPanelLayouts {
    fn default() -> Self {
        Self {
            paper_info: PaperInfoPanelLayout::default(),
            notes_split_ratio: NOTES_SPLIT_DEFAULT_RATIO,
            tex_split_ratio: TEX_SPLIT_DEFAULT_RATIO,
            tex_review_width_px: TEX_REVIEW_DEFAULT_WIDTH_PX,
            sidebar_files_tree: SidebarFilesTreeLayout::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ChromeLayout {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default = "default_left_rail")]
    pub left: RailLayout,
    #[serde(default = "default_right_rail")]
    pub right: RailLayout,
    #[serde(default)]
    pub reading_maximized: bool,
    #[serde(default)]
    pub active_preset: LayoutPresetSlot,
    #[serde(default)]
    pub panels: SubPanelLayouts,
}

impl Default for ChromeLayout {
    fn default() -> Self {
        Self {
            version: LAYOUT_SCHEMA_VERSION,
            left: default_left_rail(),
            right: default_right_rail(),
            reading_maximized: false,
            active_preset: LayoutPresetSlot::None,
            panels: SubPanelLayouts::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RailLayoutPatch {
    #[serde(default)]
    pub open: Option<bool>,
    #[serde(default)]
    pub width_px: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperInfoPanelPatch {
    #[serde(default)]
    pub open: Option<bool>,
    #[serde(default)]
    pub height_px: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SidebarFilesTreePatch {
    #[serde(default)]
    pub open: Option<bool>,
    #[serde(default)]
    pub width_px: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubPanelLayoutsPatch {
    #[serde(default)]
    pub paper_info: Option<PaperInfoPanelPatch>,
    #[serde(default)]
    pub notes_split_ratio: Option<f64>,
    #[serde(default)]
    pub tex_split_ratio: Option<f64>,
    #[serde(default)]
    pub tex_review_width_px: Option<u32>,
    #[serde(default)]
    pub sidebar_files_tree: Option<SidebarFilesTreePatch>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ChromeLayoutPatch {
    #[serde(default)]
    pub left: Option<RailLayoutPatch>,
    #[serde(default)]
    pub right: Option<RailLayoutPatch>,
    #[serde(default)]
    pub reading_maximized: Option<bool>,
    #[serde(default)]
    pub active_preset: Option<LayoutPresetSlot>,
    #[serde(default)]
    pub panels: Option<SubPanelLayoutsPatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ChromeLayoutGetResult {
    pub layout: ChromeLayout,
    pub existed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayoutSnapshot {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default)]
    pub vault_path: String,
    #[serde(default)]
    pub updated_at: i64,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub main_dock: Option<serde_json::Value>,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub sidebar_dock: Option<serde_json::Value>,
    #[serde(default)]
    pub tree_expanded: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayoutPatch {
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub main_dock: Option<serde_json::Value>,
    #[serde(default)]
    pub clear_main_dock: bool,
    #[specta(type = Option<crate::core::json::Json>)]
    #[serde(default)]
    pub sidebar_dock: Option<serde_json::Value>,
    #[serde(default)]
    pub clear_sidebar_dock: bool,
    #[serde(default)]
    pub tree_expanded: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayoutGetResult {
    pub snapshot: Option<WorkspaceLayoutSnapshot>,
    pub existed: bool,
    pub unreadable: bool,
}

fn default_true() -> bool {
    true
}

fn default_schema_version() -> u32 {
    LAYOUT_SCHEMA_VERSION
}

fn default_left_rail() -> RailLayout {
    RailLayout {
        open: true,
        width_px: LEFT_RAIL_DEFAULT_PX,
    }
}

fn default_right_rail() -> RailLayout {
    RailLayout {
        open: false,
        width_px: RIGHT_RAIL_DEFAULT_PX,
    }
}

fn default_paper_info_height() -> u32 {
    PAPER_INFO_DEFAULT_HEIGHT_PX
}

fn default_notes_split_ratio() -> f64 {
    NOTES_SPLIT_DEFAULT_RATIO
}

fn default_tex_split_ratio() -> f64 {
    TEX_SPLIT_DEFAULT_RATIO
}

fn default_tex_review_width() -> u32 {
    TEX_REVIEW_DEFAULT_WIDTH_PX
}

fn default_sidebar_files_tree_width() -> u32 {
    SIDEBAR_FILES_TREE_DEFAULT_WIDTH_PX
}

fn clamp_ratio(value: f64, default: f64, min: f64, max: f64) -> f64 {
    if !value.is_finite() {
        return default;
    }
    (value.clamp(min, max) * 10_000.0).round() / 10_000.0
}

fn normalize_chrome_layout(layout: &mut ChromeLayout) {
    layout.version = LAYOUT_SCHEMA_VERSION;
    layout.left.width_px = layout
        .left
        .width_px
        .clamp(LEFT_RAIL_MIN_PX, LEFT_RAIL_MAX_PX);
    layout.right.width_px = layout
        .right
        .width_px
        .clamp(RIGHT_RAIL_MIN_PX, RIGHT_RAIL_MAX_PX);
    layout.panels.paper_info.height_px = layout
        .panels
        .paper_info
        .height_px
        .clamp(PAPER_INFO_MIN_HEIGHT_PX, PAPER_INFO_MAX_HEIGHT_PX);
    layout.panels.notes_split_ratio = clamp_ratio(
        layout.panels.notes_split_ratio,
        NOTES_SPLIT_DEFAULT_RATIO,
        NOTES_SPLIT_MIN_RATIO,
        NOTES_SPLIT_MAX_RATIO,
    );
    layout.panels.tex_split_ratio = clamp_ratio(
        layout.panels.tex_split_ratio,
        TEX_SPLIT_DEFAULT_RATIO,
        TEX_SPLIT_MIN_RATIO,
        TEX_SPLIT_MAX_RATIO,
    );
    layout.panels.tex_review_width_px = layout
        .panels
        .tex_review_width_px
        .clamp(TEX_REVIEW_MIN_WIDTH_PX, TEX_REVIEW_MAX_WIDTH_PX);
    layout.panels.sidebar_files_tree.width_px = layout.panels.sidebar_files_tree.width_px.clamp(
        SIDEBAR_FILES_TREE_MIN_WIDTH_PX,
        SIDEBAR_FILES_TREE_MAX_WIDTH_PX,
    );
}

fn apply_chrome_patch(target: &mut ChromeLayout, patch: ChromeLayoutPatch) {
    if let Some(left) = patch.left {
        if let Some(open) = left.open {
            target.left.open = open;
        }
        if let Some(width_px) = left.width_px {
            target.left.width_px = width_px;
        }
    }
    if let Some(right) = patch.right {
        if let Some(open) = right.open {
            target.right.open = open;
        }
        if let Some(width_px) = right.width_px {
            target.right.width_px = width_px;
        }
    }
    if let Some(reading_maximized) = patch.reading_maximized {
        target.reading_maximized = reading_maximized;
    }
    if let Some(active_preset) = patch.active_preset {
        target.active_preset = active_preset;
    }
    if let Some(panels) = patch.panels {
        if let Some(paper_info) = panels.paper_info {
            if let Some(open) = paper_info.open {
                target.panels.paper_info.open = open;
            }
            if let Some(height_px) = paper_info.height_px {
                target.panels.paper_info.height_px = height_px;
            }
        }
        if let Some(ratio) = panels.notes_split_ratio {
            target.panels.notes_split_ratio = ratio;
        }
        if let Some(ratio) = panels.tex_split_ratio {
            target.panels.tex_split_ratio = ratio;
        }
        if let Some(width_px) = panels.tex_review_width_px {
            target.panels.tex_review_width_px = width_px;
        }
        if let Some(tree) = panels.sidebar_files_tree {
            if let Some(open) = tree.open {
                target.panels.sidebar_files_tree.open = open;
            }
            if let Some(width_px) = tree.width_px {
                target.panels.sidebar_files_tree.width_px = width_px;
            }
        }
    }
    normalize_chrome_layout(target);
}

fn normalize_tree_expanded(raw: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in raw {
        let cleaned = entry
            .trim()
            .replace('\\', "/")
            .trim_matches('/')
            .to_string();
        if cleaned.is_empty() {
            continue;
        }
        if seen.insert(cleaned.clone()) {
            out.push(cleaned);
            if out.len() >= MAX_TREE_EXPANDED {
                break;
            }
        }
    }
    out
}

fn read_chrome_file(path: &Path) -> ChromeLayout {
    let Ok(bytes) = fs::read(path) else {
        return ChromeLayout::default();
    };
    let mut layout = serde_json::from_slice::<ChromeLayout>(&bytes).unwrap_or_default();
    normalize_chrome_layout(&mut layout);
    layout
}

fn persist_json<T: Serialize>(path: &Path, value: &T) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    json_store(path, value)
}

fn rollback_path_for(json_path: &Path) -> PathBuf {
    json_path.with_extension("rollback")
}

fn preserve_corrupt_snapshot_once(path: &Path) {
    let rollback = rollback_path_for(path);
    if !rollback.exists() && path.is_file() {
        let _ = fs::copy(path, rollback);
    }
}

fn has_non_empty_panels(value: &serde_json::Value) -> bool {
    let Some(panels) = value.get("panels") else {
        return false;
    };
    match panels {
        serde_json::Value::Object(map) => !map.is_empty(),
        serde_json::Value::Array(items) => !items.is_empty(),
        _ => false,
    }
}

fn now_epoch_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn prune_old_workspaces(dir: &Path, limit: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut snapshots: Vec<(PathBuf, i64, u128)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let updated_at = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<WorkspaceLayoutSnapshot>(&bytes).ok())
            .map(|snap| snap.updated_at)
            .unwrap_or(0);
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        snapshots.push((path, updated_at, modified));
    }
    if snapshots.len() <= limit {
        return;
    }
    snapshots.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    for (path, _, _) in snapshots.into_iter().skip(limit) {
        let _ = fs::remove_file(&path);
        let rollback = rollback_path_for(&path);
        if rollback.exists() {
            let _ = fs::remove_file(rollback);
        }
    }
}

/// Process-wide layout persistence store for global chrome & per-vault workspace snapshots.
pub struct LayoutStore {
    chrome: Mutex<ChromeLayout>,
    chrome_path: PathBuf,
    workspaces_dir: PathBuf,
    workspace_lock: Mutex<()>,
}

impl LayoutStore {
    /// Load chrome layout from XDG data directory (falling back to defaults on first run).
    pub fn load() -> Self {
        Self::with_paths(chrome_layout_path(), workspace_layouts_dir())
    }

    /// Construct a store backed by custom paths (used by unit tests).
    pub fn with_paths(chrome_path: PathBuf, workspaces_dir: PathBuf) -> Self {
        let chrome = read_chrome_file(&chrome_path);
        Self {
            chrome: Mutex::new(chrome),
            chrome_path,
            workspaces_dir,
            workspace_lock: Mutex::new(()),
        }
    }

    fn workspace_file_path(&self, vault_path: &str) -> PathBuf {
        self.workspaces_dir
            .join(format!("{}.json", workspace_layout_stem(vault_path)))
    }

    pub fn get_chrome(&self) -> Result<ChromeLayoutGetResult, AppError> {
        let layout = self
            .chrome
            .lock()
            .map_err(|_| AppError::message("layout chrome lock poisoned"))?
            .clone();
        Ok(ChromeLayoutGetResult {
            layout,
            existed: self.chrome_path.is_file(),
        })
    }

    /// Merge `patch` into the in-memory chrome state and persist atomically to disk.
    /// Returns `(updated_layout, changed_or_initial_write)`.
    pub fn patch_chrome(&self, patch: ChromeLayoutPatch) -> Result<(ChromeLayout, bool), AppError> {
        let mut guard = self
            .chrome
            .lock()
            .map_err(|_| AppError::message("layout chrome lock poisoned"))?;
        let mut next = guard.clone();
        apply_chrome_patch(&mut next, patch);
        let existed = self.chrome_path.is_file();
        let changed = next != *guard;
        if agentero_core::perf::enabled() {
            *guard = next.clone();
            return Ok((next, false));
        }
        if !changed && existed {
            return Ok((next, false));
        }
        persist_json(&self.chrome_path, &next)?;
        *guard = next.clone();
        Ok((next, changed || !existed))
    }

    pub fn get_workspace(&self, vault_path: &str) -> Result<WorkspaceLayoutGetResult, AppError> {
        let normalized_vault = normalize_vault_layout_key(vault_path);
        if normalized_vault.is_empty() {
            return Ok(WorkspaceLayoutGetResult {
                snapshot: None,
                existed: false,
                unreadable: false,
            });
        }
        let _guard = self
            .workspace_lock
            .lock()
            .map_err(|_| AppError::message("layout workspace lock poisoned"))?;
        let path = self.workspace_file_path(&normalized_vault);
        if !path.is_file() {
            return Ok(WorkspaceLayoutGetResult {
                snapshot: None,
                existed: false,
                unreadable: false,
            });
        }
        let Ok(bytes) = fs::read(&path) else {
            return Ok(WorkspaceLayoutGetResult {
                snapshot: None,
                existed: true,
                unreadable: true,
            });
        };
        let Ok(mut snapshot) = serde_json::from_slice::<WorkspaceLayoutSnapshot>(&bytes) else {
            if !agentero_core::perf::enabled() {
                preserve_corrupt_snapshot_once(&path);
            }
            return Ok(WorkspaceLayoutGetResult {
                snapshot: None,
                existed: true,
                unreadable: true,
            });
        };
        snapshot.version = LAYOUT_SCHEMA_VERSION;
        if snapshot.vault_path.trim().is_empty() {
            snapshot.vault_path = normalized_vault;
        }
        snapshot.tree_expanded = normalize_tree_expanded(snapshot.tree_expanded);
        Ok(WorkspaceLayoutGetResult {
            snapshot: Some(snapshot),
            existed: true,
            unreadable: false,
        })
    }

    pub fn patch_workspace(
        &self,
        vault_path: &str,
        patch: WorkspaceLayoutPatch,
    ) -> Result<(), AppError> {
        if agentero_core::perf::enabled() {
            return Ok(());
        }
        let normalized_vault = normalize_vault_layout_key(vault_path);
        if normalized_vault.is_empty() {
            return Ok(());
        }
        let _guard = self
            .workspace_lock
            .lock()
            .map_err(|_| AppError::message("layout workspace lock poisoned"))?;
        let path = self.workspace_file_path(&normalized_vault);

        let mut existing: Option<WorkspaceLayoutSnapshot> = None;
        if path.is_file() {
            match fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice::<WorkspaceLayoutSnapshot>(&b).ok())
            {
                Some(snap) => existing = Some(snap),
                None => {
                    preserve_corrupt_snapshot_once(&path);
                    let rescued = patch.main_dock.as_ref().is_some_and(has_non_empty_panels);
                    if !rescued {
                        return Ok(());
                    }
                }
            }
        }

        let mut next = existing.unwrap_or(WorkspaceLayoutSnapshot {
            version: LAYOUT_SCHEMA_VERSION,
            vault_path: normalized_vault.clone(),
            updated_at: 0,
            main_dock: None,
            sidebar_dock: None,
            tree_expanded: Vec::new(),
        });
        next.version = LAYOUT_SCHEMA_VERSION;
        next.vault_path = normalized_vault;
        next.updated_at = now_epoch_ms();

        if patch.clear_main_dock {
            next.main_dock = None;
        } else if let Some(main_dock) = patch.main_dock {
            next.main_dock = Some(main_dock);
        }

        if patch.clear_sidebar_dock {
            next.sidebar_dock = None;
        } else if let Some(sidebar_dock) = patch.sidebar_dock {
            next.sidebar_dock = Some(sidebar_dock);
        }

        if let Some(tree_expanded) = patch.tree_expanded {
            next.tree_expanded = normalize_tree_expanded(tree_expanded);
        } else {
            next.tree_expanded = normalize_tree_expanded(next.tree_expanded);
        }

        persist_json(&path, &next)?;
        prune_old_workspaces(&self.workspaces_dir, MAX_WORKSPACE_SNAPSHOTS);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_store() -> (tempfile::TempDir, LayoutStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = LayoutStore::with_paths(
            dir.path().join("layout/chrome.json"),
            dir.path().join("layout/workspaces"),
        );
        (dir, store)
    }

    #[test]
    fn chrome_defaults_and_clamping() {
        let (_dir, store) = temp_store();
        let initial = store.get_chrome().unwrap();
        assert!(!initial.existed);
        assert_eq!(initial.layout.left.width_px, LEFT_RAIL_DEFAULT_PX);
        assert_eq!(initial.layout.right.width_px, RIGHT_RAIL_DEFAULT_PX);
        assert!(!initial.layout.right.open);

        let (updated, changed) = store
            .patch_chrome(ChromeLayoutPatch {
                left: Some(RailLayoutPatch {
                    open: Some(false),
                    width_px: Some(9999),
                }),
                right: Some(RailLayoutPatch {
                    open: Some(true),
                    width_px: Some(50),
                }),
                panels: Some(SubPanelLayoutsPatch {
                    notes_split_ratio: Some(0.99),
                    tex_review_width_px: Some(2000),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        assert!(changed);
        assert!(!updated.left.open);
        assert_eq!(updated.left.width_px, LEFT_RAIL_MAX_PX);
        assert!(updated.right.open);
        assert_eq!(updated.right.width_px, RIGHT_RAIL_MIN_PX);
        assert_eq!(updated.panels.notes_split_ratio, NOTES_SPLIT_MAX_RATIO);
        assert_eq!(updated.panels.tex_review_width_px, TEX_REVIEW_MAX_WIDTH_PX);
    }

    #[test]
    fn partial_chrome_patches_preserve_sibling_fields() {
        let (dir, store) = temp_store();
        let (after_right, _) = store
            .patch_chrome(ChromeLayoutPatch {
                right: Some(RailLayoutPatch {
                    open: Some(true),
                    width_px: Some(460),
                }),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(after_right.right.width_px, 460);

        let (after_left, _) = store
            .patch_chrome(ChromeLayoutPatch {
                left: Some(RailLayoutPatch {
                    open: Some(false),
                    width_px: None,
                }),
                ..Default::default()
            })
            .unwrap();
        assert!(!after_left.left.open);
        assert_eq!(after_left.right.width_px, 460);
        assert!(after_left.right.open);

        // Cold reload from disk retains both updates cleanly.
        let reloaded = LayoutStore::with_paths(
            dir.path().join("layout/chrome.json"),
            dir.path().join("layout/workspaces"),
        );
        let fetched = reloaded.get_chrome().unwrap();
        assert!(fetched.existed);
        assert_eq!(fetched.layout, after_left);
    }

    #[test]
    fn workspace_round_trip_and_tree_normalization() {
        let (_dir, store) = temp_store();
        let missing = store.get_workspace("/tmp/vault-one/").unwrap();
        assert!(!missing.existed);
        assert!(missing.snapshot.is_none());

        let many_paths: Vec<String> = (0..600)
            .map(|idx| {
                if idx == 0 {
                    " /papers\\intro/ ".to_string()
                } else if idx == 1 {
                    "papers/intro".to_string()
                } else {
                    format!("notes/n{idx}")
                }
            })
            .collect();
        store
            .patch_workspace(
                "/tmp/vault-one/",
                WorkspaceLayoutPatch {
                    main_dock: Some(json!({ "panels": { "p1": { "id": "p1" } } })),
                    tree_expanded: Some(many_paths),
                    ..Default::default()
                },
            )
            .unwrap();

        let loaded = store.get_workspace("/tmp/vault-one").unwrap();
        assert!(loaded.existed);
        assert!(!loaded.unreadable);
        let snap = loaded.snapshot.unwrap();
        assert_eq!(snap.tree_expanded.len(), MAX_TREE_EXPANDED);
        assert_eq!(snap.tree_expanded[0], "papers/intro");
        assert!(snap.main_dock.is_some());
    }

    #[test]
    fn corrupt_workspace_creates_rollback_and_resists_empty_clear() {
        let (_dir, store) = temp_store();
        let path = store.workspace_file_path("/tmp/vault-corrupt");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{not valid json").unwrap();

        let res = store.get_workspace("/tmp/vault-corrupt").unwrap();
        assert!(res.existed);
        assert!(res.unreadable);
        assert!(res.snapshot.is_none());
        let rollback = rollback_path_for(&path);
        assert!(rollback.is_file());
        assert_eq!(fs::read_to_string(&rollback).unwrap(), "{not valid json");

        // An empty/clear save must NOT destroy the corrupt file.
        store
            .patch_workspace(
                "/tmp/vault-corrupt",
                WorkspaceLayoutPatch {
                    clear_main_dock: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not valid json");

        // A non-empty main_dock snapshot rescues and replaces it cleanly.
        store
            .patch_workspace(
                "/tmp/vault-corrupt",
                WorkspaceLayoutPatch {
                    main_dock: Some(json!({ "panels": { "p1": { "id": "p1" } } })),
                    ..Default::default()
                },
            )
            .unwrap();
        let rescued = store.get_workspace("/tmp/vault-corrupt").unwrap();
        assert!(!rescued.unreadable);
        assert!(rescued.snapshot.is_some());
    }

    #[test]
    fn prunes_workspaces_above_limit_keeping_newest() {
        let (_dir, store) = temp_store();
        fs::create_dir_all(&store.workspaces_dir).unwrap();
        for idx in 0..55 {
            let vault = format!("/tmp/vault-{idx:02}");
            let path = store.workspace_file_path(&vault);
            let snap = WorkspaceLayoutSnapshot {
                version: LAYOUT_SCHEMA_VERSION,
                vault_path: vault,
                updated_at: idx as i64 + 1,
                main_dock: None,
                sidebar_dock: None,
                tree_expanded: Vec::new(),
            };
            persist_json(&path, &snap).unwrap();
        }
        // Trigger prune via one more patch (newest timestamp).
        store
            .patch_workspace(
                "/tmp/vault-newest",
                WorkspaceLayoutPatch {
                    main_dock: Some(json!({ "panels": { "p": {} } })),
                    ..Default::default()
                },
            )
            .unwrap();

        let remaining_json: Vec<String> = fs::read_dir(&store.workspaces_dir)
            .unwrap()
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().and_then(|s| s.to_str()) == Some("json") {
                    fs::read(&p)
                        .ok()
                        .and_then(|b| serde_json::from_slice::<WorkspaceLayoutSnapshot>(&b).ok())
                        .map(|s| s.vault_path)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(remaining_json.len(), MAX_WORKSPACE_SNAPSHOTS);
        assert!(remaining_json.contains(&"/tmp/vault-newest".to_string()));
        assert!(!remaining_json.contains(&"/tmp/vault-00".to_string()));
        assert!(!remaining_json.contains(&"/tmp/vault-05".to_string()));
        assert!(remaining_json.contains(&"/tmp/vault-06".to_string()));
    }
}
