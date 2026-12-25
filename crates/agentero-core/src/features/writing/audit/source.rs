//! Writing project resolution, vault-level audit storage, and BibTeX/TeX
//! source discovery for manuscript citation auditing.
//!
//! All persisted audit state (`citation-audit.json`, attached `claim-evidence/`,
//! and the advisory `.lock`) lives under `{vault}/.agentero/writing-audit/<key>/`,
//! completely outside the user's manuscript directory so Git/Overleaf sync never
//! commits derived audit files and multiple `.tex` roots in one folder never
//! collide.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::error::AppError;
use crate::features::catalog::papers;
use crate::features::compile;
use crate::features::paper::analyze::refs::{self, bbl, bib, CiteSidecar, CiteSource, RefDraft};
use crate::features::writing;

use super::{AUDIT_SIDECAR_FILE, EVIDENCE_DIR};

/// Single-byte ASCII record separator placed by [`blank_span`] so structural
/// boundaries (`\section`, `\begin{table}`, preamble, …) always terminate a
/// claim sentence without shifting byte offsets or line numbers.
pub(crate) const BOUNDARY_SENTINEL: u8 = 0x1e;

const WRITING_AUDIT_ROOT: &str = "writing-audit";
const LOCK_FILE: &str = ".lock";

/// Resolved writing target (a LaTeX manuscript project or a standalone `.bib`
/// file) with all discovered `.tex` and `.bib` files strictly clamped inside
/// the active vault.
#[derive(Debug, Clone)]
pub struct AuditProject {
    pub vault: PathBuf,
    pub dir: PathBuf,
    /// Root `.tex` file, or the standalone `.bib` file when `standalone_bib` is true.
    pub main: PathBuf,
    pub standalone_bib: bool,
    /// Project `.tex` files in `\input` document order (empty for standalone `.bib`).
    pub tex: Vec<PathBuf>,
    /// Project `.bib` files in declaration order (clamped inside `vault`).
    pub bib: Vec<PathBuf>,
}

impl AuditProject {
    /// Resolve a vault-relative `.tex` (or `.ltx`) manuscript file — including
    /// `\input` chapters and `\documentclass[…]{subfiles}` children — or a
    /// standalone `.bib` file.
    pub fn resolve(vault: &Path, target_rel: &str) -> Result<Self, AppError> {
        let rel = crate::fs::sanitize_vault_rel(target_rel)
            .map_err(|_| AppError::message("invalid writing audit target path"))?;
        if rel.is_empty() {
            return Err(AppError::message("writing audit target path is empty"));
        }
        let target = normalize_lexical(&vault.join(&rel));
        if !is_inside_vault(vault, &target) {
            return Err(AppError::message(
                "writing audit target escapes the active vault",
            ));
        }
        if !target.is_file() {
            return Err(AppError::message("writing audit target does not exist"));
        }

        if has_ext(&target, "bib") {
            let dir = target.parent().unwrap_or(vault).to_path_buf();
            return Ok(Self {
                vault: vault.to_path_buf(),
                dir,
                main: target.clone(),
                standalone_bib: true,
                tex: Vec::new(),
                bib: vec![target],
            });
        }

        if !has_ext(&target, "tex") && !has_ext(&target, "ltx") {
            return Err(AppError::message(
                "citation audit expects a .tex or .bib file",
            ));
        }

        // Resolve subfiles / `\input` chapters to their project root unless
        // `target` is already the manifest-declared main file.
        let main = if writing::project_directory_for_main(vault, &target).is_some() {
            target
        } else {
            let resolved = compile::root::resolve_root(&target, Some(vault));
            let candidate = normalize_lexical(Path::new(&resolved.root_path));
            if candidate.is_file() && is_inside_vault(vault, &candidate) {
                candidate
            } else {
                target
            }
        };

        let dir = writing::project_directory_for_main(vault, &main)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| main.parent().unwrap_or(vault).to_path_buf());

        let (raw_tex, raw_bib) = compile::project::project_files(&main, &dir);
        let main_rel = vault_rel_string(vault, &main);

