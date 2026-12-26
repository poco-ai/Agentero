//! Bibliography citation audit for the user's writing workspace:
//! - Verify every `.bib` (or inline `thebibliography`) entry against
//!   Crossref / OpenAlex / arXiv / Semantic Scholar / web URL checks
//! - Local bibliography hygiene (`missing-key`, `duplicate-key`, `unused-entry`)
//!   surfaced in editor diagnostics, the Problems popover, and a lightweight
//!   alert banner
//!
//! All derived audit artifacts live under `{vault}/.agentero/writing-audit/<key>/`
//! so manuscript repositories and GitHub/Overleaf sync remain untouched.

pub mod check;
mod cloud;
pub mod source;
pub mod structure;

pub use check::{
    check_citations, citation_fingerprint, read_check_sidecar, CheckHooks, CitationCheckEntry,
    CitationCheckIssue, CitationCheckSidecar, CitationCheckSummary, MatchedRecord,
};
pub use source::AuditProject;
pub use structure::{BibEntrySite, StructureFinding};

use std::path::Path;

use crate::error::AppError;

pub use crate::features::paper::analyze::refs::Citation;

pub const AUDIT_SIDECAR_FILE: &str = "citation-audit.json";

/// Complete writing-audit snapshot for one manuscript or standalone `.bib`.
#[derive(Debug, Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WritingAudit {
    /// Vault-relative path of the resolved root `.tex` or standalone `.bib`.
    pub tex_path: String,
    pub project_path: String,
    pub standalone_bib: bool,
    pub citations: Vec<Citation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidecar: Option<CitationCheckSidecar>,
    pub structure: Vec<StructureFinding>,
    /// Where each entry sits in its `.bib` file, for jump-to-source.
    pub entry_sites: Vec<BibEntrySite>,
}

pub fn read_audit(vault: &Path, target_rel: &str) -> Result<WritingAudit, AppError> {
    let project = AuditProject::resolve(vault, target_rel)?;
    let citations = project.cite_sidecar().citations;
    let structure = structure::scan(&project, &citations);
    Ok(WritingAudit {
        tex_path: project.target_rel(),
        project_path: project.rel(&project.dir),
        standalone_bib: project.standalone_bib,
        citations,
        sidecar: read_check_sidecar(&project.sidecar_path()),
        structure,
        entry_sites: structure::entry_sites(&project),
    })
}

/// Patch one bibliography entry in its `.bib` file with a corrected BibTeX
/// rendering while preserving its key, extra user-authored fields (`pages`,
/// `volume`, `note`, …), and original line endings. Also invalidates the
/// entry's stale tier-1 verdict in `citation-audit.json` under the target lock.
pub fn apply_correction(
    vault: &Path,
    target_rel: &str,
    citation_id: &str,
    content: &str,
) -> Result<(), AppError> {
    let project = AuditProject::resolve(vault, target_rel)?;
    let _lock = project.lock()?;

    let citations = project.cite_sidecar().citations;
    let citation = citations
        .iter()
        .find(|c| c.id == citation_id)
        .ok_or_else(|| AppError::message("unknown bibliography entry"))?;
    let key = citation
        .raw_key
        .as_deref()
        .ok_or_else(|| AppError::message("this entry has no bibliography key"))?;

    let file = structure::bib_file_for(&project, key)
        .ok_or_else(|| AppError::message("cannot find the .bib file holding this entry"))?;
    if !project.is_writable_bib(file) {
        return Err(AppError::message(
            "refusing to write a bibliography file outside the active vault",
        ));
    }

    let text = std::fs::read_to_string(file)?;
    let (from, to) = structure::entry_span(&text, key)
        .ok_or_else(|| AppError::message("cannot locate this entry in the .bib file"))?;
    let merged = structure::merge_bib_entry(&text[from..to], content, key)?;

    let mut next = String::with_capacity(text.len() + merged.len());
    next.push_str(&text[..from]);
    next.push_str(&merged);
    next.push_str(&text[to..]);
    if !crate::fs::commit_text(file, Some(&text), &next)? {
        return Err(AppError::domain(
            "file_changed",
            "The .bib file changed on disk. Reopen it and apply the correction again.",
        ));
    }

    // Clear the now-stale tier-1 verdict for this entry so the UI stops
    // showing the pre-fix error badge and incremental re-runs re-verify it.
    let _ = check::invalidate_entry_verdict(&project.sidecar_path(), citation_id);
    Ok(())
}
