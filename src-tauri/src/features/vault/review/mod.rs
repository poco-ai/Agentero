//! Vault-external local baseline snapshot and change tracker.
//!
//! Tracks text/Markdown/LaTeX/source files in a Vault without requiring `.git`
//! and without writing any metadata inside the Vault (snapshots and state live
//! in `$XDG_DATA_HOME/agentero/vault-review/<vault-key>/`).

#[cfg(feature = "desktop")]
pub mod commands;

use crate::core::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

/// Maximum tracked file size in bytes (1.5 MiB).
pub const MAX_TRACKED_FILE_BYTES: u64 = 1_500_000;
/// Maximum number of recently confirmed entries retained per vault.
pub const MAX_CONFIRMED_HISTORY: usize = 30;
/// Sentinel snapshot ID representing missing or empty file content.
pub const EMPTY_SNAPSHOT_ID: &str = "empty";
/// Event name emitted when a vault's reviewable pending/confirmed state changes.
pub const VAULT_REVIEW_CHANGED_EVENT: &str = "vault:review-changed";

const TRACKED_EXTENSIONS: &[&str] = &[
    "bib", "bst", "cfg", "clo", "cls", "css", "csv", "htm", "html", "ini", "js", "json", "jsx",
    "markdown", "md", "mdx", "org", "py", "qmd", "r", "rmd", "rs", "rst", "scss", "sh", "sql",
    "sty", "tex", "toml", "ts", "tsv", "tsx", "txt", "xml", "yaml", "yml",
];

const SKIPPED_DIRS: &[&str] = &[
    ".agentero",
    ".git",
    ".trash",
    ".obsidian",
    ".venv",
    "__pycache__",
    "dist",
    "node_modules",
    "target",
];

/// Change status matching Git-like semantics (`M`, `A`, `D`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewChangeStatus {
    Modified,
    Added,
    Deleted,
}

impl ReviewChangeStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Modified => "modified",
            Self::Added => "added",
            Self::Deleted => "deleted",
        }
    }
}

/// One unreviewed pending file change relative to the local baseline.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFileChange {
    /// Vault-relative forward-slash path (e.g. `notes/draft.md`).
    pub rel_path: String,
    pub status: ReviewChangeStatus,
    pub added_lines: u32,
    pub removed_lines: u32,
    /// Actual added word/CJK-character delta computed on fine-grained diff spans.
    pub added_words: u32,
    /// Actual removed word/CJK-character delta computed on fine-grained diff spans.
    pub removed_words: u32,
    pub before_snapshot_id: String,
    pub after_snapshot_id: String,
    pub updated_at_ms: i64,
}

/// One recently confirmed (accepted) file change retained for quick inspection.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmedReviewChange {
    pub id: String,
    pub rel_path: String,
    pub status: ReviewChangeStatus,
    pub added_lines: u32,
    pub removed_lines: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_words: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_words: Option<u32>,
    pub before_snapshot_id: String,
    pub after_snapshot_id: String,
    pub confirmed_at_ms: i64,
}

/// Snapshot of a vault's review state (pending + recently confirmed).
#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSummary {
    pub pending: Vec<ReviewFileChange>,
    pub confirmed: Vec<ConfirmedReviewChange>,
}

/// Full text payload for rendering a file's before/after diff.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFileDiff {
    pub rel_path: String,
    pub status: ReviewChangeStatus,
    pub before_text: String,
    pub after_text: String,
    pub before_snapshot_id: String,
    pub after_snapshot_id: String,
    pub added_lines: u32,
    pub removed_lines: u32,
    pub added_words: u32,
    pub removed_words: u32,
    pub is_pending: bool,
}

/// Event payload emitted on `vault:review-changed`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultReviewChangedPayload {
    pub vault_path: String,
    pub pending_count: u32,
    pub touched_paths: Vec<String>,
}

/// ACP tool-call file signal used as a pre-edit baseline fallback during turns.
#[derive(Debug, Clone)]
pub struct AcpFileSignal {
    pub path: String,
    pub old_text: Option<String>,
}

/// Per-file snapshot captured at the start of an Agent turn.
#[derive(Debug, Clone)]
pub struct TurnFileSnapshot {
    pub hash: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub snapshot_id: String,
}

