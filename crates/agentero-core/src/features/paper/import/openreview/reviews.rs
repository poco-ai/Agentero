//! Read-only, on-demand view of a submission's public reviews and discussion.

use super::{cookie_header_for, send_with_account, API_ORIGIN};
use crate::error::AppError;
use crate::features::paper::import::{
    sources::openreview::{forum_url, venue_year},
    web_verify,
};
use futures_util::future::BoxFuture;
use reqwest::header::{HeaderValue, COOKIE};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::OnceLock;

mod cache;

// Read on demand so clearing the browser session immediately revokes it.
// The Host restricts this header to the public notes endpoint below.
type BrowserVerification = fn() -> BoxFuture<'static, Option<HeaderValue>>;
static BROWSER_VERIFICATION: OnceLock<BrowserVerification> = OnceLock::new();

pub fn install_browser_verification_provider(provider: BrowserVerification) {
    let _ = BROWSER_VERIFICATION.set(provider);
}

#[derive(Debug, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum OpenReviewAction {
    Open,
    Refresh,
    Verify,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewResult {
    pub forum: OpenReviewForum,
    pub cached: bool,
    pub cache_path: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenReviewForum {
    pub url: String,
    pub fetched_at: String,
    pub title: Option<String>,
    pub venue: Option<String>,
    pub notes: Vec<OpenReviewNote>,
}

#[derive(Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum OpenReviewKind {
    Review,
    MetaReview,
    Decision,
    AuthorResponse,
    ReviewerComment,
    Comment,
}

#[derive(Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenReviewNote {
    pub id: String,
    pub reply_to: Option<String>,
    pub kind: OpenReviewKind,
    /// Local number of the matching public review. Never expose a signature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_number: Option<u32>,
    pub rating: Option<String>,
    pub confidence: Option<String>,
    pub decision: Option<String>,
    pub summary: Option<String>,
    pub strengths: Option<String>,
    pub weaknesses: Option<String>,
    pub questions: Option<String>,
    pub text: Option<String>,
}

// Signed-in readers may see more than the public. Require explicit public
// visibility on every note. A field with no ACL inherits its note's readers.
fn public(value: &Value, inherit: bool) -> bool {
    let everyone = match value.get("readers") {
        Some(readers) => readers
            .as_array()
            .is_some_and(|r| r.iter().any(|v| v == "everyone")),
        None => inherit,
    };
    everyone
        && value["ddate"].is_null()
        && value
            .get("nonreaders")
            .is_none_or(|n| n.as_array().is_some_and(Vec::is_empty))
}

fn field(note: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        let field = note["content"].get(*key)?;
        if !public(field, true) {
            return None;
        }
        match field.get("value").unwrap_or(field) {
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        }
    })
}

