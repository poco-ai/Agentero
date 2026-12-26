use crate::error::AppError;
use crate::features::paper::import::article::strip_html;
use crate::features::scholar_api::identifiers::extract_arxiv_id;
use feed_rs::model::Entry;
pub(super) struct ParsedItem {
    pub title: String,
    pub published_at: Option<String>,
    pub summary_text: String,
    pub paper_url: Option<String>,
}
pub(super) fn parse_feed_bytes(bytes: &[u8]) -> Result<Vec<ParsedItem>, AppError> {
    let feed = feed_rs::parser::parse(bytes)
        .map_err(|e| AppError::message(format!("recommend parse: {e}")))?;
    Ok(feed.entries.into_iter().filter_map(parse_entry).collect())
}
fn parse_entry(entry: Entry) -> Option<ParsedItem> {
    let url = entry_url(&entry);
    let title = entry
        .title
        .as_ref()
        .map(|t| t.content.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| url.clone())
        .unwrap_or_else(|| entry.id.clone());
    if title.is_empty() && url.is_none() {
        return None;
    }
    let published_at = entry
        .published
        .or(entry.updated)
        .map(|dt| format!("{:.3}", dt.timestamp()));
    let content_html = entry
        .content
        .as_ref()
        .and_then(|c| c.body.clone())
        .filter(|s| !s.trim().is_empty());
    let summary_src = entry
        .summary
        .as_ref()
        .map(|t| t.content.as_str())
        .or(content_html.as_deref())
        .unwrap_or("");
    let summary_text = clean_summary_text(summary_src);
    let paper_url = find_arxiv_id(
        &format!(
            "{}\n{}\n{}",
            url.as_deref().unwrap_or(""),
            entry.id,
            summary_src
        )
        .replace("rss.arxiv.org", "arxiv.org"),
    )
    .map(|id| format!("https://arxiv.org/abs/{id}"));
    Some(ParsedItem {
        title,
        published_at,
        summary_text,
        paper_url,
    })
}
fn entry_url(entry: &Entry) -> Option<String> {
    let alternate = entry
        .links
        .iter()
        .find(|l| l.rel.as_deref() == Some("alternate"))
        .or_else(|| entry.links.first())?;
    let href = alternate.href.trim();
    if href.is_empty() {
        None
    } else {
        Some(href.to_string())
    }
}

fn find_arxiv_id(text: &str) -> Option<String> {
    if let Some(id) = extract_arxiv_id(text) {
        return Some(id);
    }
    let lower = text.to_ascii_lowercase();
    for needle in ["arxiv.org/abs/", "arxiv.org/pdf/", "arxiv.org/html/"] {
        if let Some(idx) = lower.find(needle) {
            let rest = &text[idx + needle.len()..];
            let token = rest
                .split(|c: char| c.is_whitespace() || matches!(c, '?' | '#' | '"' | '\'' | '<'))
                .next()
                .unwrap_or(rest);
            if let Some(id) = extract_arxiv_id(&format!("https://arxiv.org/abs/{token}")) {
                return Some(id);
            }
        }
    }
    for (idx, _) in lower.match_indices("arxiv:") {
        let rest = text[idx + "arxiv:".len()..].trim_start();
        let token = rest
            .split(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | ',' | ';' | '"' | '\''))
            .next()
            .unwrap_or(rest);
        if let Some(id) = extract_arxiv_id(token) {
            return Some(id);
        }
    }
    None
}

pub fn clean_summary_text(input: &str) -> String {
    let mut rest = strip_html(input);
    loop {
        let trimmed = rest.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        let lower = trimmed.to_ascii_lowercase();
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "arxiv:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "announce type:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "comments:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "subjects:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "journal-ref:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "report-no:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "license:") {
            rest = next;
            continue;
        }
        if let Some(next) = strip_labeled_prefix(trimmed, &lower, "abstract:") {
            rest = next;
            continue;
        }
        break;
    }
    rest.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_labeled_prefix(orig: &str, lower: &str, label: &str) -> Option<String> {
    if !lower.starts_with(label) {
        return None;
    }
    let after = orig.get(label.len()..)?.trim_start();
    if label == "abstract:" {
        return Some(after.to_string());
    }
    let skip = after
        .find(|c: char| c.is_whitespace())
        .unwrap_or(after.len());
    Some(after[skip..].trim_start().to_string())
}
