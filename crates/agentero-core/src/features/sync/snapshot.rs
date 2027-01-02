//! Vault scanning → manifest (relative path → content hash + stat).

use super::scope::{self, Category};
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

/// Immutable remote snapshot: `files` keys are `/`-separated vault-relative paths.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u64,
    #[serde(default)]
    pub files: BTreeMap<String, FileEntry>,
    /// In remote manifests, categories whose omissions may come from legacy
    /// filtering. In the local base, the scope used to sync this device.
    #[serde(default, skip_serializing_if = "SyncScope::is_all")]
    pub scope: SyncScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// Lowercase hex sha256 of the raw file content (blob key).
    pub hash: String,
    pub size: u64,
    pub mtime_ms: i64,
}

/// Directories never entered and files never synced.
/// Must stay a superset of the watcher's ignore rules so sync state and
/// catalog SQLite never travel through the blob store.
///
/// Mirrored sync-store artifacts (`blobs/`, `manifests/`, `HEAD`,
/// `vault.json`) are matched at any depth, unlike the file tree's root-only
/// rule: the store can sit in a user-named subfolder of a mirrored target,
/// and scanning it would feed the engine's own output back into the blob
/// store — a loop that bloats the remote every pass. The cost: a nested user
/// path that happens to share one of these names (e.g. `notes/blobs/`)
/// silently stops syncing — edits stay local, nothing propagates or deletes.
pub fn is_ignored_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(".agentero")
        || name.eq_ignore_ascii_case(".git")
        || matches!(name, "node_modules" | ".DS_Store")
        || name.ends_with(".tmp")
        || crate::features::vault::tree::is_sync_store_artifact(name)
}

fn legacy_scope_on() -> bool {
    true
}

fn translation_scope_off() -> bool {
    false
}

/// Which bulky, re-derivable paper assets participate in sync. Notes,
/// sidecars, marks and embedded images always sync — they are small and not
/// recoverable from any upstream source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncScope {
    /// Paper-root PDFs: `papers/<id>/<id>.pdf`.
    #[serde(default = "legacy_scope_on")]
    pub pdf: bool,
    /// LaTeX / e-print trees: `papers/<id>/source/`.
    #[serde(default = "legacy_scope_on")]
    pub source: bool,
    /// Supplementary material: `papers/<id>/attachments/`.
    #[serde(default = "legacy_scope_on")]
    pub attachments: bool,
    /// Finished translation PDFs: `papers/<id>/translations/`.
    /// Missing on older configs. Off — not `Default::all()`.
    #[serde(default = "translation_scope_off")]
    pub translation: bool,
    /// Layout-extracted region PNGs: `papers/<id>/images/{figures,tables,algorithms,formulas}/`.
    /// Body-parse embedded images at the root of `images/` always sync.
    #[serde(default = "legacy_scope_on")]
    pub images: bool,
}

impl Default for SyncScope {
    /// A missing scope object means the original three categories plus region
    /// images are on. `translation` stays off so an old manifest is not
    /// rewritten as partial and does not start syncing translation PDFs.
    fn default() -> Self {
        Self {
            pdf: true,
            source: true,
            attachments: true,
            translation: false,
            images: true,
        }
    }
}

impl SyncScope {
    /// Historical full scope: PDF, source, attachments, and region images.
    /// Translations stay off.
    pub fn all() -> Self {
        Self::default()
    }

    /// Original three categories plus region images. A manifest that predates
    /// `translation` still counts as full, so it is not rewritten just because
    /// the field is absent.
    pub fn is_all(&self) -> bool {
        self.pdf && self.source && self.attachments && self.images
    }

    /// Closed categories still need a path filter. Translation stays closed
    /// when `is_all()` is true, and that must not fall through to "sync everything".
    pub fn has_exclusions(&self) -> bool {
        !self.is_all() || !self.translation
    }
}

/// Local disk usage per bulky-asset category (bytes), for the sync-scope UI.
#[derive(Debug, Default, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncScopeSizes {
    pub pdf: u64,
    pub source: u64,
    pub attachments: u64,
    pub translation: u64,
    pub images: u64,
}

