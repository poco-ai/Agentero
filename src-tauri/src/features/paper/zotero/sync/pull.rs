//! Incremental Zotero → Vault pull (read-only; safe while Zotero is running).
//!
//! Scope: metadata fill (empty fields only, never overwrite), user-written
//! child notes → NOTES.md (idempotent append), PDF annotations → `marks/annotations.json`.
//! New Zotero items are NOT imported here (that is migration's job); Zotero
//! deletions never remove vault papers.

use super::link::{self, MatchedBy};
use super::{file_newer_than, parse_dt};
use crate::core::error::AppError;
use crate::features::paper::catalog::papers;
use crate::features::paper::import::map_zotero_item_to_record;
use crate::features::paper::zotero::codec;
use crate::features::paper::zotero::db::{
    append_markdown_blocks, paper_pdf_file, persist_zotero_highlights, SyncItem,
};
use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Copy)]
pub struct PullOptions {
    pub metadata: bool,
    pub notes: bool,
    pub annotations: bool,
}

/// One paper where both sides changed since the last sync; notes pull is
/// skipped for it and the user decides.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflict {
    pub paper_path: String,
    pub title: String,
    pub reason: String,
}

#[derive(Debug, Default)]
pub struct PullReport {
    pub linked: usize,
    pub unlinked: usize,
    pub metadata_filled: usize,
    pub notes_added: usize,
    pub annotations_added: usize,
    pub linkage_backfilled: usize,
    pub conflicts: Vec<SyncConflict>,
}

/// Pull changes from already-read Zotero items into linked vault papers.
pub(crate) fn pull(
    vault: &Path,
    items: &[SyncItem],
    opts: &PullOptions,
    progress: impl Fn(usize, usize),
) -> Result<PullReport, AppError> {
    let index = link::build_catalog_index(vault)?;
    let mut report = PullReport::default();
    let total = items.len();

    for (idx, item) in items.iter().enumerate() {
        progress(idx, total);
        // Items without a title cannot map to a paper.
        let Ok(meta) = map_zotero_item_to_record(&item.json) else {
            report.unlinked += 1;
            continue;
        };
        let Some(linked) = index.find(
            item.item_id,
            meta.doi.as_deref(),
            meta.arxiv_id.as_deref(),
            &meta.title,
        ) else {
            report.unlinked += 1;
            continue;
        };
        report.linked += 1;

        let record = &linked.record;

        let notes_path = vault.join(&record.path).join("NOTES.md");
        let watermark = record.zotero_last_synced.clone();

        // Self-heal before anything else: earlier versions leaked our own
        // pushed notes back into NOTES.md as escaped garbage blocks. Removing
        // them here makes every future sync start from a clean file.
        if opts.notes {
            let raw = fs::read_to_string(&notes_path).unwrap_or_default();
            let cleaned = codec::strip_leaked_sync_blocks(&raw);
            if cleaned != raw {
                let _ = fs::write(&notes_path, cleaned);
            }
        }
        let vault_changed = file_newer_than(&notes_path, watermark.as_deref());

        if opts.notes {
            let fresh_notes: Vec<String> = item
                .notes
                .iter()
                // Never re-import our own sync notes — in ANY damage state
                // (intact markers, Zotero-escaped, Markdown-escaped).
                .filter(|n| !codec::looks_like_sync_note(&n.html))
                .map(|n| codec::html_to_markdown(&n.html))
                .filter(|s| !s.is_empty())
                .collect();
            if !fresh_notes.is_empty() {
                let zotero_changed = item.notes.iter().any(|n| {
                    !codec::looks_like_sync_note(&n.html)
                        && newer_than(n.date_modified.as_deref(), watermark.as_deref())
                });
                if watermark.is_some() && zotero_changed && vault_changed {
                    report.conflicts.push(SyncConflict {
                        paper_path: record.path.clone(),
                        title: record.title.clone(),
                        reason: "both Zotero notes and NOTES.md changed since last sync"
                            .to_string(),
                    });
                } else if notes_path.is_file() && append_markdown_blocks(&notes_path, &fresh_notes)
                {
                    report.notes_added += 1;
                }
            }
        }

        if opts.annotations && !item.annotations.is_empty() {
            let paper_dir = vault.join(&record.path);
            if let Some(pdf) = paper_pdf_file(&paper_dir) {
                if persist_zotero_highlights(&paper_dir, &pdf, &item.annotations) > 0 {
                    report.annotations_added += 1;
                }
            }
        }

        // Advance the watermark so the next pull starts from here.
        papers::mutate_paper_if_changed(vault, &record.path, |current| {
            let mut changed = false;
            if linked.matched_by != MatchedBy::ZoteroId && current.zotero_item_id.is_none() {
                current.zotero_item_id = Some(item.item_id);
                report.linkage_backfilled += 1;
                changed = true;
            }
            if opts.metadata && fill_metadata(current, &meta) {
                report.metadata_filled += 1;
                changed = true;
            }
            let synced_at = now_iso();
            if current.zotero_last_synced.as_ref() != Some(&synced_at) {
                current.zotero_last_synced = Some(synced_at);
                changed = true;
            }
            Ok(changed)
        })?;
    }
    progress(total, total);
    Ok(report)
}

