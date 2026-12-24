use crate::features::wiki::frontmatter::normalize_alias;

fn contains_cjk(value: &str) -> bool {
    value.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
        )
    })
}

fn first_author_label(authors: &[String]) -> Option<String> {
    let author = authors.first()?.trim();
    if author.is_empty() {
        return None;
    }
    if contains_cjk(author) {
        return Some(author.to_string());
    }
    author
        .split_whitespace()
        .last()
        .map(|value| value.trim_matches([',', ';']).to_string())
        .filter(|value| !value.is_empty())
}

fn concise_prefix(title: &str) -> Option<String> {
    for separator in [":", "：", " — ", " – ", " - "] {
        let Some((prefix, rest)) = title.split_once(separator) else {
            continue;
        };
        let prefix = prefix.trim();
        if !prefix.is_empty()
            && !rest.trim().is_empty()
            && prefix.chars().count() >= 3
            && prefix.chars().count() <= 48
            && prefix != title.trim()
        {
            return Some(prefix.to_string());
        }
    }
    None
}

/// Deterministic short alias used by new imports.
pub(super) fn suggest_short_alias(
    title: &str,
    authors: &[String],
    year: Option<i32>,
) -> Option<String> {
    let title = title.trim();
    if let Some(prefix) = concise_prefix(title) {
        return Some(prefix);
    }
    if contains_cjk(title) {
        return match (first_author_label(authors), year) {
            (Some(author), Some(year)) => Some(format!("{author} {year}")),
            _ => None,
        };
    }

    let stopwords = [
        "a", "an", "the", "and", "or", "but", "for", "nor", "of", "on", "at", "to", "from", "by",
        "with", "in", "into", "over", "under",
    ];
    let initials = title
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .filter(|word| !stopwords.contains(&word.to_ascii_lowercase().as_str()))
        .filter_map(|word| word.chars().next())
        .map(|ch| ch.to_ascii_uppercase())
        .collect::<String>();
    if (2..=12).contains(&initials.len()) && normalize_alias(&initials) != normalize_alias(title) {
        return Some(initials);
    }
    match (first_author_label(authors), year) {
        (Some(author), Some(year)) => Some(format!("{author} {year}")),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suggests_expected_short_aliases() {
        assert_eq!(
            suggest_short_alias("Attention Is All You Need", &[], None).as_deref(),
            Some("AIAYN")
        );
        assert_eq!(
            suggest_short_alias(
                "BERT: Pre-training of Deep Bidirectional Transformers",
                &[],
                None
            )
            .as_deref(),
            Some("BERT")
        );
        assert_eq!(
            suggest_short_alias("一种新的研究方法", &["张三".into()], Some(2024)).as_deref(),
            Some("张三 2024")
        );
        assert_eq!(suggest_short_alias("一种新的研究方法", &[], None), None);
    }
}