        let mut tex: Vec<PathBuf> = Vec::new();
        let mut seen_tex: HashSet<String> = HashSet::new();
        // Keep `main` first so document-order claims start at the root.
        if let Some(key) = main_rel.clone() {
            seen_tex.insert(key.to_ascii_lowercase());
            tex.push(main.clone());
        }
        for p in raw_tex {
            let path = normalize_lexical(Path::new(&p));
            if !path.is_file() || !is_inside_vault(vault, &path) {
                continue;
            }
            let Some(key) = vault_rel_string(vault, &path) else {
                continue;
            };
            if seen_tex.insert(key.to_ascii_lowercase()) {
                tex.push(path);
            }
        }

        let mut bib: Vec<PathBuf> = Vec::new();
        let mut seen_bib: HashSet<String> = HashSet::new();
        for p in raw_bib {
            let path = normalize_lexical(Path::new(&p));
            if !path.is_file() || !is_inside_vault(vault, &path) {
                continue;
            }
            let Some(key) = vault_rel_string(vault, &path) else {
                continue;
            };
            if seen_bib.insert(key.to_ascii_lowercase()) {
                bib.push(path);
            }
        }
        if bib.is_empty() {
            // Legacy vaults may place `main.tex` directly under `thesis/`.
            // Cap depth at 1 there so we never vacuum `.bib` files belonging
            // to sibling project subdirectories.
            let max_depth = if is_thesis_shelf_root(vault, &dir) {
                1
            } else {
                12
            };
            for path in walk_bib(&dir, max_depth) {
                if !is_inside_vault(vault, &path) {
                    continue;
                }
                if let Some(key) = vault_rel_string(vault, &path) {
                    if seen_bib.insert(key.to_ascii_lowercase()) {
                        bib.push(path);
                    }
                }
            }
        }

        Ok(Self {
            vault: vault.to_path_buf(),
            dir,
            main,
            standalone_bib: false,
            tex,
            bib,
        })
    }

    /// Stable, collision-free vault-relative key for this target.
    pub fn target_rel(&self) -> String {
        self.rel(&self.main)
    }

    /// Deterministic directory name under `{vault}/.agentero/writing-audit/`.
    pub fn target_key(&self) -> String {
        let digest = Sha256::digest(self.target_rel().to_ascii_lowercase().as_bytes());
        hex::encode(&digest[..8])
    }

    pub fn storage_dir(&self) -> PathBuf {
        self.vault
            .join(".agentero")
            .join(WRITING_AUDIT_ROOT)
            .join(self.target_key())
    }

    pub fn sidecar_path(&self) -> PathBuf {
        self.storage_dir().join(AUDIT_SIDECAR_FILE)
    }

    pub fn evidence_dir(&self) -> PathBuf {
        self.storage_dir().join(EVIDENCE_DIR)
    }

    /// Acquire an exclusive advisory file lock for this target's sidecar and
    /// evidence directory so concurrent Tier-1, Tier-2, correction, and
    /// attachment writes never clobber one another.
    pub fn lock(&self) -> Result<fs::File, AppError> {
        let dir = self.storage_dir();
        fs::create_dir_all(&dir)?;
        let path = dir.join(LOCK_FILE);
        if path.is_symlink() {
            return Err(AppError::message("invalid writing audit lock"));
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path)?;
        file.lock()?;
        Ok(file)
    }

    /// Vault-relative POSIX path for display and navigation.
    pub fn rel(&self, path: &Path) -> String {
        vault_rel_string(&self.vault, path).unwrap_or_else(|| {
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_string()
        })
    }

    /// Whether `path` is a safe regular `.bib` file inside this vault that
    /// `apply_correction` is allowed to overwrite.
    pub fn is_writable_bib(&self, path: &Path) -> bool {
        if !has_ext(path, "bib") || !path.is_file() {
            return false;
        }
        if path
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return false;
        }
        is_inside_vault(&self.vault, path)
    }

    /// Parse all bibliography entries for this target (`.bib` files first,
    /// falling back to inline `\begin{thebibliography}` when no `.bib` entries
    /// exist) and attach local library matches.
    pub fn cite_sidecar(&self) -> CiteSidecar {
        let mut drafts: Vec<RefDraft> = Vec::new();
        let mut mode = "none";
        let mut seen = HashSet::new();

        for file in &self.bib {
            let Ok(text) = fs::read_to_string(file) else {
                continue;
            };
            for entry in bib::parse(&text) {
                if seen.insert(entry.key.to_ascii_lowercase()) {
                    drafts.push(refs::draft_from_bib(&entry));
                }
            }
        }
        if !drafts.is_empty() {
            mode = "bib";
        } else {
            let mut anonymous_seq = 0usize;
            for file in &self.tex {
                let Ok(raw) = fs::read_to_string(file) else {
                    continue;
                };
                let uncommented = blank_comments(&raw);
                let Some(body) = bbl::extract_thebibliography(&uncommented) else {
                    continue;
                };
                for mut draft in bbl::parse(body) {
                    draft.source = "tex";
                    let dedup_key = match draft
                        .key
                        .as_deref()
                        .map(str::trim)
                        .filter(|k| !k.is_empty())
                    {
                        Some(k) => k.to_ascii_lowercase(),
                        None => {
                            anonymous_seq += 1;
                            format!("__anon_{anonymous_seq}")
                        }
                    };
                    if seen.insert(dedup_key) {
                        drafts.push(draft);
                    }
                }
            }
            if !drafts.is_empty() {
                mode = "tex";
            }
        }

        let mut citations: Vec<refs::Citation> = drafts
            .iter()
            .enumerate()
            .map(|(i, d)| refs::citation_from_draft(d, i, false, d.source.to_string()))
            .collect();
        if let Ok(catalog) = papers::list_all(&self.vault) {
            refs::attach_local_matches(&mut citations, &catalog, "");
        }
        CiteSidecar {
            schema_version: refs::SCHEMA_VERSION,
            source: CiteSource {
                mode: mode.into(),
                generated_at: crate::time::now_rfc3339_millis(),
                fingerprint: String::new(),
            },
            citations,
            messages: Vec::new(),
        }
    }
}

