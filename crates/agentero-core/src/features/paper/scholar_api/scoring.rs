//! Title similarity and candidate ranking utilities for `scholar_api`.

use std::collections::HashSet;

use crate::features::scholar_api::ApiPaper;

/// Comparison key for title *similarity*: lowercase, every non-alphanumeric
/// run collapsed into a single space (full Unicode letters/digits kept, word
/// order preserved). Differs from [`crate::features::refs::latex::title_compact_key`]
/// (ASCII-only, separators dropped entirely) and from the Zotero
/// `title_match_key` (whitespace collapsed but punctuation kept).
pub fn title_similarity_key(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_space = false;
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.extend(ch.to_lowercase());
        } else {
            pending_space = true;
        }
    }
    out
}

/// True when both titles normalize to the same non-empty key (case- and
/// punctuation-insensitive, full Unicode).
pub fn same_normalized_title(a: &str, b: &str) -> bool {
    let ka = title_similarity_key(a);
    !ka.is_empty() && ka == title_similarity_key(b)
}

/// Token-sort-ratio style similarity (0-100).
pub fn title_similarity(a: &str, b: &str) -> i32 {
    let sorted = |s: &str| -> String {
        let mut tokens: Vec<&str> = s.split_whitespace().collect();
        tokens.sort_unstable();
        tokens.join(" ")
    };
    let sa = sorted(a);
    let sb = sorted(b);
    let dist = levenshtein_distance(&sa, &sb);
    let max_len = sa.chars().count().max(sb.chars().count());
    (((max_len - dist) * 100).checked_div(max_len).unwrap_or(100)) as i32
}

fn levenshtein_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return m;
    }
    if m == 0 {
        return n;
    }
    let mut prev: Vec<usize> = (0..=m).collect();
    let mut curr = vec![0; m + 1];
    for i in 1..=n {
        curr[0] = i;
        for j in 1..=m {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[m]
}

/// True if two papers describe the same work using title, year, and author overlap.
pub fn is_same_paper(a: &ApiPaper, b: &ApiPaper, year_tolerance: i32) -> bool {
    title_similarity(
        &title_similarity_key(&a.title),
        &title_similarity_key(&b.title),
    ) >= 85
        && year_close(a.year, b.year, year_tolerance)
        && author_overlap(&a.authors, &b.authors) >= 0.30
}

fn year_close(a: Option<i32>, b: Option<i32>, tolerance: i32) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() <= tolerance,
        _ => true,
    }
}

fn author_surnames(authors: &[String]) -> HashSet<String> {
    authors
        .iter()
        .filter_map(|name| {
            let raw = if name.contains(',') {
                name.split(',').next()?
            } else {
                name.split_whitespace().last()?
            };
            let s = raw
                .chars()
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
                .to_lowercase();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        })
        .collect()
}

pub(crate) fn author_overlap(a: &[String], b: &[String]) -> f64 {
    let sa = author_surnames(a);
    let sb = author_surnames(b);
    if sa.is_empty() || sb.is_empty() {
        return 0.0;
    }
    let inter = sa.intersection(&sb).count() as f64;
    let union = sa.union(&sb).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        inter / union
    }
}

fn author_name_tokens(authors: &[String]) -> HashSet<String> {
    let mut significant = HashSet::new();
    let mut all = HashSet::new();
    for name in authors {
        let mut current = String::new();
        for ch in name.chars() {
            if ch.is_alphanumeric() {
                current.extend(ch.to_lowercase());
            } else if !current.is_empty() {
                let tok = std::mem::take(&mut current);
                if !(tok.len() == 1 && tok.is_ascii()) {
                    significant.insert(tok.clone());
                }
                all.insert(tok);
            }
        }
        if !current.is_empty() {
            if !(current.len() == 1 && current.is_ascii()) {
                significant.insert(current.clone());
            }
            all.insert(current);
        }
    }
    if significant.is_empty() {
        all
    } else {
        significant
    }
}

/// True when two author lists do not contradict each other: missing authors on
/// either side never contradict; when both sides carry author tokens, at least
/// one name token must overlap (ignoring single-letter ASCII initials when full
/// name tokens exist).
pub fn authors_compatible(a: &[String], b: &[String]) -> bool {
    let ta = author_name_tokens(a);
    let tb = author_name_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return true;
    }
    ta.iter().any(|tok| tb.contains(tok))
}

const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into", "is", "it", "of",
    "on", "or", "that", "the", "this", "to", "using", "via", "with",
];

/// Extract normalized content tokens from a search query (dropping common
/// English stop words when other meaningful terms are present).
pub fn query_tokens(query: &str) -> Vec<String> {
    let key = title_similarity_key(query);
    let all: Vec<String> = key
        .split_whitespace()
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect();
    let content: Vec<String> = all
        .iter()
        .filter(|t| !STOP_WORDS.contains(&t.as_str()))
        .cloned()
        .collect();
    let mut tokens = if content.is_empty() { all } else { content };
    let mut seen = HashSet::new();
    tokens.retain(|t| seen.insert(t.clone()));
    tokens
}

