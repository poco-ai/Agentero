use super::identity::{classify_dir, ListedEntry};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PaperCaps {
    pub pdf_path: Option<PathBuf>,
    pub has_tex: bool,
    pub has_paper_md: bool,
}

impl PaperCaps {
    pub fn has_pdf(&self) -> bool {
        self.pdf_path.is_some()
    }

    /// True when the paper needs a `PAPER.md` backfill: it has a local PDF to
    /// parse, no LaTeX source that would supersede liteparse, and no existing
    /// `PAPER.md`. This is the reconcile predicate for the `ParseBody` job.
    pub fn needs_paper_md(&self) -> bool {
        self.has_pdf() && !self.has_tex && !self.has_paper_md
    }

    /// Local files decide whether a primary PDF/body is missing. Source repair
    /// additionally uses source::needs_source, independently of PAPER.md.
    pub fn needs_asset_download(&self, body_source: Option<&str>) -> bool {
        if !self.has_pdf() {
            return true;
        }
        let _ = body_source; // Catalog labels cannot prove a local file exists.
        !self.has_tex && !self.has_paper_md
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CapsKey {
    vault: PathBuf,
    paper: String,
}

/// In-memory cache of per-paper derived capabilities.
///
/// `caps_for` returns the cached value when available; otherwise it walks the
/// paper directory once and stores the result. Callers that mutate the paper
/// folder must `invalidate` the entry so the next read sees fresh disk state.
#[derive(Clone, Debug)]
pub struct CapsCache {
    inner: Arc<Mutex<HashMap<CapsKey, PaperCaps>>>,
}

impl CapsCache {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Return capabilities for `paper_path` under `vault`, probing and caching
    /// on miss. If the paper path cannot be normalized, the value is computed
    /// but not cached.
    pub fn caps_for(&self, vault: &Path, paper_path: &str) -> PaperCaps {
        let vault = crate::fs::canonicalize_best_effort(vault);
        self.caps_for_canonical_vault(&vault, paper_path)
    }

    pub(super) fn caps_for_canonical_vault(&self, vault: &Path, paper_path: &str) -> PaperCaps {
        let Ok(paper) = crate::fs::sanitize_vault_rel(paper_path) else {
            return probe_paper_caps(&vault.join(paper_path));
        };
        let key = CapsKey {
            vault: vault.to_path_buf(),
            paper,
        };
        {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(caps) = inner.get(&key) {
                return caps.clone();
            }
        }
        let caps = probe_paper_caps(&vault.join(&key.paper));
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.insert(key, caps.clone());
        caps
    }

    /// Drop the cached entry for a single paper so the next `caps_for` re-probes.
    pub fn invalidate(&self, vault: &Path, paper_path: &str) {
        let vault = crate::fs::canonicalize_best_effort(vault);
        let Ok(paper) = crate::fs::sanitize_vault_rel(paper_path) else {
            return;
        };
        let key = CapsKey { vault, paper };
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.remove(&key);
    }

    /// Drop cached entries belonging to `vault` without affecting other open vaults.
    pub fn clear_vault(&self, vault: &Path) {
        let vault = crate::fs::canonicalize_best_effort(vault);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.retain(|key, _| key.vault != vault);
    }

    /// Drop all cached entries across every vault.
    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.clear();
    }
}

impl Default for CapsCache {
    fn default() -> Self {
        Self::new()
    }
}

pub fn probe_paper_caps(paper_dir: &Path) -> PaperCaps {
    let listed: Vec<_> = fs::read_dir(paper_dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| ListedEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir: entry.path().is_dir(),
        })
        .collect();
    let unit = classify_dir(&listed);
    let canonical = paper_dir
        .file_name()
        .map(|id| paper_dir.join(format!("{}.pdf", id.to_string_lossy())));
    PaperCaps {
        pdf_path: canonical
            .filter(|p| p.is_file())
            .or_else(|| unit.primary_pdf_name.map(|name| paper_dir.join(name))),
        has_tex: super::source::read_tex(paper_dir).is_some(),
        has_paper_md: unit.has_paper_md
            && fs::metadata(paper_dir.join("PAPER.md")).is_ok_and(|meta| meta.len() > 0),
    }
}

pub fn find_local_pdf(paper_dir: &Path) -> Option<PathBuf> {
    probe_paper_caps(paper_dir).pdf_path
}

pub fn has_local_pdf(paper_dir: &Path) -> bool {
    probe_paper_caps(paper_dir).has_pdf()
}

pub fn has_local_tex(paper_dir: &Path) -> bool {
    probe_paper_caps(paper_dir).has_tex
}