/// Replace `% …` comments with spaces (preserving `\%` and every newline) so
/// byte offsets and line numbers remain identical to the original source.
pub(crate) fn blank_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let (body, nl) = match line.strip_suffix('\n') {
            Some(stripped) => (stripped, "\n"),
            None => (line, ""),
        };
        let (body, cr) = match body.strip_suffix('\r') {
            Some(stripped) => (stripped, "\r"),
            None => (body, ""),
        };
        let mut escaped = false;
        let mut cut = body.len();
        for (idx, ch) in body.char_indices() {
            if ch == '%' && !escaped {
                cut = idx;
                break;
            }
            escaped = ch == '\\' && !escaped;
        }
        out.push_str(&body[..cut]);
        for _ in cut..body.len() {
            out.push(' ');
        }
        out.push_str(cr);
        out.push_str(nl);
    }
    out
}

/// Blank `span` into `out` while preserving exact byte length and every `\n`.
/// When `boundary` is true, writes [`BOUNDARY_SENTINEL`] at the first
/// non-newline byte so sentence scanning stops cleanly across removed blocks.
pub(crate) fn blank_span(out: &mut String, span: &str, boundary: bool) {
    let mut marked = !boundary;
    for &b in span.as_bytes() {
        if b == b'\n' || b == b'\r' {
            out.push(b as char);
        } else if !marked {
            out.push(BOUNDARY_SENTINEL as char);
            marked = true;
        } else {
            out.push(' ');
        }
    }
}

/// 1-based line number containing `byte_offset`.
pub(crate) fn line_at(text: &str, byte_offset: usize) -> usize {
    let capped = byte_offset.min(text.len());
    text.as_bytes()[..capped]
        .iter()
        .filter(|&&b| b == b'\n')
        .count()
        + 1
}

pub(crate) fn has_ext(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(expected))
}

fn is_thesis_shelf_root(vault: &Path, dir: &Path) -> bool {
    vault_rel_string(vault, dir).is_some_and(|rel| rel.eq_ignore_ascii_case("thesis"))
}

fn walk_bib(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for entry in WalkDir::new(root)
        .max_depth(max_depth)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            !e.file_name().to_string_lossy().starts_with('.')
        })
        .flatten()
    {
        if entry.file_type().is_file() && has_ext(entry.path(), "bib") {
            out.push(normalize_lexical(entry.path()));
        }
    }
    out.sort();
    out
}

