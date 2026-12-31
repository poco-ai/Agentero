//! Local library integration. Only an explicit, still-current choice may
//! change a paper. Search results and review text never enter catalog rows.
use super::{cache, forum_url, AppError, OpenReviewForum, OpenReviewKind};
use crate::features::paper::catalog::papers::{self, PaperRecord};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewLink {
    pub path: String,
    pub paper_id: String,
    pub title: String,
    pub added_at: String,
    pub forum_url: String,
}

fn changed() -> AppError {
    AppError::domain("openreview_paper_changed", "Paper or forum link changed")
}

pub fn link(vault: &Path, choice: OpenReviewLink) -> Result<PaperRecord, AppError> {
    let vault = vault.canonicalize()?;
    let (rel, target) = cache::resolve(&vault, &choice.path).ok_or_else(changed)?;
    let (id, _) = forum_url(&choice.forum_url).ok_or_else(super::unavailable)?;
    let _guard = target.begin(None)?;
    // Check the identity inside the transaction. A rename, a second window,
    // or a Zotero refresh may have won the race with the picker. Never mark
    // the rest of the bibliographic fields as manually edited.
    let updated = papers::mutate_paper(&vault, &rel, |paper| {
        if paper.id != choice.paper_id
            || paper.title != choice.title
            || paper.added_at != choice.added_at
            || cache::record_id(paper).is_some()
            || paper
                .openreview_url
                .as_ref()
                .is_some_and(|url| !url.trim().is_empty())
        {
            return Err(changed());
        }
        paper.openreview_url = Some(format!("https://openreview.net/forum?id={id}"));
        Ok(())
    })?;
    cache::preview::commit(&vault, &rel, &target, &id);
    Ok(updated)
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewSummary {
    pub path: String,
    pub url: String,
    pub fetched_at: String,
    pub venue: Option<String>,
    pub review_count: u32,
    pub ratings: Vec<String>,
    pub decision: Option<String>,
}

fn summarize(path: String, forum: OpenReviewForum) -> OpenReviewSummary {
    let mut summary = OpenReviewSummary {
        path,
        url: forum.url,
        venue: forum.venue,
        fetched_at: forum.fetched_at,
        review_count: 0,
        ratings: Vec::new(),
        decision: None,
    };
    for note in forum.notes {
        match note.kind {
            OpenReviewKind::Review => {
                summary.review_count += 1;
                if let Some(rating) = note.rating {
                    summary.ratings.push(rating);
                }
            }
            // Later decisions supersede earlier ones. Never infer an outcome
            // from a rating, a recommendation, or a venue label.
            OpenReviewKind::Decision if note.decision.is_some() => summary.decision = note.decision,
            _ => {}
        }
    }
    summary
}

pub fn cached_summaries(
    vault: &Path,
    paths: Vec<String>,
) -> Result<Vec<OpenReviewSummary>, AppError> {
    if paths.len() > 128 {
        return Err(AppError::message("Too many OpenReview paths"));
    }
    let vault = vault.canonicalize()?;
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let forum = cache::cached_for_list(&vault, &path)?;
            Some(summarize(path, forum))
        })
        .collect())
}
