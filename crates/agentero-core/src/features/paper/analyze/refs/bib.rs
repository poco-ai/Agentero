//! Minimal brace-aware BibTeX parser (no full TeX; raw fields kept best-effort).

use super::latex;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct BibEntry {
    pub key: String,
    pub kind: String,
    /// Lowercased field name → plain-text value (TeX markup stripped).
    pub fields: HashMap<String, String>,
}

pub fn parse(input: &str) -> Vec<BibEntry> {
    let bytes = input.as_bytes();
    let mut entries = Vec::new();
    let mut strings: HashMap<String, String> = HashMap::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'@' {
            i += 1;
            continue;
        }
        i += 1;
        let kind_start = i;
        while i < bytes.len() && (bytes[i] as char).is_ascii_alphabetic() {
            i += 1;
        }
        let kind = input[kind_start..i].to_ascii_lowercase();
        while i < bytes.len() && (bytes[i] as char).is_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'{' && bytes[i] != b'(') {
            continue;
        }
        let closer = if bytes[i] == b'{' { b'}' } else { b')' };
        i += 1;
        if kind == "string" {
            let end = balanced_end(input, i, closer.into());
            parse_string_macro(&input[i..end], &mut strings);
            i = (end + 1).min(bytes.len());
            continue;
        }
        if kind == "comment" || kind == "preamble" {
            i = (balanced_end(input, i, closer.into()) + 1).min(bytes.len());
            continue;
        }
        // Entry key up to first comma.
        let key_start = i;
        while i < bytes.len() && bytes[i] != b',' && bytes[i] != closer {
            i += 1;
        }
        let key = input[key_start..i].trim().to_string();
        if i < bytes.len() && bytes[i] == b',' {
            i += 1;
        }
        let mut fields = HashMap::new();
        loop {
            while i < bytes.len() && ((bytes[i] as char).is_whitespace() || bytes[i] == b',') {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] == closer {
                if i < bytes.len() {
                    i += 1;
                }
                break;
            }
            let name_start = i;
            while i < bytes.len() && bytes[i] != b'=' && bytes[i] != closer {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] != b'=' {
                continue;
            }
            let name = input[name_start..i].trim().to_ascii_lowercase();
            i += 1;
            let (value, next) = parse_value(input, bytes, i, closer, &strings);
            i = next;
            if !name.is_empty() && !value.is_empty() {
                fields.insert(name, value);
            }
        }
        if !key.is_empty() {
            entries.push(BibEntry { key, kind, fields });
        }
    }
    entries
}

fn parse_string_macro(body: &str, strings: &mut HashMap<String, String>) {
    let Some((raw_name, raw_val)) = body.split_once('=') else {
        return;
    };
    let name = raw_name.trim().to_ascii_lowercase();
    if name.is_empty() {
        return;
    }
    let val_bytes = raw_val.as_bytes();
    let (value, _) = parse_value(raw_val, val_bytes, 0, b'}', strings);
    if !value.is_empty() {
        strings.insert(name, value);
    }
}

/// One field value, including `"a" # "b"` concatenation and `@string` macros.
/// Returns (plain text, next index).
fn parse_value(
    input: &str,
    bytes: &[u8],
    mut i: usize,
    closer: u8,
    strings: &HashMap<String, String>,
) -> (String, usize) {
    let mut parts: Vec<String> = Vec::new();
    loop {
        while i < bytes.len() && (bytes[i] as char).is_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        match bytes[i] {
            b'{' => {
                let start = i + 1;
                let end = balanced_end(input, start, '}');
                parts.push(input[start..end].to_string());
                i = (end + 1).min(bytes.len());
            }
            b'"' => {
                let start = i + 1;
                let mut depth = 0usize;
                let mut chars = input[start..].char_indices();
                let mut end = input.len();
                while let Some((offset, ch)) = chars.next() {
                    match ch {
                        '\\' => {
                            chars.next();
                        }
                        '{' => depth += 1,
                        '}' => depth = depth.saturating_sub(1),
                        '"' if depth == 0 => {
                            end = start + offset;
                            break;
                        }
                        _ => {}
                    }
                }
                parts.push(input[start..end].to_string());
                i = (end + 1).min(bytes.len());
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && bytes[i] != b','
                    && bytes[i] != closer
                    && bytes[i] != b'#'
                    // Only ASCII whitespace can delimit a value in this byte scan.
                    && !matches!(bytes[i], b'\t'..=b'\r' | b' ')
                {
                    i += 1;
                }
                let token = &input[start..i];
                if let Some(expanded) = strings.get(&token.to_ascii_lowercase()) {
                    parts.push(expanded.clone());
                } else {
                    parts.push(token.to_string());
                }
            }
        }
        while i < bytes.len() && (bytes[i] as char).is_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'#' {
            i += 1;
            continue;
        }
        break;
    }
    (latex::strip_tex(&escape_percent(&parts.join(""))), i)
}