pub fn scope_sizes(vault: &Path) -> Result<SyncScopeSizes, AppError> {
    let papers = vault.join("papers");
    if !papers.try_exists()? {
        return Ok(SyncScopeSizes::default());
    }
    let files = vault_files(&papers, "papers/")
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::message(e.to_string()))?;
    let roots = scope::paper_roots(files.iter().map(|(rel, _)| rel.as_str()));
    let mut sizes = SyncScopeSizes::default();
    for (rel, file) in &files {
        if let Some((category, _)) = scope::classify(rel, &roots) {
            let size = file
                .metadata()
                .map_err(|e| AppError::message(e.to_string()))?
                .len();
            match category {
                Category::Pdf => sizes.pdf += size,
                Category::Source => sizes.source += size,
                Category::Attachments => sizes.attachments += size,
                Category::Translation => sizes.translation += size,
                Category::Images => sizes.images += size,
            }
        }
    }
    Ok(sizes)
}

fn vault_files<'a>(
    root: &'a Path,
    prefix: &'a str,
) -> impl Iterator<Item = Result<(String, walkdir::DirEntry), AppError>> + 'a {
    walkdir::WalkDir::new(root)
        .follow_links(false)
        .follow_root_links(false)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !is_ignored_name(&e.file_name().to_string_lossy()))
        .filter_map(move |entry| match entry {
            Ok(entry) if entry.depth() > 0 && entry.file_type().is_file() => {
                let path = entry.path().strip_prefix(root).expect("vault descendant");
                let rel = path
                    .to_str()
                    .filter(|rel| cfg!(windows) || !rel.contains('\\'))
                    .ok_or_else(|| {
                        AppError::message(format!("unsupported sync path: {}", path.display()))
                    })
                    .map(|rel| format!("{prefix}{}", rel.replace(std::path::MAIN_SEPARATOR, "/")));
                Some(rel.map(|rel| (rel, entry)))
            }
            Ok(_) => None,
            Err(error) => Some(Err(AppError::message(error.to_string()))),
        })
}

/// Scan the vault into manifest entries. Files whose `size + mtime` match the
/// base entry reuse its hash instead of re-reading (cheap steady-state scans).
pub fn scan_vault(
    vault: &Path,
    base: &Manifest,
    scope: &SyncScope,
) -> Result<BTreeMap<String, FileEntry>, AppError> {
    scan_vault_with_progress(vault, base, scope, &|_, _, _, _| {})
}

/// [`scan_vault`] with `(files_done, files_total, bytes_done, bytes_total)`
/// updates. Large PDFs make hashing the visible part of a first sync, so the
/// engine forwards this as the `scan` phase.
pub fn scan_vault_with_progress(
    vault: &Path,
    base: &Manifest,
    scope: &SyncScope,
    on_progress: &(dyn Fn(usize, usize, u64, u64) + Send + Sync),
) -> Result<BTreeMap<String, FileEntry>, AppError> {
    let mut out = BTreeMap::new();
    let files = vault_files(vault, "")
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::message(format!("scan vault: {e}")))?;
    let roots = if scope.has_exclusions()
        || scope::has_review_cache(files.iter().map(|(rel, _)| rel.as_str()))
    {
        scope::paper_roots(files.iter().map(|(rel, _)| rel.as_str()))
    } else {
        Default::default()
    };
    // Snapshot the candidate set first: totals are known up front and the
    // metadata call is not repeated while hashing.
    let mut candidates = Vec::with_capacity(files.len());
    let mut total_bytes = 0_u64;
    for (rel, entry) in files {
        if scope::excluded(scope, &rel, &roots) {
            continue;
        }
        let meta = entry
            .metadata()
            .map_err(|e| AppError::message(e.to_string()))?;
        let size = meta.len();
        total_bytes = total_bytes.saturating_add(size);
        candidates.push((rel, entry, size, mtime_millis(&meta)));
    }
    let total_files = candidates.len();
    on_progress(0, total_files, 0, total_bytes);

    let mut bytes_done = 0_u64;
    let mut last_report = std::time::Instant::now();
    let mut report = |done: usize, bytes: u64, force: bool| {
        if force || last_report.elapsed() >= std::time::Duration::from_millis(100) {
            on_progress(done, total_files, bytes, total_bytes);
            last_report = std::time::Instant::now();
        }
    };
    for (index, (rel, entry, size, mtime_ms)) in candidates.into_iter().enumerate() {
        if let Some(prev) = base.files.get(&rel) {
            if prev.size == size && prev.mtime_ms == mtime_ms {
                out.insert(rel, prev.clone());
                bytes_done = bytes_done.saturating_add(size);
                report(index + 1, bytes_done, false);
                continue;
            }
        }
        let hash = hash_file(entry.path())?;
        out.insert(
            rel,
            FileEntry {
                hash,
                size,
                mtime_ms,
            },
        );
        bytes_done = bytes_done.saturating_add(size);
        report(index + 1, bytes_done, index + 1 == total_files);
    }
    if total_files == 0 {
        on_progress(0, 0, 0, 0);
    } else {
        // The last unchanged files may not have crossed the throttle window.
        on_progress(total_files, total_files, total_bytes, total_bytes);
    }
    Ok(out)
}

