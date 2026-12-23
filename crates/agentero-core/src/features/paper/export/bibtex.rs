//! Local BibTeX writer.
//!
//! Why local when the translation server already writes BibTeX: the preflight
//! contract promises citekeys (`devlin2019bert` + `-a`/`-b` disambiguation)
//! and those keys must be **the same** in the panel preview, the copied text
//! and the saved file — including single-paper quick copies that must work
//! offline. Field content is escaped here (and entities decoded in
//! [`super::clean_text`]), which is the #916 regression surface. All other
//! structured formats still go through the translator.

use std::collections::HashMap;

use super::{AuthorName, ExportIssueItem, PreparedEntry};
use crate::features::paper::catalog::papers::PaperRecord;

/// Zotero item types with an explicit BibTeX mapping. Anything else — and any
/// non-empty unknown value — renders as `@misc` with a preflight warning.
fn known_entry_type(zotero_type: &str) -> Option<&'static str> {
    Some(match zotero_type {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => "article",
        "book" => "book",
        "conferencePaper" => "inproceedings",
        "bookSection" => "incollection",
        "thesis" => "phdthesis",
        "report" => "techreport",
        "preprint" => "misc",
        "webpage" | "document" | "presentation" | "email" | "letter" | "forumPost" | "blogPost"
        | "manuscript" | "map" | "artwork" | "patent" => "misc",
        _ => return None,
    })
}

/// BibTeX entry type for an effective Zotero item type.
pub(super) fn entry_type_for(zotero_type: &str) -> &'static str {
    known_entry_type(zotero_type).unwrap_or("misc")
}

/// Whether the Zotero type has no mapping (downgraded to `@misc` + warning).
pub(super) fn is_unknown_type(zotero_type: &str) -> bool {
    known_entry_type(zotero_type).is_none()
}

/// Characters that must not appear in a citekey.
fn valid_key(key: &str) -> bool {
    key.chars().all(|c| {
        !c.is_whitespace()
            && !c.is_control()
            && !matches!(c, '{' | '}' | ',' | '"' | '#' | '%' | '@' | '\\')
    })
}

/// Lowercase, alnum-only fragment of a name or word.
fn alnum_lower(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// English leading articles skipped when picking the key's title word.
const TITLE_ARTICLES: &[&str] = &["a", "an", "the"];

fn significant_words(title: &str) -> Vec<&str> {
    let words: Vec<&str> = title.split_whitespace().collect();
    if words.is_empty() {
        return words;
    }
    // Skip leading articles, but always keep at least one word.
    let mut start = 0;
    while start + 1 < words.len()
        && TITLE_ARTICLES
            .iter()
            .any(|a| words[start].eq_ignore_ascii_case(a))
    {
        start += 1;
    }
    words[start..].to_vec()
}

/// Cap a key fragment: CJK runs are capped tighter (6 chars) than Latin
/// words (24 chars).
fn cap_key_fragment(raw: &str) -> String {
    let has_cjk = super::has_cjk(raw);
    let limit = if has_cjk { 6 } else { 24 };
    raw.chars().take(limit).collect()
}

/// Generated citekey: `firstauthorYEARword` (`vaswani2017attention`,
/// `devlin2019bert`). With no author the first title word leads and the
/// second follows the year. A stored `bibtex_key` (Zotero/Better BibTeX
/// pinned key or import fallback) wins verbatim.
pub(super) fn citation_key(record: &PaperRecord, authors: &[AuthorName]) -> String {
    if let Some(stored) = record
        .bibtex_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && valid_key(s))
    {
        return stored.to_string();
    }
    let words = significant_words(record.title.trim());
    let (name_part, word_part) = if let Some(first) = authors.first() {
        (
            alnum_lower(&first.family),
            words
                .first()
                .map(|w| cap_key_fragment(&alnum_lower(w)))
                .unwrap_or_default(),
        )
    } else {
        (
            words
                .first()
                .map(|w| cap_key_fragment(&alnum_lower(w)))
                .unwrap_or_default(),
            words
                .get(1)
                .map(|w| cap_key_fragment(&alnum_lower(w)))
                .unwrap_or_default(),
        )
    };
    let year = super::year_of(record)
        .map(|y| y.to_string())
        .unwrap_or_default();
    let key = format!("{name_part}{year}{word_part}");
    if key.is_empty() {
        "paper".to_string()
    } else {
        key
    }
}