// Venues may publish multiple sections on the same note. Apply the field
// visibility check to each section independently, preserving display order.
fn prose(note: &Value, keys: &[&str]) -> Option<String> {
    let mut parts = Vec::new();
    for key in keys {
        if let Some(text) = field(note, &[key]) {
            if !parts.contains(&text) {
                parts.push(text);
            }
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

fn venue_label(paper: &Value) -> Option<String> {
    let venue = field(paper, &["venue"]);
    let year = field(paper, &["year"])
        .filter(|s| s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit()))
        .or_else(|| {
            field(paper, &["venueid"])
                .as_deref()
                .and_then(venue_year)
                .map(str::to_owned)
        });
    match (venue, year) {
        // A venue label may already include the conference year, which
        // can differ from the submission year. Keep that label verbatim.
        (Some(label), Some(year))
            if !label
                .as_bytes()
                .windows(4)
                .any(|part| part.iter().all(u8::is_ascii_digit)) =>
        {
            Some(format!("{label} {year}"))
        }
        (label, year) => label.or(year),
    }
}

fn signature(note: &Value) -> Option<&str> {
    let [signature] = note["signatures"].as_array()?.as_slice() else {
        return None;
    };
    signature.as_str()
}

// Keep venue-specific anonymous group names in memory only. A public comment
// can also come from a chair or reader, regardless of which review it answers.
fn reviewer_signature(note: &Value) -> Option<&str> {
    let signature = signature(note)?;
    let (_, role) = signature.rsplit_once('/')?;
    let suffix = role
        .strip_prefix("Reviewer_")
        .or_else(|| role.strip_prefix("AnonReviewer"))?;
    (!suffix.is_empty()
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    .then_some(signature)
}

fn kind(note: &Value) -> Option<OpenReviewKind> {
    use OpenReviewKind::*;
    let invitations = note["invitations"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(note.get("invitation"));
    for invitation in invitations.filter_map(Value::as_str) {
        match invitation.rsplit('/').next()? {
            "Official_Review" | "Review" => return Some(Review),
            "Meta_Review" | "Metareview" => return Some(MetaReview),
            "Decision" | "Paper_Decision" => return Some(Decision),
            "Rebuttal" | "Author_Response" | "Author_Rebuttal" | "Author_Comment" => {
                return Some(AuthorResponse);
            }
            "Reviewer_Comment" | "Reviewer_Response" => return Some(ReviewerComment),
            "Official_Comment" | "Public_Comment" | "Comment" => {
                return Some(
                    if signature(note).is_some_and(|s| s.ends_with("/Authors")) {
                        AuthorResponse
                    } else if reviewer_signature(note).is_some() {
                        ReviewerComment
                    } else {
                        Comment
                    },
                );
            }
            _ => {}
        }
    }
    None
}

fn valid_note_id(id: &str, forum: &str) -> bool {
    !id.is_empty()
        && id != forum
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn review_note(note: &Value, forum: &str) -> Option<OpenReviewNote> {
    if note["forum"] != forum || !public(note, false) {
        return None;
    }
    let id = note["id"].as_str()?;
    if !valid_note_id(id, forum) {
        return None;
    }
    let kind = kind(note)?;
    let get = |keys: &[&str]| field(note, keys);
    let result = OpenReviewNote {
        id: id.into(),
        reply_to: note["replyto"]
            .as_str()
            .filter(|&p| p != forum)
            .map(str::to_owned),
        reviewer_number: None,
        rating: get(&[
            "rating",
            "recommendation",
            "overall_assessment",
            "overall_rating",
        ]),
        confidence: get(&["confidence", "reviewer_confidence"]),
        decision: if matches!(kind, OpenReviewKind::Decision) {
            get(&["decision"])
        } else {
            None
        },
        summary: prose(note, &["summary", "paper_summary", "summary_of_the_paper"]),
        strengths: get(&["strengths"]),
        weaknesses: get(&["weaknesses"]),
        questions: prose(note, &["questions", "questions_for_authors"]),
        text: prose(
            note,
            &[
                "review",
                "main_review",
                "strengths_and_weaknesses",
                "metareview",
                "meta_review",
                "comment",
                "rebuttal",
                "response",
                "author_response",
                "author_rebuttal",
                "author_comment",
                "reviewer_response",
                "reviewer_comment",
            ],
        ),
        kind,
    };
    // Some venues expose the note but restrict all of its review fields.
    [
        &result.rating,
        &result.confidence,
        &result.decision,
        &result.summary,
        &result.strengths,
        &result.weaknesses,
        &result.questions,
        &result.text,
    ]
    .iter()
    .any(|field| field.is_some())
    .then_some(result)
}

fn unavailable() -> AppError {
    AppError::domain("openreview_unavailable", "OpenReview forum unavailable")
}

fn not_public() -> AppError {
    AppError::domain(
        "openreview_not_public",
        "OpenReview discussion no longer public",
    )
}

fn parse(data: &Value, id: &str) -> Result<OpenReviewForum, AppError> {
    let paper = data["notes"]
        .as_array()
        .and_then(|notes| {
            notes
                .iter()
                .find(|n| n["id"] == id && n["forum"] == id && public(n, false))
        })
        .ok_or_else(not_public)?;
    let replies = paper["details"]["replies"]
        .as_array()
        .ok_or_else(unavailable)?;
    let mut replies: Vec<_> = replies.iter().collect();
    replies.sort_by_key(|n| n["cdate"].as_i64());
    let mut ids = HashSet::new();
    let visible: Vec<_> = replies
        .into_iter()
        .filter_map(|raw| Some((review_note(raw, id)?, reviewer_signature(raw))))
        .filter(|(note, _)| ids.insert(note.id.clone()))
        .collect();
    // Match against visible reviews only, in the same order as the sidebar.
    // Replies may appear before their parent and can cross review threads.
    let mut reviewers = HashMap::new();
    for (index, (_, signature)) in visible
        .iter()
        .filter(|(note, _)| matches!(note.kind, OpenReviewKind::Review))
        .enumerate()
    {
        if let Some(key) = signature {
            reviewers
                .entry(*key)
                .and_modify(|n| *n = None)
                .or_insert(Some(index as u32 + 1));
        }
    }
    let mut notes = Vec::with_capacity(visible.len());
    for (mut note, signature) in visible {
        if matches!(note.kind, OpenReviewKind::ReviewerComment) {
            note.reviewer_number = signature.and_then(|key| reviewers.get(key).copied().flatten());
        }
        note.reply_to = note
            .reply_to
            .take()
            .filter(|p| ids.contains(p) && p != &note.id);
        notes.push(note);
    }
    Ok(OpenReviewForum {
        url: format!("https://openreview.net/forum?id={id}"),
        fetched_at: crate::time::now_rfc3339_millis(),
        title: field(paper, &["title"]),
        venue: venue_label(paper),
        notes,
    })
}

fn verification_required() -> AppError {
    AppError::domain(
        "openreview_verification_required",
        "OpenReview verification required",
    )
}

fn denied(response: &reqwest::Response) -> bool {
    matches!(
        response.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    )
}

pub async fn fetch(
    url: &str,
    action: OpenReviewAction,
    paper: Option<(PathBuf, String)>,
) -> Result<OpenReviewResult, AppError> {
    let (id, _) = forum_url(url).ok_or_else(unavailable)?;
    // Bind the destination before a network request or verification window can
    // outlive the original paper. Neither operation holds a filesystem guard.
    let cache = cache::PaperCache::capture(paper, &id).await;
    let verify = action == OpenReviewAction::Verify;
    if verify {
        // Only the explicit Verify action can open a window. Never navigate
        // that window to a user-supplied host or an API response URL.
        web_verify::request_auth(format!("https://openreview.net/forum?id={id}"))
            .await
            .ok_or_else(verification_required)?;
    }
    cache::load(
        cache,
        action == OpenReviewAction::Open,
        download(&id, verify),
    )
    .await
}

async fn public_notes(
    request: reqwest::RequestBuilder,
    endpoint: &str,
    verified: bool,
) -> Result<reqwest::Response, AppError> {
    let saved = cookie_header_for(endpoint);
    // An explicit verification has just refreshed the settings session. On
    // normal reads prefer the browser, keeping a working settings fallback.
    let browser = match BROWSER_VERIFICATION.get() {
        Some(provider) if !verified => provider().await,
        _ => None,
    };
    let tried_verification = verified || browser.is_some();
    if let Some(cookie) = browser {
        let fallback = saved.as_deref().is_some_and(|header| {
            !header
                .split(';')
                .any(|pair| pair.trim().as_bytes() == cookie.as_bytes())
        });
        let response = request
            .try_clone()
            .ok_or_else(unavailable)?
            .header(COOKIE, cookie)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !fallback || !denied(&response) {
            return check_access(response, true);
        }
    }
    let request = match saved {
        Some(cookie) => request.header(COOKIE, cookie),
        None => request,
    };
    let response = request.send().await.map_err(|_| unavailable())?;
    check_access(response, tried_verification)
}

fn check_access(
    response: reqwest::Response,
    tried_verification: bool,
) -> Result<reqwest::Response, AppError> {
    if !denied(&response) {
        Ok(response)
    } else if tried_verification {
        // Repeating the same website challenge won't grant API access.
        Err(AppError::domain(
            "openreview_access_required",
            "OpenReview access denied",
        ))
    } else {
        Err(verification_required())
    }
}

async fn download(id: &str, verify: bool) -> Result<OpenReviewForum, AppError> {
    let endpoint = format!("{API_ORIGIN}/notes");
    let request = super::api_client()
        .map_err(|_| unavailable())?
        .get(&endpoint)
        .query(&[("id", id), ("details", "replies")])
        .header(reqwest::header::ACCEPT, "application/json");
    let response = match send_with_account(request.try_clone().ok_or_else(unavailable)?).await {
        Some(r) if !denied(&r) => r,
        _ => public_notes(request, &endpoint, verify).await?,
    };
    match response.status() {
        StatusCode::NOT_FOUND | StatusCode::GONE => Err(not_public()),
        StatusCode::TOO_MANY_REQUESTS => Err(AppError::domain(
            "openreview_rate_limited",
            "OpenReview rate limit reached",
        )),
        status if status.is_success() => {
            parse(&response.json().await.map_err(|_| unavailable())?, id)
        }
        _ => Err(unavailable()),
    }
}