fn mtime_millis(meta: &walkdir::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn hash_file(path: &Path) -> Result<String, AppError> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn hash_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn scan_skips_internal_dirs_and_reuses_base_hashes() {
        let vault = std::env::temp_dir().join(format!("agentero-scan-{}", Uuid::new_v4()));
        fs::create_dir_all(vault.join(".agentero/sync")).unwrap();
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::write(vault.join(".agentero/catalog.sqlite"), b"db").unwrap();
        fs::write(vault.join(".agentero/sync/base.json"), b"{}").unwrap();
        fs::write(vault.join("papers/x/NOTES.md"), b"# x\n").unwrap();
        fs::write(vault.join("papers/x/.DS_Store"), b"junk").unwrap();

        let files = scan_vault(&vault, &Manifest::default(), &SyncScope::all()).unwrap();
        assert_eq!(files.keys().collect::<Vec<_>>(), vec!["papers/x/NOTES.md"]);

        // Unchanged size+mtime → hash reused from base without re-reading.
        let mut base = Manifest::default();
        let mut entry = files["papers/x/NOTES.md"].clone();
        entry.hash = "sentinel".into();
        base.files.insert("papers/x/NOTES.md".into(), entry);
        let again = scan_vault(&vault, &base, &SyncScope::all()).unwrap();
        assert_eq!(again["papers/x/NOTES.md"].hash, "sentinel");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn scan_skips_mirrored_sync_store_artifacts() {
        let vault = std::env::temp_dir().join(format!("agentero-scan-{}", Uuid::new_v4()));
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::create_dir_all(vault.join("store/blobs/ab")).unwrap();
        fs::write(vault.join("papers/x/NOTES.md"), b"# x\n").unwrap();
        // A store mirrored at the vault root...
        fs::create_dir_all(vault.join("blobs/ab")).unwrap();
        fs::write(vault.join("blobs/ab/hash"), b"blob").unwrap();
        fs::write(vault.join("HEAD"), b"{}").unwrap();
        fs::write(vault.join("vault.json"), b"{}").unwrap();
        // ...and one in a user-named subfolder of a mirrored target.
        fs::write(vault.join("store/blobs/ab/hash"), b"blob").unwrap();
        fs::write(vault.join("store/HEAD"), b"{}").unwrap();

        let files = scan_vault(&vault, &Manifest::default(), &SyncScope::all()).unwrap();
        assert_eq!(files.keys().collect::<Vec<_>>(), vec!["papers/x/NOTES.md"]);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn scan_skips_scope_excluded_files() {
        let vault = std::env::temp_dir().join(format!("agentero-scan-{}", Uuid::new_v4()));
        fs::create_dir_all(vault.join("papers/x/source")).unwrap();
        fs::create_dir_all(vault.join("papers/x/attachments")).unwrap();
        fs::write(vault.join("papers/x/NOTES.md"), b"# x\n").unwrap();
        fs::write(vault.join("papers/x/x.pdf"), b"%PDF").unwrap();
        fs::write(vault.join("papers/x/source/main.tex"), b"tex").unwrap();
        fs::write(vault.join("papers/x/attachments/supp.pdf"), b"%PDF").unwrap();
        fs::create_dir_all(vault.join("papers/x/translations")).unwrap();
        fs::write(vault.join("papers/x/translations/translated.pdf"), b"%PDF").unwrap();
        fs::write(vault.join("loose.pdf"), b"%PDF").unwrap(); // outside papers/

        let scope = SyncScope {
            pdf: false,
            source: false,
            attachments: true,
            translation: false,
            images: false,
        };
        fs::create_dir_all(vault.join("papers/x/images/figures")).unwrap();
        fs::write(vault.join("papers/x/images/figures/figure-1.png"), b"png").unwrap();
        fs::write(vault.join("papers/x/images/mineru-raw.jpg"), b"jpg").unwrap();
        let files = scan_vault(&vault, &Manifest::default(), &scope).unwrap();
        let keys: Vec<&String> = files.keys().collect();
        assert_eq!(
            keys,
            vec![
                "loose.pdf",
                "papers/x/NOTES.md",
                "papers/x/attachments/supp.pdf",
                "papers/x/images/mineru-raw.jpg",
            ]
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn scope_category_classifies_paper_layout() {
        let roots = scope::paper_roots(["papers/collection/topic/x/metadata.json"]);
        for (rel, expected) in [
            ("papers/x/legacy.pdf", Some(Category::Pdf)),
            ("papers/collection/topic/y/Y.PDF", Some(Category::Pdf)),
            (
                "papers/collection/topic/x/download.pdf",
                Some(Category::Pdf),
            ),
            ("papers/collection/topic/x/source", Some(Category::Source)),
            (
                "papers/collection/topic/x/source/attachments/fig.pdf",
                Some(Category::Source),
            ),
            (
                "papers/collection/topic/x/attachments/source/fig.pdf",
                Some(Category::Attachments),
            ),
            (
                "papers/collection/topic/x/translations/translated.pdf",
                Some(Category::Translation),
            ),
            (
                "papers/x/translations/bilingual.pdf",
                Some(Category::Translation),
            ),
            ("papers/x/translated.pdf", Some(Category::Pdf)),
            ("papers/x/bilingual.pdf", Some(Category::Pdf)),
            ("papers/collection/topic/x/NOTES.md", None),
            ("papers/collection/topic/x/metadata.json", None),
            ("papers/collection/topic/x/marks/a.json", None),
            ("papers/collection/topic/x/assets/source/fig.pdf", None),
            ("papers/collection/topic/handout.pdf", None),
            ("loose.pdf", None),
        ] {
            assert_eq!(
                scope::classify(rel, &roots).map(|(category, _)| category),
                expected,
                "{rel}"
            );
        }
    }

    #[test]
    fn manifest_scope_roundtrip_and_legacy_default() {
        // All-synced scope is omitted on the wire.
        let full = Manifest::default();
        let json = serde_json::to_string(&full).unwrap();
        assert!(!json.contains("scope"));

        // Filtered scope travels with the manifest.
        let partial = Manifest {
            version: 1,
            files: BTreeMap::new(),
            scope: SyncScope {
                pdf: false,
                source: true,
                attachments: true,
                translation: false,
                images: true,
            },
        };
        let back: Manifest =
            serde_json::from_str(&serde_json::to_string(&partial).unwrap()).unwrap();
        assert!(!back.scope.pdf);
        assert!(back.scope.source && back.scope.attachments && back.scope.images);
        assert!(!back.scope.translation);

        // Legacy manifests (no scope field) keep the original three plus region
        // images on and leave translations off, so the missing field is not
        // "sync everything".
        let legacy: Manifest = serde_json::from_str(r#"{"version":1,"files":{}}"#).unwrap();
        assert!(legacy.scope.is_all());
        assert!(legacy.scope.images);
        assert!(!legacy.scope.translation);

        let missing_field: SyncScope =
            serde_json::from_str(r#"{"pdf":true,"source":true,"attachments":true}"#).unwrap();
        assert!(missing_field.is_all());
        assert!(missing_field.images);
        assert!(!missing_field.translation);

        let mut opted_in = SyncScope::all();
        opted_in.translation = true;
        assert!(opted_in.is_all());
        assert!(opted_in.translation);
        assert!(!opted_in.has_exclusions());
    }

    /// First-sync hashing is a real phase for a vault with large PDFs; it
    /// reports the total size up front and ends exactly at 100%.
    #[test]
    fn scan_reports_byte_progress() {
        let vault = std::env::temp_dir().join(format!("agentero-scan-{}", Uuid::new_v4()));
        fs::create_dir_all(vault.join("papers/x")).unwrap();
        fs::write(vault.join("papers/x/a.md"), vec![1_u8; 4096]).unwrap();
        fs::write(vault.join("papers/x/b.pdf"), vec![2_u8; 8192]).unwrap();
        let total = 4096 + 8192;

        let samples = std::sync::Mutex::new(Vec::<(usize, usize, u64, u64)>::new());
        scan_vault_with_progress(
            &vault,
            &Manifest::default(),
            &SyncScope::all(),
            &|done, files, bytes, bytes_total| {
                samples
                    .lock()
                    .unwrap()
                    .push((done, files, bytes, bytes_total));
            },
        )
        .unwrap();

        let samples = samples.lock().unwrap();
        assert_eq!(samples.first(), Some(&(0, 2, 0, total)));
        assert_eq!(samples.last(), Some(&(2, 2, total, total)));
        drop(samples);
        let _ = fs::remove_dir_all(&vault);
    }
}