/// Fill empty catalog fields from Zotero metadata; never overwrite values.
fn fill_metadata(record: &mut papers::PaperRecord, meta: &papers::PaperRecord) -> bool {
    let mut changed = false;
    macro_rules! fill {
        ($field:expr, $value:expr) => {
            if $field.is_none() || $field.as_deref().map(str::trim) == Some("") {
                if let Some(v) = $value {
                    let v = v.trim();
                    if !v.is_empty() {
                        $field = Some(v.to_string());
                        changed = true;
                    }
                }
            }
        };
    }
    if record.year.is_none() && meta.year.is_some() {
        record.year = meta.year;
        changed = true;
    }
    fill!(record.doi, meta.doi.as_deref());
    fill!(record.arxiv_id, meta.arxiv_id.as_deref());
    fill!(record.abstract_text, meta.abstract_text.as_deref());
    fill!(record.isbn, meta.isbn.as_deref());
    fill!(record.issn, meta.issn.as_deref());
    fill!(record.pmid, meta.pmid.as_deref());
    changed |= record.fill_publication_metadata(
        meta.publication.as_deref(),
        meta.journal_abbreviation.as_deref(),
    );
    fill!(record.volume, meta.volume.as_deref());
    fill!(record.issue, meta.issue.as_deref());
    fill!(record.pages, meta.pages.as_deref());
    fill!(record.publisher, meta.publisher.as_deref());
    fill!(record.date, meta.date.as_deref());
    if record.creators.is_none() && meta.creators.is_some() {
        record.creators = meta.creators.clone();
        changed = true;
    }
    if record.zotero_item_type.as_deref() != meta.zotero_item_type.as_deref()
        && meta.zotero_item_type.is_some()
    {
        record.zotero_item_type = meta.zotero_item_type.clone();
        changed = true;
    }
    changed
}

fn now_iso() -> String {
    crate::core::time::now_rfc3339_millis()
}

/// True when `a` parses to a later instant than `b` (missing/unparseable → false).
fn newer_than(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else {
        return b.is_none() && a.is_some();
    };
    match (parse_dt(a), parse_dt(b)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_only_empty_fields() {
        let mut record = papers::PaperRecord {
            path: "papers/x".into(),
            id: "x".into(),
            paper_type: papers::PaperKind::Doi,
            title: "T".into(),
            authors: vec![],
            creators: None,
            year: Some(2020),
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: Some("10.1/keep".into()),
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            journal_abbreviation: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: Some("https://openreview.net/forum?id=keep".into()),
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        let mut meta = papers::PaperRecord::local_pdf("x".into(), "T".into());
        meta.paper_type = papers::PaperKind::Doi;
        meta.year = Some(2021);
        meta.date = Some("2021-05-01".into());
        meta.abstract_text = Some("abstract".into());
        meta.arxiv_id = Some("1706.03762".into());
        meta.doi = Some("10.1/new".into());
        meta.publication = Some("Nature".into());
        meta.zotero_item_type = Some("journalArticle".into());
        meta.openreview_url = Some("https://openreview.net/forum?id=other".into());
        assert!(fill_metadata(&mut record, &meta));
        // Existing values are never overwritten.
        assert_eq!(record.year, Some(2020));
        assert_eq!(record.doi.as_deref(), Some("10.1/keep"));
        assert_eq!(
            record.openreview_url.as_deref(),
            Some("https://openreview.net/forum?id=keep")
        );
        // Empty fields are filled.
        assert_eq!(record.arxiv_id.as_deref(), Some("1706.03762"));
        assert_eq!(record.abstract_text.as_deref(), Some("abstract"));
        assert_eq!(record.publication.as_deref(), Some("Nature"));
    }

    #[test]
    fn parses_zotero_and_rfc3339_dates() {
        assert!(parse_dt("2026-01-02 03:04:05").is_some());
        assert!(parse_dt("2026-01-02T03:04:05Z").is_some());
        assert!(newer_than(
            Some("2026-01-02 03:04:06"),
            Some("2026-01-02T03:04:05Z")
        ));
        assert!(!newer_than(
            Some("2026-01-01 00:00:00"),
            Some("2026-01-02T00:00:00Z")
        ));
        // No watermark → anything dated counts as newer.
        assert!(newer_than(Some("2020-01-01 00:00:00"), None));
    }

    #[test]
    fn pull_fills_abbreviation_without_overwriting_a_manual_edit_after_indexing() {
        let root = tempfile::tempdir().unwrap();
        let vault = root.path();
        let path = "papers/review";
        fs::create_dir_all(vault.join(path)).unwrap();
        let mut record =
            papers::PaperRecord::local_pdf("review".into(), "Review".into()).at_path(path);
        record.doi = Some("10.1103/PhysRevB.103.224505".into());
        record.publication = Some("Physical Review B".into());
        papers::upsert_paper(vault, &record).unwrap();
        let item = SyncItem {
            item_id: 10,
            json: serde_json::json!({
                "itemType": "journalArticle", "title": "Review", "DOI": "10.1103/PhysRevB.103.224505",
                "publicationTitle": "Physical Review B", "journalAbbreviation": "Phys. Rev. B"
            }),
            notes: vec![],
            annotations: vec![],
        };
        let options = PullOptions {
            metadata: true,
            notes: false,
            annotations: false,
        };
        let report = pull(vault, std::slice::from_ref(&item), &options, |index, _| {
            if index == 0 {
                papers::update_meta(
                    vault,
                    path,
                    &papers::PaperMetaPatch {
                        journal_abbreviation: Some("PRB".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
            }
        })
        .unwrap();
        assert_eq!(report.linked, 1);
        let current = papers::get_by_path(vault, path).unwrap().unwrap();
        assert_eq!(current.journal_abbreviation.as_deref(), Some("PRB"));

        papers::update_meta(
            vault,
            path,
            &papers::PaperMetaPatch {
                journal_abbreviation: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            pull(vault, &[item], &options, |_, _| {})
                .unwrap()
                .metadata_filled,
            1
        );
        let current = papers::get_by_path(vault, path).unwrap().unwrap();
        assert_eq!(
            current.journal_abbreviation.as_deref(),
            Some("Phys. Rev. B")
        );
    }
}