/// BibTeX has no comments inside an entry, so a bare `%` (e.g. in a URL's
/// `%20`) is literal text; escape it so `strip_tex` does not treat it as a
/// TeX comment and drop the rest of the value.
fn escape_percent(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut escaped = false;
    for c in s.chars() {
        if c == '%' && !escaped {
            out.push('\\');
        }
        escaped = c == '\\' && !escaped;
        out.push(c);
    }
    out
}

/// Find the content end of a balanced `{…}` / `(…)` group.
/// `start` follows the opener; an unclosed group ends at EOF.
fn balanced_end(input: &str, start: usize, closer: char) -> usize {
    let opener = if closer == '}' { '{' } else { '(' };
    let mut depth = 1usize;
    let mut chars = input[start..].char_indices();
    while let Some((offset, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
        } else if ch == opener {
            depth += 1;
        } else if ch == closer {
            depth -= 1;
            if depth == 0 {
                return start + offset;
            }
        }
    }
    input.len()
}

/// Split a BibTeX author field on `and` (case-insensitive), normalizing
/// `"Last, First"` → `"First Last"`.
pub fn split_authors(field: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let bytes = field.as_bytes();
    let mut i = 0usize;
    while i + 5 <= bytes.len() {
        if bytes[i].is_ascii_whitespace()
            && bytes[i + 1..i + 4].eq_ignore_ascii_case(b"and")
            && bytes[i + 4].is_ascii_whitespace()
        {
            parts.push(&field[start..i]);
            i += 5;
            start = i;
            continue;
        }
        i += 1;
    }
    parts.push(&field[start..]);

    parts
        .into_iter()
        .map(|a| {
            let a = a.trim();
            match a.split_once(',') {
                Some((last, first)) => {
                    let first = first.trim();
                    let last = last.trim();
                    if first.is_empty() {
                        last.to_string()
                    } else {
                        format!("{first} {last}")
                    }
                }
                None => a.to_string(),
            }
        })
        .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case("others"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
% a comment line
@comment{ignore me {nested}}
@article{vaswani2017,
  title   = {Attention Is {A}ll You Need},
  author  = {Vaswani, Ashish and Shazeer, Noam and others},
  year    = 2017,
  journal = "Advances in NeurIPS",
  doi     = {10.5555/3295222},
  eprint  = {1706.03762},
  archiveprefix = {arXiv},
}
@inproceedings{he2016deep,
  title={Deep Residual Learning},
  author={He, Kaiming},
  booktitle={CVPR},
  year={2016}
}
"#;

    #[test]
    fn parses_entries_and_fields() {
        let entries = parse(SAMPLE);
        assert_eq!(entries.len(), 2);
        let e = &entries[0];
        assert_eq!(e.key, "vaswani2017");
        assert_eq!(e.kind, "article");
        assert_eq!(e.fields["title"], "Attention Is All You Need");
        assert_eq!(e.fields["year"], "2017");
        assert_eq!(e.fields["journal"], "Advances in NeurIPS");
        assert_eq!(e.fields["eprint"], "1706.03762");
        assert_eq!(entries[1].key, "he2016deep");
        assert_eq!(entries[1].fields["booktitle"], "CVPR");
    }

    #[test]
    fn splits_authors() {
        let authors = split_authors("Vaswani, Ashish and Shazeer, Noam and others");
        assert_eq!(authors, vec!["Ashish Vaswani", "Noam Shazeer"]);
    }
}

#[cfg(test)]
#[path = "bib_tests.rs"]
mod percent_tests;