/// List top-level regular `.pdf` files under `{paper_dir}/attachments/`,
/// returned as sorted paper-relative paths (`attachments/<name>.pdf`).
///
/// Symlinks (including `attachments/` itself), subdirectories, hidden files
/// (such as macOS `._*` AppleDouble entries), and non-PDF files are ignored.
pub fn list_attachment_pdfs(paper_dir: &Path) -> Vec<String> {
    let dir = paper_dir.join("attachments");
    let Ok(meta) = fs::symlink_metadata(&dir) else {
        return Vec::new();
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if Path::new(&name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            out.push(format!("attachments/{name}"));
        }
    }
    out.sort();
    out
}

pub fn has_paper_md(paper_dir: &Path) -> bool {
    paper_dir.join("PAPER.md").is_file()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_paper_dir(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before unix epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "agentero-paper-caps-{}-{}-{stamp}",
            std::process::id(),
            name
        ));
        fs::create_dir_all(&dir).expect("create temp paper dir");
        dir
    }

    #[test]
    fn probe_detects_root_paper_md_only() {
        let root = temp_paper_dir("root-paper-md");
        fs::write(root.join("PAPER.md"), "body").expect("write root paper md");
        fs::create_dir_all(root.join("source")).expect("create source dir");
        fs::write(root.join("source/PAPER.md"), "nested").expect("write nested paper md");
        assert!(probe_paper_caps(&root).has_paper_md);
        fs::remove_dir_all(&root).ok();

        let nested_only = temp_paper_dir("nested-paper-md");
        fs::create_dir_all(nested_only.join("source")).expect("create nested source dir");
        fs::write(nested_only.join("source/PAPER.md"), "nested").expect("write nested paper md");
        assert!(!probe_paper_caps(&nested_only).has_paper_md);
        fs::remove_dir_all(&nested_only).ok();
    }

    #[test]
    fn probe_prefers_root_pdf_over_nested_pdf() {
        let root = temp_paper_dir("root-pdf");
        let root_pdf = root.join("root.PDF");
        fs::write(&root_pdf, b"%PDF root").expect("write root pdf");
        fs::create_dir_all(root.join("source")).expect("create source dir");
        fs::write(root.join("source/nested.pdf"), b"%PDF nested").expect("write nested pdf");
        assert_eq!(
            probe_paper_caps(&root).pdf_path.as_deref(),
            Some(root_pdf.as_path())
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn source_figure_pdf_does_not_replace_main_pdf() {
        let root = temp_paper_dir("nested-pdf");
        fs::create_dir_all(root.join("source/deep")).expect("create deep source dir");
        let nested_pdf = root.join("source/deep/file.PdF");
        fs::write(&nested_pdf, b"%PDF nested").expect("write nested pdf");
        let caps = probe_paper_caps(&root);
        assert!(!caps.has_pdf());
        assert!(caps.pdf_path.is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn probe_finds_recursive_tex_and_ltx_case_insensitive() {
        let tex_root = temp_paper_dir("tex");
        fs::create_dir_all(tex_root.join("source/deep")).expect("create tex source dir");
        fs::write(
            tex_root.join("source/deep/main.TeX"),
            "\\documentclass{article}\\begin{document}Body\\end{document}",
        )
        .expect("write tex");
        assert!(probe_paper_caps(&tex_root).has_tex);
        fs::remove_dir_all(&tex_root).ok();

        let ltx_root = temp_paper_dir("ltx");
        fs::create_dir_all(ltx_root.join("source/deep")).expect("create ltx source dir");
        fs::write(
            ltx_root.join("source/deep/main.LTX"),
            "\\documentclass{article}\\begin{document}Body\\end{document}",
        )
        .expect("write ltx");
        assert!(probe_paper_caps(&ltx_root).has_tex);
        fs::remove_dir_all(&ltx_root).ok();
    }

    #[test]
    fn needs_paper_md_only_with_pdf_no_tex_no_paper_md() {
        // PDF only → needs backfill.
        let pdf_only = temp_paper_dir("needs-paper-md");
        fs::write(pdf_only.join("paper.pdf"), b"%PDF").expect("write pdf");
        assert!(probe_paper_caps(&pdf_only).needs_paper_md());
        fs::remove_dir_all(&pdf_only).ok();

        // PDF + existing PAPER.md → already done.
        let with_md = temp_paper_dir("has-paper-md");
        fs::write(with_md.join("paper.pdf"), b"%PDF").expect("write pdf");
        fs::write(with_md.join("PAPER.md"), "body").expect("write paper md");
        assert!(!probe_paper_caps(&with_md).needs_paper_md());
        fs::remove_dir_all(&with_md).ok();

        // PDF + TeX → liteparse superseded by source.
        let with_tex = temp_paper_dir("has-tex");
        fs::write(with_tex.join("paper.pdf"), b"%PDF").expect("write pdf");
        fs::create_dir_all(with_tex.join("source")).expect("create source dir");
        fs::write(
            with_tex.join("source/main.tex"),
            "\\documentclass{article}\\begin{document}Body\\end{document}",
        )
        .expect("write tex");
        assert!(!probe_paper_caps(&with_tex).needs_paper_md());
        fs::remove_dir_all(&with_tex).ok();

        // No PDF → nothing to parse.
        let no_pdf = temp_paper_dir("no-pdf");
        fs::write(no_pdf.join("NOTES.md"), "notes").expect("write notes");
        assert!(!probe_paper_caps(&no_pdf).needs_paper_md());
        fs::remove_dir_all(&no_pdf).ok();
    }

    #[test]
    fn probe_skips_attachments_for_primary_pdf_and_tex() {
        let root = temp_paper_dir("root-and-attachments");
        let root_pdf = root.join("a.pdf");
        fs::write(&root_pdf, b"%PDF root").expect("write root pdf");
        fs::create_dir_all(root.join("attachments/nested")).expect("create attachments");
        fs::write(root.join("attachments/b.pdf"), b"%PDF att").expect("write attachment pdf");
        fs::write(root.join("attachments/nested/main.tex"), "tex").expect("write attachment tex");
        let caps = probe_paper_caps(&root);
        assert_eq!(caps.pdf_path.as_deref(), Some(root_pdf.as_path()));
        assert!(!caps.has_tex);
        fs::remove_dir_all(&root).ok();

        let only_att = temp_paper_dir("attachments-only");
        fs::write(only_att.join("NOTES.md"), "notes").expect("write notes");
        fs::create_dir_all(only_att.join("attachments/nested")).expect("create attachments");
        fs::write(only_att.join("attachments/nested/b.pdf"), b"%PDF").expect("write nested pdf");
        fs::write(only_att.join("attachments/main.ltx"), "ltx").expect("write attachment ltx");
        let caps = probe_paper_caps(&only_att);
        assert!(caps.pdf_path.is_none());
        assert!(!caps.has_tex);
        fs::remove_dir_all(&only_att).ok();

        let mixed = temp_paper_dir("source-not-attachments");
        fs::create_dir_all(mixed.join("source")).expect("create source");
        fs::create_dir_all(mixed.join("attachments")).expect("create attachments");
        fs::create_dir_all(mixed.join("source/attachments")).expect("create nested attachments");
        fs::write(mixed.join("attachments/skip.tex"), "no").expect("write skipped tex");
        fs::write(mixed.join("source/attachments/hidden.tex"), "no").expect("write hidden tex");
        fs::write(
            mixed.join("source/main.tex"),
            "\\documentclass{article}\\begin{document}Body\\end{document}",
        )
        .expect("write source tex");
        let source_pdf = mixed.join("source/real.pdf");
        fs::write(&source_pdf, b"%PDF").expect("write source pdf");
        fs::write(mixed.join("attachments/b.pdf"), b"%PDF att").expect("write attachment pdf");
        let caps = probe_paper_caps(&mixed);
        assert!(caps.has_tex);
        assert!(caps.pdf_path.is_none());
        fs::remove_dir_all(&mixed).ok();
    }

    #[test]
    fn probe_empty_folder_reports_no_caps() {
        let root = temp_paper_dir("empty");
        let caps = probe_paper_caps(&root);
        assert!(!caps.has_pdf());
        assert!(!caps.has_tex);
        assert!(!caps.has_paper_md);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn caps_cache_returns_same_caps_on_second_call() {
        let root = temp_paper_dir("cache-hit");
        let paper = root.join("papers/test");
        fs::create_dir_all(&paper).expect("create paper dir");
        fs::write(paper.join("PAPER.md"), "body").expect("write paper md");
        let cache = CapsCache::new();
        let first = cache.caps_for(&root, "papers/test");
        let second = cache.caps_for(&root, "papers/test");
        assert_eq!(first, second);
        assert!(second.has_paper_md);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn caps_cache_reprobes_after_invalidate() {
        let root = temp_paper_dir("cache-invalidate");
        let paper = root.join("papers/test");
        fs::create_dir_all(&paper).expect("create paper dir");
        let cache = CapsCache::new();
        let before = cache.caps_for(&root, "papers/test");
        assert!(!before.has_paper_md);

        fs::write(paper.join("PAPER.md"), "body").expect("write paper md");
        cache.invalidate(&root, "papers/test");
        let after = cache.caps_for(&root, "papers/test");
        assert!(after.has_paper_md);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn caps_cache_uses_cached_pdf_path() {
        let root = temp_paper_dir("cache-pdf");
        let root = crate::fs::canonicalize_best_effort(&root);
        let paper = root.join("papers/test");
        fs::create_dir_all(&paper).expect("create paper dir");
        let pdf = paper.join("paper.pdf");
        fs::write(&pdf, b"%PDF").expect("write pdf");
        let cache = CapsCache::new();
        let first = cache.caps_for(&root, "papers/test");
        assert_eq!(first.pdf_path.as_deref(), Some(pdf.as_path()));

        // Rename the PDF and remove the old file; cache should still report the old path.
        let new_pdf = paper.join("moved.pdf");
        fs::rename(&pdf, &new_pdf).expect("rename pdf");
        let cached = cache.caps_for(&root, "papers/test");
        assert_eq!(cached.pdf_path.as_deref(), Some(pdf.as_path()));

        // After invalidation the new path is discovered.
        cache.invalidate(&root, "papers/test");
        let fresh = cache.caps_for(&root, "papers/test");
        assert_eq!(fresh.pdf_path.as_deref(), Some(new_pdf.as_path()));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn caps_cache_clear_vault_preserves_other_vaults() {
        let vault_a = crate::fs::canonicalize_best_effort(&temp_paper_dir("clear-vault-a"));
        let vault_b = crate::fs::canonicalize_best_effort(&temp_paper_dir("clear-vault-b"));
        let paper_a = vault_a.join("papers/p");
        let paper_b = vault_b.join("papers/p");
        fs::create_dir_all(&paper_a).expect("create paper a");
        fs::create_dir_all(&paper_b).expect("create paper b");

        let cache = CapsCache::new();
        assert!(!cache.caps_for(&vault_a, "papers/p").has_paper_md);
        assert!(!cache.caps_for(&vault_b, "papers/p").has_paper_md);

        fs::write(paper_a.join("PAPER.md"), "body a").expect("write a");
        fs::write(paper_b.join("PAPER.md"), "body b").expect("write b");

        cache.clear_vault(&vault_a);
        // Vault A was cleared -> re-probed and sees the new PAPER.md.
        assert!(cache.caps_for(&vault_a, "papers/p").has_paper_md);
        // Vault B stayed cached -> still reports the old cached value.
        assert!(!cache.caps_for(&vault_b, "papers/p").has_paper_md);

        fs::remove_dir_all(&vault_a).ok();
        fs::remove_dir_all(&vault_b).ok();
    }

    #[test]
    fn needs_asset_download_matches_body_source_rules() {
        let pdf = Some(PathBuf::from("a.pdf"));
        let no_pdf = PaperCaps {
            pdf_path: None,
            has_tex: false,
            has_paper_md: false,
        };
        // No PDF always needs a download, regardless of body.
        assert!(no_pdf.needs_asset_download(Some("pdf")));
        assert!(no_pdf.needs_asset_download(None));

        let pdf_only = PaperCaps {
            pdf_path: pdf.clone(),
            has_tex: false,
            has_paper_md: false,
        };
        assert!(pdf_only.needs_asset_download(None)); // body unknown, no TeX/PAPER.md
        assert!(pdf_only.needs_asset_download(Some(""))); // empty body_source = unknown
        assert!(pdf_only.needs_asset_download(Some("pdf"))); // stale catalog label is not a local asset

        let with_tex = PaperCaps {
            pdf_path: pdf.clone(),
            has_tex: true,
            has_paper_md: false,
        };
        assert!(!with_tex.needs_asset_download(None)); // TeX present

        let with_md = PaperCaps {
            pdf_path: pdf,
            has_tex: false,
            has_paper_md: true,
        };
        assert!(!with_md.needs_asset_download(None)); // PAPER.md present
    }

    #[test]
    fn list_attachment_pdfs_filters_hidden_nested_and_non_pdf_entries() {
        let dir = temp_paper_dir("list-attachment-pdfs");
        let att = dir.join("attachments");
        fs::create_dir_all(att.join("nested")).expect("nested dir");
        fs::write(att.join("Online Appendix.pdf"), b"%PDF").expect("appendix");
        fs::write(att.join("SI.PDF"), b"%PDF").expect("uppercase pdf");
        fs::write(att.join("._Online Appendix.pdf"), b"%PDF").expect("appledouble");
        fs::write(att.join("data.csv"), b"a,b\n").expect("csv");
        fs::write(att.join("nested/inner.pdf"), b"%PDF").expect("nested pdf");

        let found = list_attachment_pdfs(&dir);
        assert_eq!(
            found,
            vec![
                "attachments/Online Appendix.pdf".to_string(),
                "attachments/SI.PDF".to_string(),
            ]
        );
        fs::remove_dir_all(&dir).ok();
    }
}