/// Conflict-normalized form of a key: lowercase (whitespace and other
/// non-alphanumerics collapse), so `Key2026` and `key 2026` collide.
fn key_identity(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// `0 → "a"`, `25 → "z"`, `26 → "aa"` (bijective base-26).
fn suffix_letters(mut index: usize) -> String {
    let mut out: Vec<u8> = Vec::new();
    loop {
        out.push(b'a' + (index % 26) as u8);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    out.reverse();
    String::from_utf8(out).expect("ascii suffix")
}

/// Assign citekeys in entry order (deterministic): the first entry keeps the
/// generated/stored key, later collisions get `-a`, `-b`, … and a
/// `key_conflict` warning. New keys are never written back to the catalog.
pub(super) fn assign_keys(entries: &mut [PreparedEntry]) {
    let mut taken: HashMap<String, String> = HashMap::new(); // identity → final key
    for e in entries.iter_mut() {
        let base = citation_key(&e.record, &e.authors);
        let identity = key_identity(&base);
        let final_key = if taken.contains_key(&identity) {
            let mut index = 0usize;
            loop {
                let candidate = format!("{base}-{}", suffix_letters(index));
                if !taken.contains_key(&key_identity(&candidate)) {
                    break candidate;
                }
                index += 1;
            }
        } else {
            base.clone()
        };
        taken.insert(identity, final_key.clone());
        if final_key != base {
            e.warnings.push(ExportIssueItem {
                path: e.record.path.clone(),
                title: e.record.title.trim().to_string(),
                code: super::preflight::CODE_KEY_CONFLICT.into(),
                message: format!("citekey '{base}' renamed to '{final_key}'"),
                fields: Vec::new(),
                renamed_key: Some(final_key.clone()),
                other_path: None,
            });
        }
        e.key = final_key;
    }
}

/// Escape a literal for a braced BibTeX value (#916: content is entity
/// *decoded* first, then `& % $ # _ { }` are backslash-escaped and `\ ~ ^`
/// get their macro forms; newlines fold to spaces).
pub(super) fn escape_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for c in raw.chars() {
        match c {
            '\n' | '\r' | '\t' => out.push(' '),
            '&' | '%' | '$' | '#' | '_' | '{' | '}' => {
                out.push('\\');
                out.push(c);
            }
            '\\' => out.push_str("\\textbackslash{}"),
            '~' => out.push_str("\\textasciitilde{}"),
            '^' => out.push_str("\\textasciicircum{}"),
            _ => out.push(c),
        }
    }
    out
}

/// BibTeX author list: `Last, First and Last, First`; literal names are
/// brace-protected (`{Zhang San}`). Braces around `Last, First` would make
/// BibTeX read the whole name as a surname, so they stay only where a part
/// holds a comma or an "and" that BibTeX would split on.
pub(super) fn bibtex_authors(authors: &[AuthorName]) -> String {
    let splits = |part: &str| {
        part.is_empty()
            || part.contains(',')
            || part
                .split_whitespace()
                .any(|word| word.eq_ignore_ascii_case("and"))
    };
    authors
        .iter()
        .map(|a| {
            if a.literal || a.given.is_empty() {
                format!("{{{}}}", a.family)
            } else if splits(&a.family) || splits(&a.given) {
                format!("{{{}, {}}}", a.family, a.given)
            } else {
                format!("{}, {}", a.family, a.given)
            }
        })
        .collect::<Vec<_>>()
        .join(" and ")
}

/// Page ranges use BibTeX's `--` (single `-`, en/em dashes normalized).
/// Dashes between non-space characters are ranges; others stay single.
fn normalize_pages(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::with_capacity(raw.len() + 4);
    for (i, &c) in chars.iter().enumerate() {
        if !matches!(c, '-' | '–' | '—') {
            out.push(c);
            continue;
        }
        let prev = i > 0 && !matches!(chars[i - 1], ' ' | ',' | ';');
        let next = i + 1 < chars.len() && !matches!(chars[i + 1], ' ' | ',' | ';');
        out.push_str(if prev && next { "--" } else { "-" });
    }
    out
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

/// Non-internal tags as a `keywords` value.
fn keywords(record: &PaperRecord) -> Option<String> {
    let tags: Vec<String> = record
        .tags
        .iter()
        .filter(|t| !crate::features::paper::catalog::papers::is_internal_tag_name(&t.name))
        .map(|t| t.name.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    (!tags.is_empty()).then(|| tags.join(", "))
}

fn non_empty(v: Option<&String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Render the whole file: one entry per block, blank line between.
pub(super) fn render_entries(entries: &[PreparedEntry]) -> String {
    entries
        .iter()
        .map(render_entry)
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn render_entry(e: &PreparedEntry) -> String {
    let r = &e.record;
    let mut fields: Vec<(&'static str, String)> = Vec::new();

    if !e.authors.is_empty() {
        fields.push(("author", bibtex_authors(&e.authors)));
    }
    let title = r.title.trim();
    if !title.is_empty() {
        // Extra braces protect the title's casing from bibliography styles;
        // the field writer adds the outer value braces (`{{…}}` in the file).
        fields.push(("title", format!("{{{}}}", escape_value(title))));
    }

    let journal = non_empty(r.publication.as_ref());
    let year = super::year_of(r).map(|y| y.to_string());
    let month = super::month_of(r).map(|m| MONTHS[(m - 1) as usize].to_string());
    let volume = non_empty(r.volume.as_ref());
    let number = non_empty(r.issue.as_ref());
    let pages = non_empty(r.pages.as_ref()).map(|p| normalize_pages(&p));
    let publisher = non_empty(r.publisher.as_ref());
    let address = non_empty(r.place.as_ref());
    let series = non_empty(r.series.as_ref());
    let doi = non_empty(r.doi.as_ref());
    let arxiv = non_empty(r.arxiv_id.as_ref());
    let url = super::export_link(r).filter(|_| doi.is_none());
    let kw = keywords(r);
    let abstract_note = non_empty(r.abstract_text.as_ref());
    let language = non_empty(r.language.as_ref());
    let note = non_empty(r.pmid.as_ref()).map(|p| format!("PMID: {p}"));

    match e.entry_type {
        "article" => {
            push_opt(&mut fields, "journal", journal);
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            push_opt(&mut fields, "volume", volume);
            push_opt(&mut fields, "number", number);
            push_opt(&mut fields, "pages", pages);
            push_opt(&mut fields, "issn", non_empty(r.issn.as_ref()));
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
        "book" => {
            push_opt(&mut fields, "publisher", publisher);
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            push_opt(&mut fields, "address", address);
            push_opt(&mut fields, "series", series);
            push_opt(&mut fields, "isbn", non_empty(r.isbn.as_ref()));
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
        "inproceedings" | "incollection" => {
            push_opt(&mut fields, "booktitle", journal);
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            push_opt(&mut fields, "publisher", publisher);
            push_opt(&mut fields, "address", address);
            push_opt(&mut fields, "pages", pages);
            push_opt(&mut fields, "series", series);
            push_opt(&mut fields, "isbn", non_empty(r.isbn.as_ref()));
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
        "phdthesis" => {
            push_opt(&mut fields, "school", publisher);
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            push_opt(&mut fields, "address", address);
            push_opt(&mut fields, "pages", pages);
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
        "techreport" => {
            push_opt(&mut fields, "institution", publisher);
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            push_opt(&mut fields, "number", number);
            push_opt(&mut fields, "address", address);
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
        _ => {
            // misc: preprints carry eprint fields; webpages link via
            // `howpublished = {\url{…}}`.
            if e.zotero_type == "preprint" && arxiv.is_some() {
                push_opt(&mut fields, "eprint", arxiv.clone());
                fields.push(("archivePrefix", "arXiv".to_string()));
            }
            push_opt(&mut fields, "year", year);
            push_opt(&mut fields, "month", month);
            if e.zotero_type != "preprint" {
                if let Some(u) = super::export_link(r) {
                    if doi.is_none() {
                        fields.push(("howpublished", format!("\\url{{{}}}", escape_value(&u))));
                    }
                }
            }
            push_doi_url(&mut fields, doi, url);
            push_tail(&mut fields, note, kw, language, abstract_note);
        }
    }

    let body = fields
        .iter()
        .enumerate()
        .map(|(i, (name, value))| {
            let comma = if i + 1 < fields.len() { "," } else { "" };
            format!("  {name} = {{{value}}}{comma}")
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("@{}{{{},\n{}\n}}", e.entry_type, e.key, body)
}

fn push_opt(fields: &mut Vec<(&'static str, String)>, name: &'static str, value: Option<String>) {
    if let Some(v) = value.filter(|v| !v.trim().is_empty()) {
        fields.push((name, escape_value(&v)));
    }
}

/// `doi` when present, else `url` (never both: they point at the same page).
fn push_doi_url(
    fields: &mut Vec<(&'static str, String)>,
    doi: Option<String>,
    url: Option<String>,
) {
    if let Some(d) = doi {
        fields.push(("doi", escape_value(&d)));
    } else if let Some(u) = url {
        fields.push(("url", escape_value(&u)));
    }
}

fn push_tail(
    fields: &mut Vec<(&'static str, String)>,
    note: Option<String>,
    keywords: Option<String>,
    language: Option<String>,
    abstract_note: Option<String>,
) {
    push_opt(fields, "note", note);
    push_opt(fields, "keywords", keywords);
    push_opt(fields, "language", language);
    push_opt(fields, "abstract", abstract_note);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::export::{
        default_filename, generate_local, parse_authors, ExportSelection, ExportStyle, LocalFormat,
    };

    fn fixture(path: &str, title: &str) -> PaperRecord {
        let id = path.replace(['/', '\\'], "-");
        PaperRecord::local_pdf(id, title.to_string()).at_path(path)
    }

    #[test]
    fn key_is_author_year_word() {
        let mut r = fixture("papers/attention", "Attention Is All You Need");
        r.authors = vec!["Ashish Vaswani".into()];
        r.year = Some(2017);
        assert_eq!(citation_key(&r, &parse_authors(&r)), "vaswani2017attention");
    }

    #[test]
    fn key_skips_leading_article() {
        let mut r = fixture("papers/bert", "The BERT Paper");
        r.authors = vec!["Jacob Devlin".into()];
        r.year = Some(2019);
        assert_eq!(citation_key(&r, &parse_authors(&r)), "devlin2019bert");
    }

    #[test]
    fn stored_bibtex_key_wins() {
        let mut r = fixture("papers/bert", "The BERT Paper");
        r.authors = vec!["Jacob Devlin".into()];
        r.year = Some(2019);
        r.bibtex_key = Some("devlin2019bert".into());
        assert_eq!(citation_key(&r, &parse_authors(&r)), "devlin2019bert");
    }

    #[test]
    fn key_without_author_leads_with_title() {
        let mut r = fixture("papers/anon", "A Study of Things");
        r.year = Some(2020);
        // No author: first significant word leads, second follows the year.
        assert_eq!(citation_key(&r, &parse_authors(&r)), "study2020of");
    }

    #[test]
    fn key_cjk_cap() {
        let mut r = fixture("papers/cjk", "面向大模型的高效训练方法综述研究");
        r.authors = vec!["张三".into()];
        r.year = Some(2026);
        // CJK fragments cap at 6 chars.
        assert_eq!(citation_key(&r, &parse_authors(&r)), "张三2026面向大模型的");
    }

    #[test]
    fn escape_value_covers_specials() {
        assert_eq!(escape_value("A & B"), "A \\& B");
        assert_eq!(escape_value("100%_done"), "100\\%\\_done");
        assert_eq!(escape_value("a$b#c"), "a\\$b\\#c");
        assert_eq!(escape_value("{x}"), "\\{x\\}");
        assert_eq!(escape_value("a\\b"), "a\\textbackslash{}b");
        assert_eq!(
            escape_value("x~y^z"),
            "x\\textasciitilde{}y\\textasciicircum{}z"
        );
        assert_eq!(escape_value("line\nbreak"), "line break");
    }

    #[test]
    fn pages_use_bibtex_ranges() {
        assert_eq!(normalize_pages("123-125"), "123--125");
        assert_eq!(normalize_pages("12–15"), "12--15");
        assert_eq!(normalize_pages("e1-e5"), "e1--e5");
        assert_eq!(normalize_pages("S1-S9, 20-25"), "S1--S9, 20--25");
        assert_eq!(normalize_pages(" -5"), " -5");
    }

    #[test]
    fn entry_types_map_and_downgrade() {
        assert_eq!(entry_type_for("journalArticle"), "article");
        assert_eq!(entry_type_for("conferencePaper"), "inproceedings");
        assert_eq!(entry_type_for("preprint"), "misc");
        assert_eq!(entry_type_for("webpage"), "misc");
        assert!(is_unknown_type("statute"));
        assert_eq!(entry_type_for("statute"), "misc");
        assert!(!is_unknown_type("webpage"));
    }

    fn article_record() -> PaperRecord {
        let mut r = fixture(
            "papers/bert",
            "BERT: Pre-training of Deep Bidirectional Transformers",
        );
        r.authors = vec!["Jacob Devlin".into(), "Ming-Wei Chang".into()];
        r.year = Some(2019);
        r.date = Some("2019-06".into());
        r.zotero_item_type = Some("journalArticle".into());
        r.publication = Some("NAACL-HLT".into());
        r.volume = Some("1".into());
        r.issue = Some("1".into());
        r.pages = Some("4171-4186".into());
        r.doi = Some("10.18653/v1/N19-1423".into());
        r.tags = vec!["nlp".into(), "@arxiv:cs.CL".into()];
        r
    }

    #[test]
    fn renders_article_entry() {
        let out = generate_local(&[article_record()], LocalFormat::BibTex);
        let expected = "@article{devlin2019bert,
  author = {Devlin, Jacob and Chang, Ming-Wei},
  title = {{BERT: Pre-training of Deep Bidirectional Transformers}},
  journal = {NAACL-HLT},
  year = {2019},
  month = {jun},
  volume = {1},
  number = {1},
  pages = {4171--4186},
  doi = {10.18653/v1/N19-1423},
  keywords = {nlp}
}";
        assert_eq!(out.content, expected);
        assert_eq!(out.count, 1);
        assert!(out.report.warnings.is_empty(), "{:?}", out.report.warnings);
    }

    #[test]
    fn renders_preprint_with_eprint() {
        let mut r = fixture("papers/attention", "Attention Is All You Need");
        r.paper_type = crate::features::paper::catalog::papers::PaperKind::Arxiv;
        r.authors = vec!["Ashish Vaswani".into()];
        r.year = Some(2017);
        r.arxiv_id = Some("1706.03762".into());
        r.zotero_item_type = Some("preprint".into());
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert!(out.content.contains("@misc{vaswani2017attention,"));
        assert!(out.content.contains("eprint = {1706.03762},"));
        assert!(out.content.contains("archivePrefix = {arXiv},"));
        // arXiv papers carry their abs URL when no DOI.
        assert!(out
            .content
            .contains("url = {https://arxiv.org/abs/1706.03762}"));
    }

    #[test]
    fn conflict_suffixes_are_deterministic() {
        let mut a = article_record();
        a.path = "papers/a".into();
        let mut b = article_record();
        b.path = "papers/b".into();
        let out = generate_local(&[a, b], LocalFormat::BibTex);
        assert!(out.content.contains("@article{devlin2019bert,\n"));
        assert!(out.content.contains("@article{devlin2019bert-a,\n"));
        let conflict: Vec<_> = out
            .report
            .warnings
            .iter()
            .filter(|w| w.code == "key_conflict")
            .collect();
        assert_eq!(conflict.len(), 1);
        assert_eq!(conflict[0].renamed_key.as_deref(), Some("devlin2019bert-a"));
        assert_eq!(conflict[0].path, "papers/b");
    }

    #[test]
    fn conflict_is_case_insensitive() {
        let mut a = article_record();
        a.bibtex_key = Some("Devlin2019BERT".into());
        a.path = "papers/a".into();
        let mut b = article_record();
        b.path = "papers/b".into();
        let out = generate_local(&[a, b], LocalFormat::BibTex);
        assert!(out.content.contains("@article{Devlin2019BERT,\n"));
        assert!(out.content.contains("@article{devlin2019bert-a,\n"));
    }

    #[test]
    fn html_entities_are_decoded_then_escaped() {
        // #916: stored entities must not survive as \&lt; in the .bib.
        let mut r = article_record();
        r.title = "R&D &lt;b&gt; 100% &amp; more".into();
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert!(
            out.content
                .contains("title = {{R\\&D <b> 100\\% \\& more}}"),
            "{}",
            out.content
        );
        let cleaned: Vec<_> = out
            .report
            .warnings
            .iter()
            .filter(|w| w.code == "cleaned_field")
            .collect();
        assert_eq!(cleaned.len(), 1);
        assert_eq!(cleaned[0].fields, vec!["title".to_string()]);
    }

    #[test]
    fn missing_fields_warn_but_export() {
        let mut r = article_record();
        r.year = None;
        r.date = None;
        r.publication = None;
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert_eq!(out.count, 1);
        let missing: Vec<_> = out
            .report
            .warnings
            .iter()
            .filter(|w| w.code == "missing_fields")
            .collect();
        assert_eq!(missing.len(), 1);
        assert_eq!(
            missing[0].fields,
            vec!["journal".to_string(), "year".to_string()]
        );
    }

    #[test]
    fn entries_without_title_and_author_are_skipped() {
        let mut r = article_record();
        r.title = "   ".into();
        r.authors = vec![];
        r.creators = None;
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert_eq!(out.count, 0);
        assert!(out.content.is_empty());
        assert_eq!(out.report.skipped.len(), 1);
        assert_eq!(out.report.skipped[0].path, "papers/bert");
    }

    #[test]
    fn duplicate_identifiers_are_flagged_not_dropped() {
        let mut a = article_record();
        a.path = "papers/a".into();
        let mut b = article_record();
        b.path = "papers/b".into();
        b.title = "BERT (arXiv copy)".into();
        b.bibtex_key = None;
        let out = generate_local(&[a, b], LocalFormat::BibTex);
        assert_eq!(out.count, 2);
        let dupes: Vec<_> = out
            .report
            .warnings
            .iter()
            .filter(|w| w.code == "duplicate")
            .collect();
        assert_eq!(dupes.len(), 1);
        assert_eq!(dupes[0].path, "papers/b");
        assert_eq!(dupes[0].other_path.as_deref(), Some("papers/a"));
        assert_eq!(dupes[0].fields, vec!["doi".to_string()]);
    }

    #[test]
    fn chinese_authors_are_not_inverted() {
        let mut r = fixture("papers/cjk", "深度学习综述");
        r.authors = vec!["张三".into(), "李四".into()];
        r.year = Some(2026);
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert!(out.content.contains("author = {{张三} and {李四}},"));
    }

    #[test]
    fn braces_only_names_bibtex_would_misread() {
        let mut r = article_record();
        r.creators = Some(serde_json::json!([
            {"creatorType": "author", "firstName": "Ludwig", "lastName": "van Beethoven"},
            {"creatorType": "author", "firstName": "Martin Luther, Jr.", "lastName": "King"},
            {"creatorType": "author", "name": "Barnes and Noble"},
        ]));
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert!(
            out.content.contains(
                "author = {van Beethoven, Ludwig and {King, Martin Luther, Jr.} and {Barnes and Noble}},"
            ),
            "{}",
            out.content
        );

        let mut r = article_record();
        r.creators = None;
        r.authors = vec![
            "Centers for Disease Control and Prevention".into(),
            "OpenAI".into(),
            "Ashish Vaswani".into(),
        ];
        let out = generate_local(&[r], LocalFormat::BibTex);
        assert!(
            out.content.contains(
                "author = {{Prevention, Centers for Disease Control and} and {OpenAI} and Vaswani, Ashish},"
            ),
            "{}",
            out.content
        );
    }

    #[test]
    fn default_filename_matches_scope_and_style() {
        let folder = ExportSelection::Folder {
            path: "papers/NLP".into(),
            recursive: true,
        };
        assert!(
            default_filename(&folder, LocalFormat::BibTex).starts_with("papers-nlp-2"),
            "{:?}",
            default_filename(&folder, LocalFormat::BibTex)
        );
        assert!(default_filename(&folder, LocalFormat::Text(ExportStyle::Apa)).contains("-apa-2"));
        assert!(
            default_filename(&ExportSelection::All, LocalFormat::BibTex).starts_with("library-2")
        );
        assert!(default_filename(
            &ExportSelection::Paths { paths: vec![] },
            LocalFormat::BibTex
        )
        .starts_with("papers-selection-2"));
    }
}