/// One file changed during an Agent turn (turn-local diff).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnChangedFile {
    pub rel_path: String,
    pub status: ReviewChangeStatus,
    pub added_lines: u32,
    pub removed_lines: u32,
    pub added_words: u32,
    pub removed_words: u32,
    pub before_snapshot_id: String,
    pub after_snapshot_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineEntry {
    hash: String,
    size: u64,
    mtime_ms: i64,
    snapshot_id: String,
    updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewStoreState {
    version: u32,
    initialized: bool,
    baselines: BTreeMap<String, BaselineEntry>,
    confirmed: Vec<ConfirmedReviewChange>,
}

impl Default for ReviewStoreState {
    fn default() -> Self {
        Self {
            version: 1,
            initialized: false,
            baselines: BTreeMap::new(),
            confirmed: Vec::new(),
        }
    }
}

static VAULT_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn vault_lock(vault_key: &str) -> Arc<Mutex<()>> {
    let mut map = VAULT_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(vault_key.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mtime_ms_of(modified: std::io::Result<std::time::SystemTime>) -> i64 {
    modified
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn content_hash(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn snapshot_id_for_text(text: &str) -> String {
    if text.is_empty() {
        EMPTY_SNAPSHOT_ID.to_string()
    } else {
        content_hash(text)
    }
}

fn is_valid_snapshot_id(id: &str) -> bool {
    id == EMPTY_SNAPSHOT_ID
        || (id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Normalize a vault-relative path to clean forward-slash form; rejects escapes.
pub fn normalize_rel_path(rel: &str) -> Option<String> {
    let replaced = rel.replace('\\', "/");
    let mut parts = Vec::new();
    for part in replaced.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        parts.push(part);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Resolve an absolute or vault-relative path to a normalized relative path inside `vault_root`.
pub fn rel_path_from_vault(vault_root: &Path, raw: &Path) -> Option<String> {
    let canonical_root = crate::core::fs::canonicalize_best_effort(vault_root);
    let candidate = if raw.is_absolute() {
        crate::core::fs::canonicalize_best_effort(raw)
    } else {
        crate::core::fs::canonicalize_best_effort(&canonical_root.join(raw))
    };
    let rel = candidate
        .strip_prefix(&canonical_root)
        .or_else(|_| raw.strip_prefix(vault_root))
        .ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn is_skipped_dir_name(name: &str) -> bool {
    SKIPPED_DIRS
        .iter()
        .any(|skip| skip.eq_ignore_ascii_case(name))
        || name.starts_with('.')
}

/// True when `rel_path` is a text/writing source file eligible for baseline tracking.
pub fn is_tracked_rel_path(rel_path: &str) -> bool {
    let Some(norm) = normalize_rel_path(rel_path) else {
        return false;
    };
    let parts: Vec<&str> = norm.split('/').collect();
    if parts.is_empty() {
        return false;
    }
    // Check parent directories
    for dir in &parts[..parts.len() - 1] {
        if is_skipped_dir_name(dir) {
            return false;
        }
    }
    let file_name = parts[parts.len() - 1];
    let lower = file_name.to_ascii_lowercase();
    if lower == ".latexmkrc" {
        return true;
    }
    if lower.starts_with('.') {
        return false;
    }
    let Some((_, ext)) = lower.rsplit_once('.') else {
        return false;
    };
    TRACKED_EXTENSIONS.contains(&ext)
}

fn vault_storage_key(vault_root: &Path) -> String {
    let canonical = crate::core::fs::canonicalize_best_effort(vault_root);
    let normalized = canonical.to_string_lossy().replace('\\', "/");
    let digest = hex::encode(Sha256::digest(normalized.as_bytes()));
    let slug: String = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("vault")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(24)
        .collect();
    let prefix = if slug.is_empty() { "vault" } else { &slug };
    format!("{prefix}-{}", &digest[..16])
}

fn review_vault_dir(vault_root: &Path) -> PathBuf {
    agentero_core::paths::agentero_data_dir()
        .join("vault-review")
        .join(vault_storage_key(vault_root))
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join("state.json")
}

fn blob_path(dir: &Path, snapshot_id: &str) -> PathBuf {
    dir.join("blobs").join(format!("{snapshot_id}.txt"))
}

fn load_state(dir: &Path) -> ReviewStoreState {
    let path = state_path(dir);
    let Ok(bytes) = std::fs::read(&path) else {
        return ReviewStoreState::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_state(dir: &Path, state: &ReviewStoreState) -> Result<(), AppError> {
    std::fs::create_dir_all(dir)?;
    agentero_core::fs::json_store_with(
        &state_path(dir),
        state,
        &agentero_core::fs::AtomicOpts::OWNER_ONLY,
    )
}

fn store_blob(dir: &Path, text: &str) -> Result<String, AppError> {
    let id = snapshot_id_for_text(text);
    if id == EMPTY_SNAPSHOT_ID {
        return Ok(id);
    }
    let path = blob_path(dir, &id);
    if path.exists() {
        return Ok(id);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    agentero_core::fs::atomic_write_with(
        &path,
        text.as_bytes(),
        &agentero_core::fs::AtomicOpts::OWNER_ONLY,
    )?;
    Ok(id)
}

fn load_blob(dir: &Path, snapshot_id: &str) -> Result<String, AppError> {
    if snapshot_id == EMPTY_SNAPSHOT_ID {
        return Ok(String::new());
    }
    if !is_valid_snapshot_id(snapshot_id) {
        return Err(AppError::message("invalid snapshot id"));
    }
    let path = blob_path(dir, snapshot_id);
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.into()),
    }
}

fn read_tracked_text(abs_path: &Path) -> Option<(String, u64, i64)> {
    let meta = std::fs::metadata(abs_path).ok()?;
    if !meta.is_file() || meta.len() > MAX_TRACKED_FILE_BYTES {
        return None;
    }
    let bytes = std::fs::read(abs_path).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    Some((text, meta.len(), mtime_ms_of(meta.modified())))
}

struct DiskMeta {
    abs_path: PathBuf,
    size: u64,
    mtime_ms: i64,
}

fn walk_tracked_files(vault_root: &Path) -> BTreeMap<String, DiskMeta> {
    let mut files = BTreeMap::new();
    let canonical_root = crate::core::fs::canonicalize_best_effort(vault_root);
    let walker = WalkDir::new(&canonical_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if entry.file_type().is_dir() {
                return !is_skipped_dir_name(&name);
            }
            true
        });

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(&canonical_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !is_tracked_rel_path(&rel_str) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > MAX_TRACKED_FILE_BYTES {
            continue;
        }
        files.insert(
            rel_str,
            DiskMeta {
                abs_path: entry.into_path(),
                size: meta.len(),
                mtime_ms: mtime_ms_of(meta.modified()),
            },
        );
    }
    files
}

/// Compute `(added_lines, removed_lines)` between `before` and `after`.
pub fn compute_line_stats(before: &str, after: &str) -> (u32, u32) {
    if before == after {
        return (0, 0);
    }
    let a: Vec<&str> = if before.is_empty() {
        Vec::new()
    } else {
        before.lines().collect()
    };
    let b: Vec<&str> = if after.is_empty() {
        Vec::new()
    } else {
        after.lines().collect()
    };
    if a.is_empty() {
        return (b.len() as u32, 0);
    }
    if b.is_empty() {
        return (0, a.len() as u32);
    }

    // Trim shared prefix and suffix first for fast O(1) handling of small edits in large files.
    let mut prefix = 0usize;
    let min_len = a.len().min(b.len());
    while prefix < min_len && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut a_end = a.len();
    let mut b_end = b.len();
    while a_end > prefix && b_end > prefix && a[a_end - 1] == b[b_end - 1] {
        a_end -= 1;
        b_end -= 1;
    }
    let a_mid = &a[prefix..a_end];
    let b_mid = &b[prefix..b_end];
    if a_mid.is_empty() {
        return (b_mid.len() as u32, 0);
    }
    if b_mid.is_empty() {
        return (0, a_mid.len() as u32);
    }

    // Exact LCS DP when bounded; multiset fallback for huge rewrites.
    let lcs = if a_mid.len().saturating_mul(b_mid.len()) <= 400_000 {
        let m = b_mid.len();
        let mut prev = vec![0u32; m + 1];
        let mut curr = vec![0u32; m + 1];
        for &line_a in a_mid {
            curr[0] = 0;
            for (j, &line_b) in b_mid.iter().enumerate() {
                curr[j + 1] = if line_a == line_b {
                    prev[j] + 1
                } else {
                    prev[j + 1].max(curr[j])
                };
            }
            std::mem::swap(&mut prev, &mut curr);
        }
        prev[m] as usize
    } else {
        let mut counts: HashMap<&str, usize> = HashMap::with_capacity(a_mid.len());
        for &line in a_mid {
            *counts.entry(line).or_insert(0) += 1;
        }
        let mut common = 0usize;
        for &line in b_mid {
            if let Some(count) = counts.get_mut(line) {
                if *count > 0 {
                    *count -= 1;
                    common += 1;
                }
            }
        }
        common
    };

    let added = b_mid.len().saturating_sub(lcs) as u32;
    let removed = a_mid.len().saturating_sub(lcs) as u32;
    (added, removed)
}

fn is_han(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2CEB0..=0x2EBEF
            | 0x2F800..=0x2FA1F
            | 0x30000..=0x323AF
            | 0x3005
            | 0x3007
            | 0x3021..=0x3029
            | 0x3038..=0x303B
    )
}

/// Tokenize text into word units matching Agentero's `src/lib/markdown/stats.ts`:
/// - Each Han (CJK) character counts as 1 token.
/// - Each contiguous run of non-Han alphanumeric characters counts as 1 token,
///   even when touching Han characters without whitespace (e.g. `使用Python编程` = 5).
/// - Punctuation, Markdown syntax symbols, and whitespace are excluded.
pub fn tokenize_words(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut run_start: Option<usize> = None;

    for (idx, ch) in text.char_indices() {
        if is_han(ch) {
            if let Some(start) = run_start.take() {
                tokens.push(&text[start..idx]);
            }
            tokens.push(&text[idx..idx + ch.len_utf8()]);
        } else if ch.is_alphanumeric() {
            if run_start.is_none() {
                run_start = Some(idx);
            }
        } else if let Some(start) = run_start.take() {
            tokens.push(&text[start..idx]);
        }
    }
    if let Some(start) = run_start {
        tokens.push(&text[start..]);
    }
    tokens
}

fn lcs_len_bounded(a: &[&str], b: &[&str]) -> usize {
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    if a.len().saturating_mul(b.len()) <= 400_000 {
        let m = b.len();
        let mut prev = vec![0u32; m + 1];
        let mut curr = vec![0u32; m + 1];
        for &item_a in a {
            curr[0] = 0;
            for (j, &item_b) in b.iter().enumerate() {
                curr[j + 1] = if item_a == item_b {
                    prev[j] + 1
                } else {
                    prev[j + 1].max(curr[j])
                };
            }
            std::mem::swap(&mut prev, &mut curr);
        }
        prev[m] as usize
    } else {
        let mut counts: HashMap<&str, usize> = HashMap::with_capacity(a.len());
        for &item in a {
            *counts.entry(item).or_insert(0) += 1;
        }
        let mut common = 0usize;
        for &item in b {
            if let Some(count) = counts.get_mut(item) {
                if *count > 0 {
                    *count -= 1;
                    common += 1;
                }
            }
        }
        common
    }
}

fn diff_token_counts(old_tokens: &[&str], new_tokens: &[&str]) -> (u32, u32) {
    let mut prefix = 0usize;
    let min_len = old_tokens.len().min(new_tokens.len());
    while prefix < min_len && old_tokens[prefix] == new_tokens[prefix] {
        prefix += 1;
    }
    let mut old_end = old_tokens.len();
    let mut new_end = new_tokens.len();
    while old_end > prefix && new_end > prefix && old_tokens[old_end - 1] == new_tokens[new_end - 1]
    {
        old_end -= 1;
        new_end -= 1;
    }
    let old_mid = &old_tokens[prefix..old_end];
    let new_mid = &new_tokens[prefix..new_end];
    if old_mid.is_empty() {
        return (new_mid.len() as u32, 0);
    }
    if new_mid.is_empty() {
        return (0, old_mid.len() as u32);
    }
    let lcs = lcs_len_bounded(old_mid, new_mid);
    (
        new_mid.len().saturating_sub(lcs) as u32,
        old_mid.len().saturating_sub(lcs) as u32,
    )
}

fn diff_line_blocks<'a>(a: &[&'a str], b: &[&'a str]) -> Vec<(Vec<&'a str>, Vec<&'a str>)> {
    if a.is_empty() && b.is_empty() {
        return Vec::new();
    }
    if a.is_empty() || b.is_empty() || a.len().saturating_mul(b.len()) > 400_000 {
        return vec![(a.to_vec(), b.to_vec())];
    }

    let n = a.len();
    let m = b.len();
    let cols = m + 1;
    let mut dp = vec![0u32; (n + 1) * cols];
    for i in (0..n).rev() {
        let row = i * cols;
        let next_row = (i + 1) * cols;
        for j in (0..m).rev() {
            dp[row + j] = if a[i] == b[j] {
                dp[next_row + j + 1] + 1
            } else {
                dp[next_row + j].max(dp[row + j + 1])
            };
        }
    }

    let mut blocks = Vec::new();
    let mut del_buf: Vec<&'a str> = Vec::new();
    let mut ins_buf: Vec<&'a str> = Vec::new();
    let mut i = 0usize;
    let mut j = 0usize;
    while i < n && j < m {
        if a[i] == b[j] {
            if !del_buf.is_empty() || !ins_buf.is_empty() {
                blocks.push((std::mem::take(&mut del_buf), std::mem::take(&mut ins_buf)));
            }
            i += 1;
            j += 1;
        } else if dp[(i + 1) * cols + j] >= dp[i * cols + j + 1] {
            del_buf.push(a[i]);
            i += 1;
        } else {
            ins_buf.push(b[j]);
            j += 1;
        }
    }
    while i < n {
        del_buf.push(a[i]);
        i += 1;
    }
    while j < m {
        ins_buf.push(b[j]);
        j += 1;
    }
    if !del_buf.is_empty() || !ins_buf.is_empty() {
        blocks.push((del_buf, ins_buf));
    }
    blocks
}

/// Compute fine-grained `(added_words, removed_words)` between `before` and `after`.
///
/// Aligns unchanged lines first, then diffs word tokens (each Han character = 1,
/// each non-Han alphanumeric run = 1, matching `src/lib/markdown/stats.ts`) inside
/// each contiguous changed block so editing a single word in a long paragraph
/// reports only the inserted/deleted words rather than line counts or whole paragraphs.
pub fn compute_text_change_stats(before: &str, after: &str) -> (u32, u32) {
    if before == after {
        return (0, 0);
    }
    if before.is_empty() {
        return (tokenize_words(after).len() as u32, 0);
    }
    if after.is_empty() {
        return (0, tokenize_words(before).len() as u32);
    }

    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();

    let mut prefix = 0usize;
    let min_len = a.len().min(b.len());
    while prefix < min_len && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut a_end = a.len();
    let mut b_end = b.len();
    while a_end > prefix && b_end > prefix && a[a_end - 1] == b[b_end - 1] {
        a_end -= 1;
        b_end -= 1;
    }
    let a_mid = &a[prefix..a_end];
    let b_mid = &b[prefix..b_end];

    let mut total_added = 0u32;
    let mut total_removed = 0u32;
    for (del_lines, ins_lines) in diff_line_blocks(a_mid, b_mid) {
        let mut old_tokens: Vec<&str> = Vec::new();
        for line in del_lines {
            old_tokens.extend(tokenize_words(line));
        }
        let mut new_tokens: Vec<&str> = Vec::new();
        for line in ins_lines {
            new_tokens.extend(tokenize_words(line));
        }
        let (added, removed) = diff_token_counts(&old_tokens, &new_tokens);
        total_added = total_added.saturating_add(added);
        total_removed = total_removed.saturating_add(removed);
    }
    (total_added, total_removed)
}

fn ensure_initialized_locked(
    vault_root: &Path,
    dir: &Path,
    state: &mut ReviewStoreState,
) -> Result<(), AppError> {
    if state.initialized {
        return Ok(());
    }
    let now = now_ms();
    let files = walk_tracked_files(vault_root);
    for (rel, meta) in files {
        let Some((text, size, mtime_ms)) = read_tracked_text(&meta.abs_path) else {
            continue;
        };
        let hash = content_hash(&text);
        let snapshot_id = store_blob(dir, &text)?;
        state.baselines.insert(
            rel,
            BaselineEntry {
                hash,
                size,
                mtime_ms,
                snapshot_id,
                updated_at_ms: now,
            },
        );
    }
    state.initialized = true;
    save_state(dir, state)?;
    Ok(())
}

fn compute_pending_locked(
    vault_root: &Path,
    dir: &Path,
    state: &ReviewStoreState,
) -> Result<Vec<ReviewFileChange>, AppError> {
    let disk_files = walk_tracked_files(vault_root);
    let mut pending = Vec::new();
    let mut seen = HashSet::with_capacity(disk_files.len());

    for (rel, meta) in &disk_files {
        seen.insert(rel.as_str());
        if let Some(base) = state.baselines.get(rel) {
            // Fast path: unchanged size and mtime (when mtime is recorded).
            if base.mtime_ms > 0 && base.size == meta.size && base.mtime_ms == meta.mtime_ms {
                continue;
            }
            let Some((text, _, mtime_ms)) = read_tracked_text(&meta.abs_path) else {
                continue;
            };
            let current_hash = content_hash(&text);
            if current_hash == base.hash {
                continue;
            }
            let before_text = load_blob(dir, &base.snapshot_id)?;
            let (added_lines, removed_lines) = compute_line_stats(&before_text, &text);
            let (added_words, removed_words) = compute_text_change_stats(&before_text, &text);
            let after_snapshot_id = snapshot_id_for_text(&text);
            pending.push(ReviewFileChange {
                rel_path: rel.clone(),
                status: ReviewChangeStatus::Modified,
                added_lines,
                removed_lines,
                added_words,
                removed_words,
                before_snapshot_id: base.snapshot_id.clone(),
                after_snapshot_id,
                updated_at_ms: mtime_ms,
            });
        } else {
            let Some((text, _, mtime_ms)) = read_tracked_text(&meta.abs_path) else {
                continue;
            };
            let (added_lines, removed_lines) = compute_line_stats("", &text);
            let (added_words, removed_words) = compute_text_change_stats("", &text);
            let after_snapshot_id = snapshot_id_for_text(&text);
            pending.push(ReviewFileChange {
                rel_path: rel.clone(),
                status: ReviewChangeStatus::Added,
                added_lines,
                removed_lines,
                added_words,
                removed_words,
                before_snapshot_id: EMPTY_SNAPSHOT_ID.to_string(),
                after_snapshot_id,
                updated_at_ms: mtime_ms,
            });
        }
    }

    for (rel, base) in &state.baselines {
        if seen.contains(rel.as_str()) {
            continue;
        }
        let abs = vault_root.join(rel);
        if abs.exists() {
            // Might exceed size cap or became binary; skip rather than reporting deleted.
            continue;
        }
        let before_text = load_blob(dir, &base.snapshot_id)?;
        let (added_lines, removed_lines) = compute_line_stats(&before_text, "");
        let (added_words, removed_words) = compute_text_change_stats(&before_text, "");
        pending.push(ReviewFileChange {
            rel_path: rel.clone(),
            status: ReviewChangeStatus::Deleted,
            added_lines,
            removed_lines,
            added_words,
            removed_words,
            before_snapshot_id: base.snapshot_id.clone(),
            after_snapshot_id: EMPTY_SNAPSHOT_ID.to_string(),
            updated_at_ms: base.updated_at_ms,
        });
    }

    pending.sort_by(|a, b| {
        b.updated_at_ms
            .cmp(&a.updated_at_ms)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    Ok(pending)
}

/// Initialize the vault's baseline cache if needed and return the current review summary.
pub fn init_or_sync_vault(vault_root: &Path) -> Result<ReviewSummary, AppError> {
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;
    let pending = compute_pending_locked(vault_root, &dir, &state)?;
    Ok(ReviewSummary {
        pending,
        confirmed: state.confirmed,
    })
}

/// Refresh pending changes and recently confirmed entries for a vault.
pub fn list_changes(vault_root: &Path) -> Result<ReviewSummary, AppError> {
    init_or_sync_vault(vault_root)
}

/// Read the full before/after diff payload for a file (either live vs baseline,
/// or between two explicit snapshot IDs for turn cards / confirmed history).
pub fn get_file_diff(
    vault_root: &Path,
    rel_path: &str,
    before_snapshot_id: Option<&str>,
    after_snapshot_id: Option<&str>,
) -> Result<ReviewFileDiff, AppError> {
    let norm =
        normalize_rel_path(rel_path).ok_or_else(|| AppError::message("invalid relative path"))?;
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    let abs = vault_root.join(&norm);
    let disk_text = read_tracked_text(&abs).map(|(t, _, _)| t);
    let baseline = state.baselines.get(&norm);

    let is_pending = match (baseline, disk_text.as_deref()) {
        (Some(base), Some(disk)) => content_hash(disk) != base.hash,
        (None, Some(_)) => is_tracked_rel_path(&norm),
        (Some(_), None) => !abs.exists(),
        (None, None) => false,
    };

    if let (Some(before_id), Some(after_id)) = (before_snapshot_id, after_snapshot_id) {
        let before_text = load_blob(&dir, before_id)?;
        let after_text = if after_id == EMPTY_SNAPSHOT_ID {
            String::new()
        } else {
            let loaded = load_blob(&dir, after_id)?;
            if loaded.is_empty() {
                disk_text
                    .as_deref()
                    .filter(|t| snapshot_id_for_text(t) == after_id)
                    .unwrap_or("")
                    .to_string()
            } else {
                loaded
            }
        };
        let status = if before_id == EMPTY_SNAPSHOT_ID && after_id != EMPTY_SNAPSHOT_ID {
            ReviewChangeStatus::Added
        } else if before_id != EMPTY_SNAPSHOT_ID && after_id == EMPTY_SNAPSHOT_ID {
            ReviewChangeStatus::Deleted
        } else {
            ReviewChangeStatus::Modified
        };
        let (added_lines, removed_lines) = compute_line_stats(&before_text, &after_text);
        let (added_words, removed_words) = compute_text_change_stats(&before_text, &after_text);
        return Ok(ReviewFileDiff {
            rel_path: norm,
            status,
            before_text,
            after_text,
            before_snapshot_id: before_id.to_string(),
            after_snapshot_id: after_id.to_string(),
            added_lines,
            removed_lines,
            added_words,
            removed_words,
            is_pending,
        });
    }

    let (status, before_id, before_text, after_id, after_text) = match (baseline, disk_text) {
        (Some(base), Some(disk)) => {
            let before = load_blob(&dir, &base.snapshot_id)?;
            let after_id = snapshot_id_for_text(&disk);
            (
                ReviewChangeStatus::Modified,
                base.snapshot_id.clone(),
                before,
                after_id,
                disk,
            )
        }
        (None, Some(disk)) => {
            let after_id = snapshot_id_for_text(&disk);
            (
                ReviewChangeStatus::Added,
                EMPTY_SNAPSHOT_ID.to_string(),
                String::new(),
                after_id,
                disk,
            )
        }
        (Some(base), None) => {
            let before = load_blob(&dir, &base.snapshot_id)?;
            (
                ReviewChangeStatus::Deleted,
                base.snapshot_id.clone(),
                before,
                EMPTY_SNAPSHOT_ID.to_string(),
                String::new(),
            )
        }
        (None, None) => (
            ReviewChangeStatus::Modified,
            EMPTY_SNAPSHOT_ID.to_string(),
            String::new(),
            EMPTY_SNAPSHOT_ID.to_string(),
            String::new(),
        ),
    };

    let (added_lines, removed_lines) = compute_line_stats(&before_text, &after_text);
    let (added_words, removed_words) = compute_text_change_stats(&before_text, &after_text);
    Ok(ReviewFileDiff {
        rel_path: norm,
        status,
        before_text,
        after_text,
        before_snapshot_id: before_id,
        after_snapshot_id: after_id,
        added_lines,
        removed_lines,
        added_words,
        removed_words,
        is_pending,
    })
}

/// Accept (confirm) pending changes for specific relative paths or all pending files.
pub fn accept_changes(
    vault_root: &Path,
    rel_paths: &[String],
    accept_all: bool,
) -> Result<(ReviewSummary, Vec<String>), AppError> {
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    let pending_now = compute_pending_locked(vault_root, &dir, &state)?;
    let target_set: HashSet<String> = if accept_all {
        pending_now.iter().map(|c| c.rel_path.clone()).collect()
    } else {
        rel_paths
            .iter()
            .filter_map(|p| normalize_rel_path(p))
            .collect()
    };

    let now = now_ms();
    let mut touched = Vec::new();
    for item in pending_now {
        if !target_set.contains(&item.rel_path) {
            continue;
        }
        let abs = vault_root.join(&item.rel_path);
        match item.status {
            ReviewChangeStatus::Deleted => {
                state.baselines.remove(&item.rel_path);
                state.confirmed.insert(
                    0,
                    ConfirmedReviewChange {
                        id: uuid::Uuid::new_v4().to_string(),
                        rel_path: item.rel_path.clone(),
                        status: item.status,
                        added_lines: item.added_lines,
                        removed_lines: item.removed_lines,
                        added_words: Some(item.added_words),
                        removed_words: Some(item.removed_words),
                        before_snapshot_id: item.before_snapshot_id,
                        after_snapshot_id: EMPTY_SNAPSHOT_ID.to_string(),
                        confirmed_at_ms: now,
                    },
                );
                touched.push(item.rel_path);
            }
            ReviewChangeStatus::Modified | ReviewChangeStatus::Added => {
                if let Some((text, size, mtime_ms)) = read_tracked_text(&abs) {
                    let hash = content_hash(&text);
                    let after_snapshot_id = store_blob(&dir, &text)?;
                    state.baselines.insert(
                        item.rel_path.clone(),
                        BaselineEntry {
                            hash,
                            size,
                            mtime_ms,
                            snapshot_id: after_snapshot_id.clone(),
                            updated_at_ms: now,
                        },
                    );
                    state.confirmed.insert(
                        0,
                        ConfirmedReviewChange {
                            id: uuid::Uuid::new_v4().to_string(),
                            rel_path: item.rel_path.clone(),
                            status: item.status,
                            added_lines: item.added_lines,
                            removed_lines: item.removed_lines,
                            added_words: Some(item.added_words),
                            removed_words: Some(item.removed_words),
                            before_snapshot_id: item.before_snapshot_id,
                            after_snapshot_id,
                            confirmed_at_ms: now,
                        },
                    );
                    touched.push(item.rel_path);
                }
            }
        }
    }

    if state.confirmed.len() > MAX_CONFIRMED_HISTORY {
        state.confirmed.truncate(MAX_CONFIRMED_HISTORY);
    }
    if !touched.is_empty() {
        save_state(&dir, &state)?;
    }

    let pending = compute_pending_locked(vault_root, &dir, &state)?;
    Ok((
        ReviewSummary {
            pending,
            confirmed: state.confirmed,
        },
        touched,
    ))
}

/// Update a single file's baseline directly (used for per-hunk Accept).
pub fn set_file_baseline(
    vault_root: &Path,
    rel_path: &str,
    baseline_text: &str,
) -> Result<ReviewSummary, AppError> {
    let norm =
        normalize_rel_path(rel_path).ok_or_else(|| AppError::message("invalid relative path"))?;
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    let now = now_ms();
    let prev_snapshot_id = state
        .baselines
        .get(&norm)
        .map(|b| b.snapshot_id.clone())
        .unwrap_or_else(|| EMPTY_SNAPSHOT_ID.to_string());
    let hash = content_hash(baseline_text);
    let snapshot_id = store_blob(&dir, baseline_text)?;
    let abs = vault_root.join(&norm);
    let disk = read_tracked_text(&abs);

    // If the new baseline now matches disk, record a confirmed entry and cache mtime/size.
    let (size, mtime_ms) = match &disk {
        Some((disk_text, s, m)) if content_hash(disk_text) == hash => {
            if prev_snapshot_id != snapshot_id {
                let prev_text = load_blob(&dir, &prev_snapshot_id)?;
                let (added_lines, removed_lines) = compute_line_stats(&prev_text, disk_text);
                let (added_words, removed_words) = compute_text_change_stats(&prev_text, disk_text);
                state.confirmed.insert(
                    0,
                    ConfirmedReviewChange {
                        id: uuid::Uuid::new_v4().to_string(),
                        rel_path: norm.clone(),
                        status: if prev_snapshot_id == EMPTY_SNAPSHOT_ID {
                            ReviewChangeStatus::Added
                        } else {
                            ReviewChangeStatus::Modified
                        },
                        added_lines,
                        removed_lines,
                        added_words: Some(added_words),
                        removed_words: Some(removed_words),
                        before_snapshot_id: prev_snapshot_id,
                        after_snapshot_id: snapshot_id.clone(),
                        confirmed_at_ms: now,
                    },
                );
                if state.confirmed.len() > MAX_CONFIRMED_HISTORY {
                    state.confirmed.truncate(MAX_CONFIRMED_HISTORY);
                }
            }
            (*s, *m)
        }
        _ => (baseline_text.len() as u64, 0),
    };

    state.baselines.insert(
        norm,
        BaselineEntry {
            hash,
            size,
            mtime_ms,
            snapshot_id,
            updated_at_ms: now,
        },
    );
    save_state(&dir, &state)?;

    let pending = compute_pending_locked(vault_root, &dir, &state)?;
    Ok(ReviewSummary {
        pending,
        confirmed: state.confirmed,
    })
}

/// Advance the baseline on a user editor save when the file has no unreviewed
/// external/agent diff. Returns `true` when the baseline was advanced.
pub fn note_user_save(
    vault_root: &Path,
    abs_path: &Path,
    content: &str,
    previous_saved: Option<&str>,
) -> Result<bool, AppError> {
    let Some(rel) = rel_path_from_vault(vault_root, abs_path) else {
        return Ok(false);
    };
    if !is_tracked_rel_path(&rel) || content.len() as u64 > MAX_TRACKED_FILE_BYTES {
        return Ok(false);
    }
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    // Check if the file already had an unreviewed diff before this user save.
    if let Some(base) = state.baselines.get(&rel) {
        let had_unreviewed_diff = match previous_saved {
            Some(prev) => content_hash(prev) != base.hash,
            None => false,
        };
        if had_unreviewed_diff {
            return Ok(false);
        }
    }

    let hash = content_hash(content);
    let snapshot_id = store_blob(&dir, content)?;
    let (size, mtime_ms) = std::fs::metadata(abs_path)
        .map(|m| (m.len(), mtime_ms_of(m.modified())))
        .unwrap_or((content.len() as u64, 0));
    state.baselines.insert(
        rel,
        BaselineEntry {
            hash,
            size,
            mtime_ms,
            snapshot_id,
            updated_at_ms: now_ms(),
        },
    );
    save_state(&dir, &state)?;
    Ok(true)
}

/// Record a fallback pre-edit baseline from an ACP `ToolCall` / `ToolCallUpdate`
/// (`ToolCallContent::Diff` `old_text` or `locations`) when no baseline exists yet.
pub fn record_acp_pre_edit_baseline(
    vault_root: &Path,
    raw_path: &str,
    old_text: Option<&str>,
) -> Result<Option<String>, AppError> {
    let Some(rel) = rel_path_from_vault(vault_root, Path::new(raw_path)) else {
        return Ok(None);
    };
    if !is_tracked_rel_path(&rel) {
        return Ok(None);
    }
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    if !state.baselines.contains_key(&rel) {
        if let Some(old) = old_text {
            if !old.is_empty() && old.len() as u64 <= MAX_TRACKED_FILE_BYTES {
                let hash = content_hash(old);
                let snapshot_id = store_blob(&dir, old)?;
                state.baselines.insert(
                    rel.clone(),
                    BaselineEntry {
                        hash,
                        size: old.len() as u64,
                        mtime_ms: 0,
                        snapshot_id,
                        updated_at_ms: now_ms(),
                    },
                );
                save_state(&dir, &state)?;
            }
        }
    }
    Ok(Some(rel))
}

/// Read a stored snapshot blob by ID (for safe frontend revert/undo).
pub fn read_snapshot(vault_root: &Path, snapshot_id: &str) -> Result<String, AppError> {
    let dir = review_vault_dir(vault_root);
    load_blob(&dir, snapshot_id)
}

/// Capture the current tracked vault files right before an Agent turn begins.
pub fn capture_turn_start(
    vault_root: &Path,
) -> Result<HashMap<String, TurnFileSnapshot>, AppError> {
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    let disk_files = walk_tracked_files(vault_root);
    let mut snap = HashMap::with_capacity(disk_files.len());
    for (rel, meta) in disk_files {
        // Fast path: reuse baseline snapshot when disk mtime+size matches.
        if let Some(base) = state.baselines.get(&rel) {
            if base.mtime_ms > 0 && base.size == meta.size && base.mtime_ms == meta.mtime_ms {
                snap.insert(
                    rel,
                    TurnFileSnapshot {
                        hash: base.hash.clone(),
                        size: base.size,
                        mtime_ms: base.mtime_ms,
                        snapshot_id: base.snapshot_id.clone(),
                    },
                );
                continue;
            }
        }
        let Some((text, size, mtime_ms)) = read_tracked_text(&meta.abs_path) else {
            continue;
        };
        let hash = content_hash(&text);
        let snapshot_id = store_blob(&dir, &text)?;
        snap.insert(
            rel,
            TurnFileSnapshot {
                hash,
                size,
                mtime_ms,
                snapshot_id,
            },
        );
    }
    Ok(snap)
}

/// Compute all vault files added, modified, or deleted during one Agent turn,
/// combining turn start/end disk diff with ACP tool signals (catching both ACP
/// edit tools and shell/script writes). Persists before/after blobs so turn cards
/// remain inspectable after later turns or confirmations.
pub fn finalize_turn_changes(
    vault_root: &Path,
    before_map: &HashMap<String, TurnFileSnapshot>,
    acp_signals: &[AcpFileSignal],
) -> Result<Vec<TurnChangedFile>, AppError> {
    let key = vault_storage_key(vault_root);
    let lock = vault_lock(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let dir = review_vault_dir(vault_root);
    let mut state = load_state(&dir);
    ensure_initialized_locked(vault_root, &dir, &mut state)?;

    // Apply any ACP `old_text` fallback baselines for files not previously in baselines.
    let mut acp_old_by_rel: HashMap<String, String> = HashMap::new();
    let mut state_dirty = false;
    for sig in acp_signals {
        let Some(rel) = rel_path_from_vault(vault_root, Path::new(&sig.path)) else {
            continue;
        };
        if !is_tracked_rel_path(&rel) {
            continue;
        }
        if let Some(old) = &sig.old_text {
            acp_old_by_rel
                .entry(rel.clone())
                .or_insert_with(|| old.clone());
            if !state.baselines.contains_key(&rel)
                && !old.is_empty()
                && old.len() as u64 <= MAX_TRACKED_FILE_BYTES
            {
                let hash = content_hash(old);
                let snapshot_id = store_blob(&dir, old)?;
                state.baselines.insert(
                    rel,
                    BaselineEntry {
                        hash,
                        size: old.len() as u64,
                        mtime_ms: 0,
                        snapshot_id,
                        updated_at_ms: now_ms(),
                    },
                );
                state_dirty = true;
            }
        }
    }
    if state_dirty {
        save_state(&dir, &state)?;
    }

    let disk_after = walk_tracked_files(vault_root);
    let mut changed = Vec::new();
    let mut seen = HashSet::with_capacity(disk_after.len());

    for (rel, meta) in &disk_after {
        seen.insert(rel.as_str());
        if let Some(before) = before_map.get(rel) {
            if before.mtime_ms > 0 && before.size == meta.size && before.mtime_ms == meta.mtime_ms {
                continue;
            }
            let Some((after_text, _, _)) = read_tracked_text(&meta.abs_path) else {
                continue;
            };
            let after_hash = content_hash(&after_text);
            if after_hash == before.hash {
                continue;
            }
            let before_text = load_blob(&dir, &before.snapshot_id)?;
            let after_snapshot_id = store_blob(&dir, &after_text)?;
            let (added_lines, removed_lines) = compute_line_stats(&before_text, &after_text);
            let (added_words, removed_words) = compute_text_change_stats(&before_text, &after_text);
            changed.push(TurnChangedFile {
                rel_path: rel.clone(),
                status: ReviewChangeStatus::Modified,
                added_lines,
                removed_lines,
                added_words,
                removed_words,
                before_snapshot_id: before.snapshot_id.clone(),
                after_snapshot_id,
            });
        } else {
            let Some((after_text, _, _)) = read_tracked_text(&meta.abs_path) else {
                continue;
            };
            let after_snapshot_id = store_blob(&dir, &after_text)?;
            if let Some(old_text) = acp_old_by_rel.get(rel).filter(|s| !s.is_empty()) {
                let before_snapshot_id = store_blob(&dir, old_text)?;
                let (added_lines, removed_lines) = compute_line_stats(old_text, &after_text);
                let (added_words, removed_words) = compute_text_change_stats(old_text, &after_text);
                changed.push(TurnChangedFile {
                    rel_path: rel.clone(),
                    status: ReviewChangeStatus::Modified,
                    added_lines,
                    removed_lines,
                    added_words,
                    removed_words,
                    before_snapshot_id,
                    after_snapshot_id,
                });
            } else {
                let (added_lines, removed_lines) = compute_line_stats("", &after_text);
                let (added_words, removed_words) = compute_text_change_stats("", &after_text);
                changed.push(TurnChangedFile {
                    rel_path: rel.clone(),
                    status: ReviewChangeStatus::Added,
                    added_lines,
                    removed_lines,
                    added_words,
                    removed_words,
                    before_snapshot_id: EMPTY_SNAPSHOT_ID.to_string(),
                    after_snapshot_id,
                });
            }
        }
    }

    for (rel, before) in before_map {
        if seen.contains(rel.as_str()) {
            continue;
        }
        if vault_root.join(rel).exists() {
            continue;
        }
        let before_text = load_blob(&dir, &before.snapshot_id)?;
        let (added_lines, removed_lines) = compute_line_stats(&before_text, "");
        let (added_words, removed_words) = compute_text_change_stats(&before_text, "");
        changed.push(TurnChangedFile {
            rel_path: rel.clone(),
            status: ReviewChangeStatus::Deleted,
            added_lines,
            removed_lines,
            added_words,
            removed_words,
            before_snapshot_id: before.snapshot_id.clone(),
            after_snapshot_id: EMPTY_SNAPSHOT_ID.to_string(),
        });
    }

    changed.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_vault() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp vault dir")
    }

    #[test]
    fn tracked_filter_accepts_writing_and_skips_internal_and_binaries() {
        assert!(is_tracked_rel_path("notes/paper.md"));
        assert!(is_tracked_rel_path("thesis/main.tex"));
        assert!(is_tracked_rel_path("thesis/refs.bib"));
        assert!(is_tracked_rel_path("thesis/.latexmkrc"));
        assert!(is_tracked_rel_path("config.json"));
        assert!(!is_tracked_rel_path(".agentero/catalog.sqlite"));
        assert!(!is_tracked_rel_path(".git/config"));
        assert!(!is_tracked_rel_path("papers/a/paper.pdf"));
        assert!(!is_tracked_rel_path("notes/.hidden.md"));
        assert!(!is_tracked_rel_path("../escape.md"));
    }

    #[test]
    fn detects_modified_added_deleted_and_accepts_to_confirmed_history() {
        let vault = temp_vault();
        std::fs::create_dir_all(vault.path().join("notes")).unwrap();
        let note = vault.path().join("notes/draft.md");
        let old_note = vault.path().join("notes/remove-me.md");
        std::fs::write(&note, "第一句。\n第二句。\n").unwrap();
        std::fs::write(&old_note, "将被删除\n").unwrap();

        let initial = init_or_sync_vault(vault.path()).unwrap();
        assert!(initial.pending.is_empty());
        assert!(initial.confirmed.is_empty());

        // External / Agent edits: modify one, add one, delete one.
        std::fs::write(&note, "第一句。\n第二句修改版。\n新增第三句。\n").unwrap();
        let added = vault.path().join("notes/new.md");
        std::fs::write(&added, "新笔记\n第二行\n").unwrap();
        std::fs::remove_file(&old_note).unwrap();

        let summary = list_changes(vault.path()).unwrap();
        assert_eq!(summary.pending.len(), 3);
        let by_path: HashMap<_, _> = summary
            .pending
            .iter()
            .map(|c| (c.rel_path.as_str(), c))
            .collect();
        assert_eq!(
            by_path["notes/draft.md"].status,
            ReviewChangeStatus::Modified
        );
        assert_eq!(by_path["notes/draft.md"].added_lines, 2);
        assert_eq!(by_path["notes/draft.md"].removed_lines, 1);
        assert_eq!(by_path["notes/new.md"].status, ReviewChangeStatus::Added);
        assert_eq!(by_path["notes/new.md"].added_lines, 2);
        assert_eq!(
            by_path["notes/remove-me.md"].status,
            ReviewChangeStatus::Deleted
        );
        assert_eq!(by_path["notes/remove-me.md"].removed_lines, 1);

        // Diff payload returns exact before & after content.
        let diff = get_file_diff(vault.path(), "notes/draft.md", None, None).unwrap();
        assert_eq!(diff.before_text, "第一句。\n第二句。\n");
        assert_eq!(diff.after_text, "第一句。\n第二句修改版。\n新增第三句。\n");
        assert!(diff.is_pending);

        // Accept one file -> moves to confirmed, leaves 2 pending.
        let (after_one, touched) =
            accept_changes(vault.path(), &["notes/draft.md".to_string()], false).unwrap();
        assert_eq!(touched, vec!["notes/draft.md"]);
        assert_eq!(after_one.pending.len(), 2);
        assert_eq!(after_one.confirmed.len(), 1);
        assert_eq!(after_one.confirmed[0].rel_path, "notes/draft.md");

        // Historical diff for confirmed entry still works via snapshot IDs.
        let confirmed = &after_one.confirmed[0];
        let hist_diff = get_file_diff(
            vault.path(),
            &confirmed.rel_path,
            Some(&confirmed.before_snapshot_id),
            Some(&confirmed.after_snapshot_id),
        )
        .unwrap();
        assert_eq!(hist_diff.before_text, "第一句。\n第二句。\n");
        assert_eq!(
            hist_diff.after_text,
            "第一句。\n第二句修改版。\n新增第三句。\n"
        );
        assert!(!hist_diff.is_pending);

        // Accept all remaining.
        let (after_all, touched_all) = accept_changes(vault.path(), &[], true).unwrap();
        assert_eq!(touched_all.len(), 2);
        assert!(after_all.pending.is_empty());
        assert_eq!(after_all.confirmed.len(), 3);
    }

    #[test]
    fn user_save_advances_baseline_only_when_no_unreviewed_diff() {
        let vault = temp_vault();
        let note = vault.path().join("paper.md");
        std::fs::write(&note, "v1\n").unwrap();
        init_or_sync_vault(vault.path()).unwrap();

        // Clean user save: advances baseline so no pending diff appears.
        std::fs::write(&note, "v2-user\n").unwrap();
        assert!(note_user_save(vault.path(), &note, "v2-user\n", Some("v1\n")).unwrap());
        assert!(list_changes(vault.path()).unwrap().pending.is_empty());

        // Agent modifies file externally (v2-user -> v3-agent).
        std::fs::write(&note, "v3-agent\n").unwrap();
        assert_eq!(list_changes(vault.path()).unwrap().pending.len(), 1);

        // User edits on top of agent's version (previous_saved = v3-agent != baseline v2-user):
        // baseline MUST stay at v2-user until user explicitly accepts.
        std::fs::write(&note, "v4-user-tweak\n").unwrap();
        assert!(
            !note_user_save(vault.path(), &note, "v4-user-tweak\n", Some("v3-agent\n")).unwrap()
        );
        let diff = get_file_diff(vault.path(), "paper.md", None, None).unwrap();
        assert_eq!(diff.before_text, "v2-user\n");
        assert_eq!(diff.after_text, "v4-user-tweak\n");
    }

    #[test]
    fn set_file_baseline_supports_partial_hunk_accept() {
        let vault = temp_vault();
        let note = vault.path().join("doc.md");
        std::fs::write(&note, "a\nb\nc\n").unwrap();
        init_or_sync_vault(vault.path()).unwrap();

        std::fs::write(&note, "a1\nb\nc1\n").unwrap();
        // Partially accept first hunk only ("a" -> "a1"), leaving "c" -> "c1" pending.
        let partial = set_file_baseline(vault.path(), "doc.md", "a1\nb\nc\n").unwrap();
        assert_eq!(partial.pending.len(), 1);
        let diff = get_file_diff(vault.path(), "doc.md", None, None).unwrap();
        assert_eq!(diff.before_text, "a1\nb\nc\n");
        assert_eq!(diff.after_text, "a1\nb\nc1\n");

        // Accepting final hunk makes it clean and adds to confirmed history.
        let done = set_file_baseline(vault.path(), "doc.md", "a1\nb\nc1\n").unwrap();
        assert!(done.pending.is_empty());
        assert_eq!(done.confirmed.len(), 1);
    }

    #[test]
    fn turn_capture_catches_shell_edits_and_acp_fallback_baselines() {
        let vault = temp_vault();
        let existing = vault.path().join("intro.md");
        std::fs::write(&existing, "Hello world\n").unwrap();

        let before = capture_turn_start(vault.path()).unwrap();
        // Simulate shell script editing intro.md + creating results.md
        std::fs::write(&existing, "Hello world\nAdded line\n").unwrap();
        std::fs::write(vault.path().join("results.md"), "Table 1\n").unwrap();

        let changes = finalize_turn_changes(vault.path(), &before, &[]).unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].rel_path, "intro.md");
        assert_eq!(changes[0].status, ReviewChangeStatus::Modified);
        assert_eq!(changes[0].added_lines, 1);
        assert_eq!(changes[0].added_words, 2);
        assert_eq!(changes[0].removed_words, 0);
        assert_eq!(changes[1].rel_path, "results.md");
        assert_eq!(changes[1].status, ReviewChangeStatus::Added);
        assert_eq!(changes[1].added_words, 2);
        assert_eq!(changes[1].removed_words, 0);

        // Verify snapshots are persisted outside the vault and readable.
        assert!(!vault.path().join(".agentero").exists());
        let before_txt = read_snapshot(vault.path(), &changes[0].before_snapshot_id).unwrap();
        let after_txt = read_snapshot(vault.path(), &changes[0].after_snapshot_id).unwrap();
        assert_eq!(before_txt, "Hello world\n");
        assert_eq!(after_txt, "Hello world\nAdded line\n");
    }

    #[test]
    fn text_change_stats_count_fine_grained_cjk_and_mixed_words() {
        // Editing a 2-character Chinese word in a long paragraph counts only +2 -2, not line/paragraph length.
        let before = "本文在多个公开科研基准数据集上系统评估了旧方法在大规模多轮检索任务中的稳定表现，其余正文保持完全不变。";
        let after = "本文在多个公开科研基准数据集上系统评估了新架构在大规模多轮检索任务中的稳定表现，其余正文保持完全不变。";
        assert_eq!(compute_text_change_stats(before, after), (3, 3));

        let before2 = "本文研究旧模型在复杂场景下的表现，其余内容完全不变。";
        let after2 = "本文研究新框架在复杂场景下的表现，其余内容完全不变。";
        assert_eq!(compute_text_change_stats(before2, after2), (3, 3));

        // Replacing a 2-char word ("方案" -> "架构") counts exactly +2 -2.
        let before3 = "第一段介绍整体方案以及主要实验设定，所有细节均保持一致。";
        let after3 = "第一段介绍整体架构以及主要实验设定，所有细节均保持一致。";
        assert_eq!(compute_text_change_stats(before3, after3), (2, 2));

        // Mixed Chinese + English without spaces matches src/lib/markdown/stats.ts.
        assert_eq!(
            tokenize_words("使用Python编程"),
            vec!["使", "用", "Python", "编", "程"]
        );
        assert_eq!(
            compute_text_change_stats("使用Python评估旧模型性能。", "使用Rust评估最新模型性能。"),
            (3, 2)
        );

        // Paragraph reflow across lines does not double-count unchanged words.
        let reflow_before = "第一句保持不变，第二句也保持不变。\n";
        let reflow_after = "第一句保持不变，\n第二句略作修改。\n";
        assert_eq!(
            compute_text_change_stats(reflow_before, reflow_after),
            (4, 5)
        );

        // Whole file add/delete counts words directly.
        assert_eq!(
            compute_text_change_stats("", "# 摘要\n\nHello world\n"),
            (4, 0)
        );
        assert_eq!(compute_text_change_stats("删除这段文字。", ""), (0, 6));
    }
}
