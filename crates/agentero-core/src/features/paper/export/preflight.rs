//! Export preflight: per-entry warnings that explain (but never block) an
//! export. Shared by the GUI export panel, CLI `--json` and MCP, so the same
//! issues are reported everywhere.

use serde::{Deserialize, Serialize};

/// Required-field gaps (issue's field names: `author`, `title`, `journal`,
/// `venue`, `year`, `eprint`, `publisher`).
pub const CODE_MISSING_FIELDS: &str = "missing_fields";
/// Citekey collision — `renamed_key` carries the `-a`/`-b`… resolution.
pub const CODE_KEY_CONFLICT: &str = "key_conflict";
/// Same DOI or arXiv id as another entry (`other_path`); reported, never
/// silently dropped.
pub const CODE_DUPLICATE: &str = "duplicate";
/// Unknown Zotero item type, downgraded to `@misc` (`fields[0]` = the type).
pub const CODE_UNKNOWN_TYPE: &str = "unknown_type";
/// HTML entities / control characters decoded on export (`fields`).
pub const CODE_CLEANED_FIELD: &str = "cleaned_field";

/// One preflight finding. `fields` carries a per-code payload (missing field
/// names, cleaned field names, the unknown type, `doi`/`arxiv` for
/// duplicates); `message` is a stable English sentence for CLI/MCP output.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportIssueItem {
    /// Vault-relative paper folder, for locating the row.
    pub path: String,
    /// Display title (may be empty).
    pub title: String,
    /// One of the `CODE_*` constants.
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<String>,
    /// `key_conflict`: the renamed citekey actually written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renamed_key: Option<String>,
    /// `duplicate`: path of the entry this one duplicates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_path: Option<String>,
}

/// An entry skipped from the export entirely (no title **and** no author —
/// no citable handle). Listed so nothing disappears silently.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkippedPaper {
    pub path: String,
    pub title: String,
}

/// Preflight summary attached to every export result.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PreflightReport {
    /// Entries written into the export.
    pub exportable: usize,
    /// Entries left out (see [`SkippedPaper`]).
    #[serde(default)]
    pub skipped: Vec<SkippedPaper>,
    #[serde(default)]
    pub warnings: Vec<ExportIssueItem>,
}

/// Required fields per Zotero item type (issue table: article needs
/// author/title/journal/year; inproceedings adds venue; arXiv needs eprint).
fn required_fields(zotero_type: &str) -> &'static [&'static str] {
    match zotero_type {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => {
            &["author", "title", "journal", "year"]
        }
        "conferencePaper" | "bookSection" => &["author", "title", "venue", "year"],
        "preprint" => &["author", "title", "year", "eprint"],
        "book" | "thesis" | "report" => &["author", "title", "publisher", "year"],
        _ => &["author", "title"],
    }
}

fn field_present(
    record: &crate::features::paper::catalog::papers::PaperRecord,
    authors: &[super::AuthorName],
    field: &str,
) -> bool {
    match field {
        "author" => !authors.is_empty(),
        "title" => !record.title.trim().is_empty(),
        "journal" | "venue" => record
            .publication
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty()),
        "publisher" => record
            .publisher
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty()),
        "year" => super::year_of(record).is_some(),
        "eprint" => record
            .arxiv_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty()),
        _ => true,
    }
}

/// Missing required fields for one row, in declaration order; `None` when
/// complete.
pub(super) fn missing_fields(
    record: &crate::features::paper::catalog::papers::PaperRecord,
    authors: &[super::AuthorName],
    zotero_type: &str,
) -> Option<Vec<String>> {
    let missing: Vec<String> = required_fields(zotero_type)
        .iter()
        .filter(|f| !field_present(record, authors, f))
        .map(|f| f.to_string())
        .collect();
    (!missing.is_empty()).then_some(missing)
}

/// Flag later entries that share a DOI or arXiv id with an earlier one
/// (normalized, case-insensitive; an arXiv DataCite DOI counts as the same
/// arXiv id). Both entries stay in the export.
pub(super) fn flag_duplicates(entries: &mut [super::PreparedEntry]) {
    use crate::features::paper::citations::{arxiv_id_from_doi, normalize_arxiv_id, normalize_doi};
    use std::collections::HashMap;
    let mut first_by_doi: HashMap<String, String> = HashMap::new();
    let mut first_by_arxiv: HashMap<String, String> = HashMap::new();
    for e in entries.iter_mut() {
        let r = &e.record;
        let doi = r.doi.as_deref().and_then(normalize_doi);
        if let Some(ref doi) = doi {
            if let Some(other) = first_by_doi.get(doi) {
                if !e.warnings.iter().any(|w| w.code == CODE_DUPLICATE) {
                    e.warnings.push(ExportIssueItem {
                        path: r.path.clone(),
                        title: r.title.trim().to_string(),
                        code: CODE_DUPLICATE.into(),
                        message: format!("same DOI ({doi}) as {other}"),
                        fields: vec!["doi".into()],
                        renamed_key: None,
                        other_path: Some(other.clone()),
                    });
                }
            } else {
                first_by_doi.insert(doi.clone(), r.path.clone());
            }
        }
        // arXiv identity: the stored id, or the one encoded in a DataCite DOI.
        let arxiv = r
            .arxiv_id
            .as_deref()
            .and_then(normalize_arxiv_id)
            .or_else(|| doi.as_deref().and_then(arxiv_id_from_doi));
        if let Some(aid) = arxiv {
            if let Some(other) = first_by_arxiv.get(&aid) {
                if !e.warnings.iter().any(|w| w.code == CODE_DUPLICATE) {
                    e.warnings.push(ExportIssueItem {
                        path: r.path.clone(),
                        title: r.title.trim().to_string(),
                        code: CODE_DUPLICATE.into(),
                        message: format!("same arXiv id ({aid}) as {other}"),
                        fields: vec!["arxiv".into()],
                        renamed_key: None,
                        other_path: Some(other.clone()),
                    });
                }
            } else {
                first_by_arxiv.insert(aid, r.path.clone());
            }
        }
    }
}
