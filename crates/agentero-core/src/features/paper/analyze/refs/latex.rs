//! Shared LaTeX/text helpers for reference parsing (no regex crate; hand-written scanners).

use crate::features::paper::util::collapse_ws;

/// Strip TeX markup down to readable plain text: drops comments, commands,
/// braces; keeps command arguments and common escapes; collapses whitespace.
pub fn strip_tex(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while let Some(c) = input[i..].chars().next() {
        match c {
            '%' => {
                // Comment to end of line (escaped \% is handled in the '\\' arm).
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            '\\' => {
                i += 1;
                let Some(n) = input[i..].chars().next() else {
                    break;
                };
                if n.is_ascii_alphabetic() {
                    let start = i;
                    while i < bytes.len() && (bytes[i] as char).is_ascii_alphabetic() {
                        i += 1;
                    }
                    let cmd = &input[start..i];
                    // Optional star form.
                    if i < bytes.len() && bytes[i] == b'*' {
                        i += 1;
                    }
                    if cmd == "newblock" || cmd == "penalty" {
                        out.push(' ');
                        // \penalty0 style numeric argument.
                        while i < bytes.len() && (bytes[i] as char).is_ascii_digit() {
                            i += 1;
                        }
                    }
                } else {
                    // Keep escaped literals, including Unicode; drop TeX accents (\'e → e).
                    if !n.is_ascii() || matches!(n, '%' | '&' | '_' | '$' | '#' | '{' | '}') {
                        out.push(n);
                    } else if n == '~' || n == ' ' {
                        out.push(' ');
                    }
                    i += n.len_utf8();
                }
            }
            '{' | '}' => i += 1,
            '~' => {
                out.push(' ');
                i += 1;
            }
            _ => {
                out.push(c);
                i += c.len_utf8();
            }
        }
    }
    collapse_ws(&out)
}

/// First plausible publication year (1900–2099) that is not part of an
/// identifier: an arXiv id (`1903.10520`), a DOI and a URL all carry digit
/// runs that read exactly like a year, and bibliographies lead with them.
pub fn extract_year(text: &str) -> Option<i32> {
    scan_year(&mask_identifiers(text))
}

/// Replace identifiers with spaces (same length, so offsets stay valid).
fn mask_identifiers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let bytes = text.as_bytes();
    while i < text.len() {
        let rest = &text[i..];
        let prev_is_digit = i > 0 && bytes[i - 1].is_ascii_digit();
        let skip = identifier_len(rest, prev_is_digit);
        if skip > 0 {
            out.extend(std::iter::repeat_n(' ', skip));
            i += skip;
            continue;
        }
        let ch = rest.chars().next().expect("char at offset");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Byte length of the identifier or page range starting here, 0 when none does.
fn identifier_len(rest: &str, prev_is_digit: bool) -> usize {
    let bytes = rest.as_bytes();
    if starts_with_ignore_case(rest, "arxiv:")
        || starts_with_ignore_case(rest, "arxiv.org/abs/")
        || starts_with_ignore_case(rest, "http://")
        || starts_with_ignore_case(rest, "https://")
        || (rest.starts_with("10.") && bytes.get(3).is_some_and(u8::is_ascii_digit))
    {
        return rest.find(char::is_whitespace).unwrap_or(rest.len());
    }
    // A bare arXiv id: four digits, a dot, then four or five digits.
    if !prev_is_digit
        && bytes.len() >= 9
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'.'
    {
        let tail = bytes[5..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if tail == 4 || tail == 5 {
            return 5 + tail;
        }
    }
    // Page ranges like `1929--1958`, `1929-1958`, `1929–1958` must never be
    // mistaken for a publication year, while ISO dates like `2024-05-12` stay
    // intact.
    if !prev_is_digit && bytes.first().is_some_and(u8::is_ascii_digit) {
        let first_digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
        let after_first = &rest[first_digits..];
        let dash_len = if after_first.starts_with("--") {
            2
        } else if after_first.starts_with('-') {
            1
        } else if after_first.starts_with('\u{2013}') || after_first.starts_with('\u{2014}') {
            3
        } else {
            0
        };
        if dash_len > 0 {
            let after_dash = &after_first[dash_len..];
            let second_digits = after_dash
                .as_bytes()
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if second_digits > 0 {
                let first_val = rest[..first_digits].parse::<u64>().ok();
                let second_val = after_dash[..second_digits].parse::<u64>().ok();
                let is_page_range = dash_len >= 2
                    || matches!(
                        (first_val, second_val),
                        (Some(a), Some(b)) if first_digits >= 3 && second_digits >= 3 && b >= a
                    );
                if is_page_range {
                    return first_digits + dash_len + second_digits;
                }
            }
        }
    }
    0
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len()
        && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn scan_year(text: &str) -> Option<i32> {
    let b = text.as_bytes();
    for i in 0..b.len().saturating_sub(3) {
        if !(b[i] as char).is_ascii_digit() {
            continue;
        }
        if i > 0 && (b[i - 1] as char).is_ascii_digit() {
            continue;
        }
        if b.len() > i + 4 && (b[i + 4] as char).is_ascii_digit() {
            continue;
        }
        if b[i..i + 4].iter().all(|c| (*c as char).is_ascii_digit()) {
            let year: i32 = text[i..i + 4].parse().ok()?;
            if (1900..=2099).contains(&year) {
                return Some(year);
            }
        }
    }
    None
}

fn take_token(text: &str, start: usize, extra: fn(char) -> bool) -> String {
    let mut out = String::new();
    for c in text[start..].chars() {
        if c.is_ascii_alphanumeric() || extra(c) {
            out.push(c);
        } else {
            break;
        }
    }
    while out.ends_with(['.', ',', ';', ':', '}', ')']) {
        out.pop();
    }
    out
}

/// DOI from `doi.org/…`, `doi:…`, or a bare `10.xxxx/…` token.
pub fn extract_doi(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for marker in ["doi.org/", "doi:", "doi: "] {
        if let Some(pos) = lower.find(marker) {
            let candidate = take_token(text, pos + marker.len(), |c| {
                matches!(c, '.' | '/' | '-' | '_' | '(' | ')' | ':' | ';' | '<' | '>')
            });
            if candidate.starts_with("10.") && candidate.contains('/') {
                return Some(candidate);
            }
        }
    }
    let mut search = 0;
    while let Some(rel) = lower[search..].find("10.") {
        let pos = search + rel;
        let boundary = pos == 0 || !(lower.as_bytes()[pos - 1] as char).is_ascii_alphanumeric();
        if boundary {
            let candidate = take_token(text, pos, |c| {
                matches!(c, '.' | '/' | '-' | '_' | '(' | ')' | ':' | ';')
            });
            if candidate.contains('/') && candidate.len() > 7 {
                return Some(candidate);
            }
        }
        search = pos + 3;
    }
    None
}

/// arXiv id from `arXiv:2101.00001v2` or `arxiv.org/abs/…` (version suffix kept).
pub fn extract_arxiv_id(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for marker in ["arxiv.org/abs/", "arxiv.org/pdf/", "arxiv:"] {
        if let Some(pos) = lower.find(marker) {
            let candidate = take_token(text, pos + marker.len(), |c| matches!(c, '.' | '/' | '-'));
            if candidate.len() >= 7 {
                return Some(candidate);
            }
        }
    }
    None
}

/// `\url{…}` / `\href{…}{…}` target, else first `http(s)://…` token.
pub fn extract_url(text: &str) -> Option<String> {
    for marker in ["\\url{", "\\href{"] {
        if let Some(pos) = text.find(marker) {
            let start = pos + marker.len();
            if let Some(end_rel) = text[start..].find('}') {
                let url = text[start..start + end_rel].trim();
                if !url.is_empty() {
                    return Some(url.to_string());
                }
            }
        }
    }
    for scheme in ["https://", "http://"] {
        if let Some(pos) = text.find(scheme) {
            let url = take_token(text, pos, |c| {
                !c.is_whitespace() && !matches!(c, '}' | '{' | '"' | '\'' | '>' | '<')
            });
            if url.len() > scheme.len() {
                return Some(url);
            }
        }
    }
    None
}

/// Comparison key for *exact-equality* title matching in reference parsing:
/// ASCII alphanumerics lowercased with every separator dropped
/// (`"Attention Is All You Need"` → `attentionisallyouneed`). Differs from
/// `scholar_api::scoring::title_similarity_key` (Unicode-aware, keeps single
/// spaces between words) and from the Zotero `title_match_key` (keeps
/// punctuation, just folds whitespace).
pub fn title_compact_key(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Drop a trailing `v3` style arXiv version suffix.
pub fn strip_arxiv_version(id: &str) -> &str {
    let id = id.trim();
    if let Some(pos) = id.rfind('v') {
        if pos > 0 && id[pos + 1..].chars().all(|c| c.is_ascii_digit()) && !id[pos + 1..].is_empty()
        {
            return &id[..pos];
        }
    }
    id
}

/// Family name of the first author ("Last, First" or "First Last" input).
pub fn first_author_family(authors: &[String]) -> Option<String> {
    let first = authors.first()?.trim();
    if first.is_empty() {
        return None;
    }
    if let Some((family, _)) = first.split_once(',') {
        return Some(family.trim().to_string());
    }
    first.split_whitespace().last().map(|s| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_tex_markup() {
        let s = strip_tex("\\emph{Attention} is {A}ll you \\newblock need % trailing");
        assert_eq!(s, "Attention is All you need");
    }

    #[test]
    fn extracts_identifiers() {
        let t =
            "A. Vaswani et al. Attention. In NeurIPS, 2017. doi:10.5555/3295222 arXiv:1706.03762v5";
        assert_eq!(extract_year(t), Some(2017));
        assert_eq!(extract_doi(t).as_deref(), Some("10.5555/3295222"));
        assert_eq!(extract_arxiv_id(t).as_deref(), Some("1706.03762v5"));
        assert_eq!(strip_arxiv_version("1706.03762v5"), "1706.03762");
    }

    #[test]
    fn extracts_url_from_tex() {
        assert_eq!(
            extract_url("see \\url{https://example.org/x} more").as_deref(),
            Some("https://example.org/x")
        );
        assert_eq!(
            extract_url("plain https://a.b/c, tail").as_deref(),
            Some("https://a.b/c")
        );
    }

    #[test]
    fn ignores_page_ranges_for_year() {
        assert_eq!(extract_year("pages 11731–11783, 2020."), Some(2020));
        assert_eq!(extract_year("pp. 123-145"), None);
        assert_eq!(
            extract_year("Journal of Machine Learning Research, 15(1):1929--1958, 2014."),
            Some(2014)
        );
        assert_eq!(extract_year("Proc. CVPR, pp. 1995-2003, 2018."), Some(2018));
        assert_eq!(extract_year("2024-05-12"), Some(2024));
        assert_eq!(extract_year("Published 2024-11."), Some(2024));
    }

    #[test]
    fn identifier_digits_are_not_a_year() {
        // The arXiv id leads the entry; the year follows the venue.
        assert_eq!(
            extract_year("arXiv preprint arXiv:1903.10520, 2019."),
            Some(2019)
        );
        assert_eq!(extract_year("arXiv:1910.04867, 2019"), Some(2019));
        assert_eq!(extract_year("CoRR abs/2003.07853 (2020)"), Some(2020));
        // A DOI alone carries no publication year.
        assert_eq!(extract_year("doi:10.1109/CVPR.2016.90"), None);
    }
}