pub(crate) fn vault_rel_string(vault: &Path, path: &Path) -> Option<String> {
    crate::fs::vault_relative(vault, &path.to_string_lossy())
}

pub(crate) fn is_inside_vault(vault: &Path, path: &Path) -> bool {
    let Some(rel) = vault_rel_string(vault, path) else {
        return false;
    };
    if rel.is_empty() {
        return false;
    }
    // Also verify canonicalized path when the file exists on disk so symlinks
    // cannot escape the vault boundary.
    if let (Ok(canon_vault), Ok(canon_path)) = (fs::canonicalize(vault), fs::canonicalize(path)) {
        return canon_path.starts_with(&canon_vault);
    }
    true
}

fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_standalone_bib_and_stores_sidecar_outside_project() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        let bib = vault.join("thesis/draft/refs.bib");
        fs::create_dir_all(bib.parent().unwrap()).unwrap();
        fs::write(
            &bib,
            "@article{mae2022, title={Masked Autoencoders}, author={He, Kaiming}, date={2022-06-01}, eprint={2111.06377}}\n",
        )
        .unwrap();

        let project = AuditProject::resolve(vault, "thesis/draft/refs.bib").unwrap();
        assert!(project.standalone_bib);
        assert!(project.tex.is_empty());
        assert_eq!(project.bib.len(), 1);
        assert!(project
            .sidecar_path()
            .starts_with(vault.join(".agentero/writing-audit")));
        assert!(!project.sidecar_path().starts_with(vault.join("thesis")));

        let sidecar = project.cite_sidecar();
        assert_eq!(sidecar.citations.len(), 1);
        assert_eq!(sidecar.citations[0].metadata.year, Some(2022));
        assert_eq!(
            sidecar.citations[0].metadata.arxiv_id.as_deref(),
            Some("2111.06377")
        );
    }

    #[test]
    fn rejects_bibliography_and_input_paths_escaping_vault() {
        let outer = tempfile::tempdir().unwrap();
        let vault = outer.path().join("vault");
        let secret_bib = outer.path().join("secret.bib");
        fs::create_dir_all(vault.join("thesis/p")).unwrap();
        fs::write(&secret_bib, "@article{leak, title={Secret}}\n").unwrap();
        fs::write(
            vault.join("thesis/p/main.tex"),
            format!(
                "\\documentclass{{article}}\n\\bibliography{{../../../secret,{}}}\n",
                secret_bib.display()
            ),
        )
        .unwrap();

        let project = AuditProject::resolve(&vault, "thesis/p/main.tex").unwrap();
        assert!(
            project.bib.is_empty(),
            "escaping bib must be rejected: {:?}",
            project.bib
        );
    }

    #[test]
    fn two_manuscripts_in_same_folder_get_distinct_storage_keys() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        fs::create_dir_all(vault.join("thesis/paper")).unwrap();
        fs::write(
            vault.join("thesis/paper/main.tex"),
            "\\documentclass{article}\n",
        )
        .unwrap();
        fs::write(
            vault.join("thesis/paper/supplement.tex"),
            "\\documentclass{article}\n",
        )
        .unwrap();

        let p1 = AuditProject::resolve(vault, "thesis/paper/main.tex").unwrap();
        let p2 = AuditProject::resolve(vault, "thesis/paper/supplement.tex").unwrap();
        assert_ne!(p1.sidecar_path(), p2.sidecar_path());
        assert_ne!(p1.evidence_dir(), p2.evidence_dir());
    }

    #[test]
    fn resolves_subfile_chapter_to_project_root() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        fs::create_dir_all(vault.join("thesis/paper/sections")).unwrap();
        fs::write(
            vault.join("thesis/paper/main.tex"),
            "\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\bibliography{refs}\n\\end{document}\n",
        )
        .unwrap();
        fs::write(
            vault.join("thesis/paper/sections/intro.tex"),
            "Intro cites \\cite{mae}.\n",
        )
        .unwrap();
        fs::write(
            vault.join("thesis/paper/refs.bib"),
            "@article{mae, title={MAE}}\n",
        )
        .unwrap();

        let project = AuditProject::resolve(vault, "thesis/paper/sections/intro.tex").unwrap();
        assert_eq!(project.target_rel(), "thesis/paper/main.tex");
        assert_eq!(project.bib.len(), 1);
    }
}