/// Lightweight token match: exact equality scores `1.0`; morphological prefix
/// overlap (`scale` / `scaling`, `agent` / `agents`, `retrieval` / `retrieve`)
/// scores `0.85` when both tokens are ASCII and share a ≥4-char root.
fn token_match_strength(q: &str, cand: &str) -> f64 {
    if q == cand {
        return 1.0;
    }
    if q.is_ascii() && cand.is_ascii() && q.len() >= 4 && cand.len() >= 4 {
        let common = q
            .bytes()
            .zip(cand.bytes())
            .take_while(|(a, b)| a == b)
            .count();
        let min_len = q.len().min(cand.len());
        let max_len = q.len().max(cand.len());
        if common >= 4 && common * 10 >= min_len * 8 && max_len - common <= 4 {
            return 0.85;
        }
    }
    0.0
}

/// Fraction of query tokens matched in `text` (0.0..=1.0), with lightweight
/// stem/prefix matching.
pub fn token_coverage(query_toks: &[String], text: &str) -> f64 {
    if query_toks.is_empty() {
        return 0.0;
    }
    let key = title_similarity_key(text);
    let cand_toks: Vec<&str> = key.split_whitespace().collect();
    if cand_toks.is_empty() {
        return 0.0;
    }
    let sum: f64 = query_toks
        .iter()
        .map(|qt| {
            cand_toks
                .iter()
                .map(|ct| token_match_strength(qt, ct))
                .fold(0.0_f64, f64::max)
        })
        .sum();
    (sum / query_toks.len() as f64).clamp(0.0, 1.0)
}

/// True when the normalized query appears as a contiguous substring inside
/// `text` (useful for exact multi-word phrase queries).
pub fn phrase_contained(norm_query: &str, text: &str) -> bool {
    if norm_query.is_empty() {
        return false;
    }
    title_similarity_key(text).contains(norm_query)
}

/// Blended textual relevance (0.0..=1.0) for keyword/topic discovery queries.
///
/// Unlike strict Levenshtein `title_similarity`, this rewards topic queries
/// whose terms appear across a longer paper title and/or abstract, while still
/// ranking exact title matches highest.
pub fn discovery_text_relevance(query: &str, title: &str, abstract_text: Option<&str>) -> f64 {
    let norm_query = title_similarity_key(query);
    if norm_query.is_empty() {
        return 0.0;
    }
    let norm_title = title_similarity_key(title);
    if norm_title == norm_query {
        return 1.0;
    }
    let tokens = query_tokens(query);
    let title_cov = token_coverage(&tokens, title);
    let abs_cov = abstract_text
        .map(|abs| token_coverage(&tokens, abs))
        .unwrap_or(0.0);
    let title_sim = title_similarity(&norm_query, &norm_title) as f64 / 100.0;
    let phrase_bonus = if phrase_contained(&norm_query, title) {
        0.18
    } else if abstract_text.is_some_and(|abs| phrase_contained(&norm_query, abs)) {
        0.08
    } else {
        0.0
    };
    let lexical = title_cov * 0.58 + abs_cov * 0.22 + title_sim * 0.20 + phrase_bonus;
    lexical.clamp(0.0, 0.99)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_similarity_handles_word_order() {
        let a = title_similarity_key("Attention Is All You Need");
        let b = title_similarity_key("All You Need Is Attention");
        assert!(title_similarity(&a, &b) >= 90);
    }

    #[test]
    fn author_overlap_computes_jaccard() {
        let a = vec!["Ashish Vaswani".into(), "Noam Shazeer".into()];
        let b = vec!["Vaswani, Ashish".into(), "Niki Parmar".into()];
        let overlap = author_overlap(&a, &b);
        assert!((overlap - 0.33).abs() < 0.01);
    }

    #[test]
    fn discovery_relevance_scores_topic_queries_over_long_titles() {
        let exact = discovery_text_relevance(
            "Attention Is All You Need",
            "Attention Is All You Need",
            None,
        );
        assert!((exact - 1.0).abs() < f64::EPSILON);

        // Topic query that previously got dropped by Levenshtein < 70.
        let topic = discovery_text_relevance(
            "test-time scaling llm",
            "Scaling LLM Test-Time Compute Optimally can be More Effective than Scaling Model Parameters",
            Some("We study scaling test-time compute in large language models."),
        );
        assert!(topic > 0.70, "expected strong topic score, got {topic}");

        let unrelated = discovery_text_relevance(
            "test-time scaling llm",
            "Quantum Chromodynamics on the Lattice",
            Some("Gauge field theory simulations."),
        );
        assert!(
            unrelated < 0.20,
            "unrelated should score low, got {unrelated}"
        );
    }
}
