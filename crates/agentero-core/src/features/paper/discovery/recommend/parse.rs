use crate::error::AppError;
use crate::features::paper::import::article::strip_html;
use crate::features::scholar_api::identifiers::extract_arxiv_id;
use feed_rs::model::Entry;
pub(super) struct ParsedItem {
    pub title: String,
    pub published_at: Option<String>,
    pub summary_text: String,
    pub paper_url: Option<String>,
    pub subjects: Vec<String>,
    pub announce_type: Option<String>,
    pub version: Option<String>,
    pub authors: Vec<String>,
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
        .as_ref()
        .or(entry.updated.as_ref())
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
    let subjects = extract_subjects(&entry);
    let announce_type = extract_announce_type(summary_src);
    let version = extract_version(summary_src).or_else(|| extract_version(&entry.id));
    let authors = extract_authors(&entry);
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
        subjects,
        announce_type,
        version,
        authors,
    })
}

fn extract_subjects(entry: &Entry) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for cat in &entry.categories {
        let term = cat.term.trim();
        if term.is_empty() || out.iter().any(|s| s.eq_ignore_ascii_case(term)) {
            continue;
        }
        out.push(term.to_string());
    }
    out
}

fn extract_authors(entry: &Entry) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for author in &entry.authors {
        let Some(name) = author
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        out.push(name.to_string());
    }
    out
}

fn extract_announce_type(summary_src: &str) -> Option<String> {
    let plain = strip_html(summary_src);
    let lower = plain.to_ascii_lowercase();
    let idx = lower.find("announce type:")?;
    let rest = plain.get(idx + "announce type:".len()..)?.trim_start();
    let token = rest
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '<'))
        .next()
        .unwrap_or("")
        .trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_ascii_lowercase())
    }
}

fn extract_version(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let (start_idx, prefix_len) = lower
        .find("arxiv:")
        .map(|i| (i, "arxiv:".len()))
        .or_else(|| lower.find("arxiv.org:").map(|i| (i, "arxiv.org:".len())))?;
    let rest = text.get(start_idx + prefix_len..)?.trim_start();
    let token = rest
        .split(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | ',' | ';' | '"' | '\'' | '<'))
        .next()
        .unwrap_or(rest);
    let v_pos = token.rfind(['v', 'V'])?;
    let digits = &token[v_pos + 1..];
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        Some(format!("v{digits}"))
    } else {
        None
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_subjects_announce_type_version_and_authors_from_arxiv_rss() {
        let xml = r#"<?xml version='1.0' encoding='UTF-8'?>
<rss xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <channel>
    <title>cs.AI updates on arXiv.org</title>
    <item>
      <title>Benchmarks, Skills and Workflows</title>
      <link>https://arxiv.org/abs/2612.47202</link>
      <description>arXiv:2612.47202v2 Announce Type: replace-cross
Abstract: AI agents for materials simulations.</description>
      <guid isPermaLink="false">oai:arXiv.org:2612.47202v2</guid>
      <category>cs.AI</category>
      <category>cond-mat.mtrl-sci</category>
      <category>cs.AI</category>
      <pubDate>Thu, 31 Dec 2026 00:00:00 -0500</pubDate>
      <dc:creator>Guoyuan Liu, Nicola Marzari</dc:creator>
    </item>
  </channel>
</rss>"#;

        let items = parse_feed_bytes(xml.as_bytes()).expect("parse rss");
        assert_eq!(items.len(), 1);
        let item = &items[0];
        assert_eq!(item.subjects, vec!["cs.AI", "cond-mat.mtrl-sci"]);
        assert_eq!(item.announce_type.as_deref(), Some("replace-cross"));
        assert_eq!(item.version.as_deref(), Some("v2"));
        assert_eq!(item.authors, vec!["Guoyuan Liu, Nicola Marzari"]);
        assert_eq!(
            item.paper_url.as_deref(),
            Some("https://arxiv.org/abs/2612.47202")
        );
    }

    #[test]
    fn extract_version_handles_missing_and_invalid_suffixes() {
        assert_eq!(
            extract_version("arXiv:2612.47202v1 Announce Type: new"),
            Some("v1".into())
        );
        assert_eq!(
            extract_version("oai:arXiv.org:2612.47202v12"),
            Some("v12".into())
        );
        assert_eq!(extract_version("arXiv:2612.47202"), None);
        assert_eq!(extract_version("no id here"), None);
    }
}
