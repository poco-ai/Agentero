//! Minimal YAML frontmatter reading for `SKILL.md`-style documents.
//!
//! Skills in the wild write `description: >-` folded blocks and CRLF line
//! endings, so reading the text after `description:` on a single line yields
//! `>-` instead of the description.

fn split_frontmatter(content: &str) -> Option<(&str, &str)> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let rest = content
        .strip_prefix("---\n")
        .or_else(|| content.strip_prefix("---\r\n"))?;
    let mut offset = 0;
    while offset <= rest.len() {
        let (line_end, next_offset) = match rest[offset..].find('\n') {
            Some(rel) => (offset + rel, offset + rel + 1),
            None => (rest.len(), rest.len() + 1),
        };
        let line = rest[offset..line_end].trim_end_matches('\r');
        if line.trim_end_matches([' ', '\t']) == "---" {
            let block = rest[..offset]
                .strip_suffix("\r\n")
                .or_else(|| rest[..offset].strip_suffix('\n'))
                .unwrap_or(&rest[..offset]);
            let body = if next_offset <= rest.len() {
                &rest[next_offset..]
            } else {
                ""
            };
            return Some((block, body));
        }
        if next_offset > rest.len() {
            break;
        }
        offset = next_offset;
    }
    None
}

pub fn frontmatter_block(content: &str) -> Option<&str> {
    split_frontmatter(content).map(|(block, _)| block)
}

/// Return the markdown body after removing a leading YAML frontmatter block.
///
/// Leading blank lines between the closing `---` and the body are trimmed
/// while preserving any horizontal indentation on the first body line.
/// When no valid frontmatter block is present, the original content is returned
/// unchanged.
pub fn strip_frontmatter(content: &str) -> &str {
    match split_frontmatter(content) {
        Some((_, body)) => body.trim_start_matches(['\r', '\n']),
        None => content,
    }
}

/// Read a top-level scalar field, resolving quotes, block scalars (`>` / `|`)
/// and plain multi-line continuations. Nested keys are ignored.
pub fn scalar_field(frontmatter: &str, key: &str) -> Option<String> {
    let lines: Vec<&str> = frontmatter
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let prefix = format!("{key}:");
    for (index, line) in lines.iter().enumerate() {
        if line.starts_with([' ', '\t']) {
            continue;
        }
        let Some(value) = line.strip_prefix(prefix.as_str()) else {
            continue;
        };
        let continuation: Vec<&str> = lines[index + 1..]
            .iter()
            .copied()
            .take_while(|line| line.trim().is_empty() || line.starts_with([' ', '\t']))
            .collect();
        let value = value.trim();
        let resolved = match value.chars().next() {
            Some('>') => fold_block(&continuation, false),
            Some('|') => fold_block(&continuation, true),
            None => fold_block(&continuation, false),
            _ => {
                let mut text = value.to_string();
                for line in continuation
                    .iter()
                    .map(|line| line.trim())
                    .filter(|line| !line.is_empty())
                {
                    text.push(' ');
                    text.push_str(line);
                }
                unquote(text.trim())
            }
        };
        let resolved = resolved.trim().to_string();
        return (!resolved.is_empty()).then_some(resolved);
    }
    None
}

fn fold_block(lines: &[&str], literal: bool) -> String {
    let indent = lines
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| line.len() - line.trim_start().len())
        .min()
        .unwrap_or(0);
    let mut out = String::new();
    for line in lines {
        let text = if line.len() >= indent {
            &line[indent..]
        } else {
            line.trim_start()
        };
        if literal {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(text);
        } else if text.trim().is_empty() {
            out.push('\n');
        } else {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push(' ');
            }
            out.push_str(text.trim());
        }
    }
    out
}

fn unquote(value: &str) -> String {
    let bytes = value.as_bytes();
    let quoted = bytes.len() >= 2
        && (bytes[0] == b'"' || bytes[0] == b'\'')
        && bytes[bytes.len() - 1] == bytes[0];
    if !quoted {
        return value.to_string();
    }
    let inner = &value[1..value.len() - 1];
    if bytes[0] == b'\'' {
        return inner.replace("''", "'");
    }
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_plain_and_quoted_scalars() {
        let block = frontmatter_block("---\nname: example\ndescription: \"Do things\"\n---\nBody")
            .expect("frontmatter");
        assert_eq!(scalar_field(block, "name").as_deref(), Some("example"));
        assert_eq!(
            scalar_field(block, "description").as_deref(),
            Some("Do things")
        );
    }

    #[test]
    fn folds_block_scalars_and_ignores_nested_keys() {
        let content = "---\nname: paper-reader\nversion: 2\ndescription: >-\n  Read and explain a\n  research paper.\nmetadata:\n  description: nested value\n---\n# Body";
        let block = frontmatter_block(content).expect("frontmatter");
        assert_eq!(
            scalar_field(block, "description").as_deref(),
            Some("Read and explain a research paper.")
        );
        assert_eq!(scalar_field(block, "version").as_deref(), Some("2"));
    }

    #[test]
    fn keeps_literal_block_newlines() {
        let block = frontmatter_block("---\ndescription: |\n  first\n  second\n---\n").unwrap();
        assert_eq!(
            scalar_field(block, "description").as_deref(),
            Some("first\nsecond")
        );
    }

    #[test]
    fn reads_crlf_frontmatter() {
        let block = frontmatter_block("---\r\nname: crlf-skill\r\n---\r\nBody").unwrap();
        assert_eq!(scalar_field(block, "name").as_deref(), Some("crlf-skill"));
    }

    #[test]
    fn joins_multi_line_plain_scalars() {
        let block = frontmatter_block("---\ndescription: \"one\n  two\"\n---\n").unwrap();
        assert_eq!(
            scalar_field(block, "description").as_deref(),
            Some("one two")
        );
    }

    #[test]
    fn resolves_quote_escapes() {
        let block = frontmatter_block("---\ndescription: \"Say \\\"hi\\\"\"\nname: 'it''s'\n---\n")
            .unwrap();
        assert_eq!(
            scalar_field(block, "description").as_deref(),
            Some("Say \"hi\"")
        );
        assert_eq!(scalar_field(block, "name").as_deref(), Some("it's"));
    }

    #[test]
    fn missing_frontmatter_yields_none() {
        assert!(frontmatter_block("# Body only").is_none());
    }

    #[test]
    fn strip_frontmatter_removes_yaml_and_leading_blank_lines() {
        let content = "---\nname: paper-reader\ndescription: >-\n  Read papers.\n---\n\n# Instructions\nDo the work.\n";
        assert_eq!(strip_frontmatter(content), "# Instructions\nDo the work.\n");
    }

    #[test]
    fn strip_frontmatter_handles_crlf_bom_and_empty_block() {
        assert_eq!(
            strip_frontmatter("---\r\nname: crlf\r\n---\r\n\r\n  indented line\r\n"),
            "  indented line\r\n"
        );
        assert_eq!(strip_frontmatter("\u{feff}---\n---\nBody"), "Body");
        assert_eq!(strip_frontmatter("---\nname: only-meta\n---"), "");
    }

    #[test]
    fn strip_frontmatter_ignores_non_closing_dashes_and_unclosed_blocks() {
        let dashed = "---\nname: test\n---not-a-fence\n---\n# Real body";
        assert_eq!(strip_frontmatter(dashed), "# Real body");

        let unclosed = "---\nname: broken\n# Still here";
        assert_eq!(strip_frontmatter(unclosed), unclosed);

        let plain = "# Body only\n\n---\nHorizontal rule";
        assert_eq!(strip_frontmatter(plain), plain);
    }
}
