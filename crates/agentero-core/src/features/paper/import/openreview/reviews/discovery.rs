//! Public submission search is deliberately independent of the reader's
//! account. An index hit is a possible forum, never evidence of a review.
use super::{field, public, unavailable, valid_note_id, venue_label, AppError, StatusCode, Value};
use serde::Serialize;
use std::collections::HashSet;

const PAGE_SIZE: usize = 40;

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewCandidate {
    pub url: String,
    pub title: String,
    pub authors: Vec<String>,
    pub venue: Option<String>,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewSearchPage {
    pub candidates: Vec<OpenReviewCandidate>,
    pub next_offset: Option<u32>,
}

fn candidate(note: &Value) -> Option<OpenReviewCandidate> {
    let id = note["id"].as_str()?;
    if !public(note, false) || note["forum"] != id || !valid_note_id(id, "") {
        return None;
    }
    // Search also indexes DBLP, Crossref and ORCID records for the very
    // same paper. Only a submission can own a conference discussion.
    let invitations = note["invitations"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(note.get("invitation"));
    if !invitations.filter_map(Value::as_str).any(|invitation| {
        let name = invitation.rsplit('/').next().unwrap_or_default();
        name.eq_ignore_ascii_case("submission") || name.ends_with("_Submission")
    }) {
        return None;
    }

    let authors = &note["content"]["authors"];
    let authors = authors
        .get("value")
        .unwrap_or(authors)
        .as_array()
        .filter(|_| public(authors, true))
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("anonymous"))
        .map(str::to_owned)
        .collect();
    Some(OpenReviewCandidate {
        url: format!("https://openreview.net/forum?id={id}"),
        title: field(note, &["title"])?,
        authors,
        venue: venue_label(note),
    })
}

fn parse_page(data: &Value, offset: u32) -> Result<OpenReviewSearchPage, AppError> {
    let notes = data["notes"].as_array().ok_or_else(unavailable)?;
    let mut seen = HashSet::new();
    let candidates = notes
        .iter()
        .take(PAGE_SIZE)
        .filter_map(candidate)
        .filter(|paper| seen.insert(paper.url.clone()))
        .collect();
    // Offset counts raw search hits, including the records filtered out above.
    let next = offset.saturating_add(PAGE_SIZE as u32);
    let next_offset = (notes.len() >= PAGE_SIZE
        && data["count"]
            .as_u64()
            .is_none_or(|total| total > u64::from(next)))
    .then_some(next);
    Ok(OpenReviewSearchPage {
        candidates,
        next_offset,
    })
}

pub async fn search(
    term: &str,
    by_author: bool,
    group: &str,
    offset: u32,
) -> Result<OpenReviewSearchPage, AppError> {
    let term = term.trim();
    let group = group.trim();
    if term.is_empty() || term.chars().count() > 512 || group.chars().count() > 128 {
        return Err(unavailable());
    }
    let response = super::super::api_client()
        .map_err(|_| unavailable())?
        .get(format!("{}/notes/search", super::API_ORIGIN))
        .query(&[
            ("term", term),
            ("content", if by_author { "authors" } else { "all" }),
            ("group", if group.is_empty() { "all" } else { group }),
            ("source", "forum"),
            ("limit", &PAGE_SIZE.to_string()),
            ("offset", &offset.to_string()),
        ])
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| unavailable())?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err(super::rate_limited());
    }
    let response = super::check_access(response, false)?;
    if !response.status().is_success() {
        return Err(unavailable());
    }
    parse_page(&response.json().await.map_err(|_| unavailable())?, offset)
}
