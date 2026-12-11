//! Plain-text citation formatters: APA 7, GB/T 7714-2015 and MLA 9.
//!
//! Local by design (option A of the export design): a few hundred lines,
//! offline, snapshot-tested. Chinese-language entries follow the Chinese
//! conventions of GB/T 7714 (full author names, `等` instead of `et al`);
//! names are never force-split into «family, initials» when they are CJK.
//!
//! Output is plain text without emphasis markers so citations paste cleanly
//! anywhere; entries are separated by a blank line. Order follows the
//! selection order, no `[1]` numbering (add numbering when a CSL pipeline
//! lands).

use super::{AuthorName, ExportStyle, PreparedEntry};
use crate::features::paper::catalog::papers::PaperRecord;

/// Render all citations, one per line pair.
pub(super) fn render_citations(entries: &[PreparedEntry], style: ExportStyle) -> String {
    entries
        .iter()
        .map(|e| match style {
            ExportStyle::Apa => render_apa(e),
            ExportStyle::Gbt7714 => render_gbt(e),
            ExportStyle::Mla => render_mla(e),
        })
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

// ---------- shared helpers ----------

/// Strip one trailing sentence terminator so the style can add its own.
fn strip_terminal(text: &str) -> &str {
    let t = text.trim_end();
    t.strip_suffix('。')
        .or_else(|| t.strip_suffix('.'))
        .unwrap_or(t)
}

fn title_of(e: &PreparedEntry) -> String {
    e.record.title.trim().to_string()
}

/// `2026` / `2026-05` / `2026-05-17` from `date`, else `year`.
fn date_text(record: &PaperRecord) -> Option<String> {
    let d = record
        .date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if d.len() >= 4 && d[..4].chars().all(|c| c.is_ascii_digit()) {
        return Some(d.to_string());
    }
    record.year.map(|y| y.to_string())
}

fn link_of(e: &PreparedEntry) -> Option<String> {
    super::export_link(&e.record)
}

/// Whether the entry reads as Chinese (CJK author or title) — drives GB/T's
/// `等` and full-name author conventions.
fn doc_is_chinese(e: &PreparedEntry) -> bool {
    super::has_cjk(&e.record.title) || e.authors.iter().any(|a| super::has_cjk(&a.family))
}

/// En-dash page range (APA/MLA): `123-125` → `123–125`.
fn en_dash_pages(pages: &str) -> String {
    pages.replace('-', "–")
}

// ---------- APA 7 ----------

/// APA initials: `Jean-Paul` → `J.-P.`, `Ashish` → `A.`.
fn apa_author(a: &AuthorName) -> String {
    if a.literal {
        return a.family.clone();
    }
    if a.given.is_empty() {
        return a.family.clone();
    }
    let initials: Vec<String> = a
        .given
        .split_whitespace()
        .map(|token| {
            token
                .split('-')
                .filter(|part| !part.is_empty())
                .map(|part| {
                    let c = part.chars().next().unwrap_or(' ');
                    c.to_uppercase().to_string() + "."
                })
                .collect::<Vec<_>>()
                .join("-")
        })
        .collect();
    format!("{}, {}", a.family, initials.join(" "))
}

/// APA author list: up to 20 authors (`A, B, & C`); 21+ lists 19, `...`,
/// then the last.
fn apa_authors(authors: &[AuthorName]) -> String {
    if authors.is_empty() {
        return String::new();
    }
    if authors.len() == 1 {
        return apa_author(&authors[0]);
    }
    if authors.len() > 20 {
        let head: Vec<String> = authors[..19].iter().map(apa_author).collect();
        return format!(
            "{}, ... {}",
            head.join(", "),
            apa_author(authors.last().unwrap())
        );
    }
    let head: Vec<String> = authors[..authors.len() - 1]
        .iter()
        .map(apa_author)
        .collect();
    format!(
        "{}, & {}",
        head.join(", "),
        apa_author(authors.last().unwrap())
    )
}

fn render_apa(e: &PreparedEntry) -> String {
    let r = &e.record;
    let title_raw = title_of(e);
    let title = strip_terminal(&title_raw);
    let year = super::year_of(r)
        .map(|y| y.to_string())
        .unwrap_or_else(|| "n.d.".into());
    let head = if e.authors.is_empty() {
        // No author: the title moves into the author slot.
        format!("{} ({})", title, year)
    } else {
        format!("{} ({})", apa_authors(&e.authors), year)
    };
    let mut parts: Vec<String> = vec![format!("{}. {}", head, title)];

    let journal = r
        .publication
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let volume = r.volume.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let issue = r.issue.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let pages = r.pages.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let publisher = r
        .publisher
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let link = link_of(e);

    let tail = match e.zotero_type.as_str() {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => {
            let mut s = String::new();
            if let Some(j) = journal {
                s.push_str(j);
                match (volume, issue) {
                    (Some(v), Some(i)) => s.push_str(&format!(", {v}({i})")),
                    (Some(v), None) => s.push_str(&format!(", {v}")),
                    (None, Some(i)) => s.push_str(&format!(" ({i})")),
                    _ => {}
                }
                if let Some(p) = pages {
                    s.push_str(&format!(", {}", en_dash_pages(p)));
                }
            }
            s
        }
        "conferencePaper" | "bookSection" => {
            let mut s = String::new();
            if let Some(j) = journal {
                s.push_str("In ");
                s.push_str(j);
                if let Some(p) = pages {
                    s.push_str(&format!(" (pp. {})", en_dash_pages(p)));
                }
            }
            if let Some(p) = publisher {
                if !s.is_empty() {
                    s.push_str(". ");
                }
                s.push_str(p);
            }
            s
        }
        "preprint" => "arXiv".to_string(),
        "book" => publisher.unwrap_or_default().to_string(),
        "thesis" => {
            let mut s = String::new();
            if !title.is_empty() {
                s.push_str("(Thesis). ");
            }
            if let Some(p) = publisher {
                s.push_str(p);
            }
            s
        }
        "webpage" => journal.unwrap_or_default().to_string(),
        _ => {
            // report and everything else: publisher or source
            publisher
                .map(|p| p.to_string())
                .or_else(|| r.source_url.as_deref().map(|s| s.trim().to_string()))
                .unwrap_or_default()
        }
    };
    if !tail.trim().is_empty() {
        parts.push(tail.trim().to_string());
    }
    let mut out = parts.join(". ");
    out.push('.');
    if let Some(u) = link {
        out = format!("{out} {u}.");
    }
    out
}

// ---------- GB/T 7714-2015 ----------

/// GB/T author: `VASWANI A`; hyphenated givens keep the hyphen (`J-P`);
/// CJK/literal names stay whole (`张三`).
fn gbt_author(a: &AuthorName) -> String {
    if a.literal || super::has_cjk(&a.family) {
        return a.family.clone();
    }
    let initials = a
        .given
        .split_whitespace()
        .map(|token| {
            token
                .split('-')
                .filter(|part| !part.is_empty())
                .map(|part| {
                    part.chars()
                        .next()
                        .unwrap_or(' ')
                        .to_uppercase()
                        .to_string()
                })
                .collect::<Vec<_>>()
                .join("-")
        })
        .collect::<Vec<_>>()
        .join(" ");
    if initials.is_empty() {
        a.family.to_uppercase()
    } else {
        format!("{} {}", a.family.to_uppercase(), initials)
    }
}

/// GB/T author list: up to three listed, then `等` (Chinese) / `et al`.
fn gbt_authors(authors: &[AuthorName], chinese: bool) -> String {
    if authors.is_empty() {
        return String::new();
    }
    let mut names: Vec<String> = authors.iter().map(gbt_author).collect();
    if authors.len() > 3 {
        names.truncate(3);
        let suffix = if chinese { "等" } else { "et al" };
        return format!("{}, {}", names.join(", "), suffix);
    }
    names.join(", ")
}

fn render_gbt(e: &PreparedEntry) -> String {
    let r = &e.record;
    let chinese = doc_is_chinese(e);
    let title_raw = title_of(e);
    let title = strip_terminal(&title_raw);
    let authors = gbt_authors(&e.authors, chinese);
    let year = super::year_of(r).map(|y| y.to_string());
    let journal = r
        .publication
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let volume = r.volume.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let issue = r.issue.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let pages = r.pages.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let publisher = r
        .publisher
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let place = r.place.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let link = link_of(e);

    let mut out = String::new();
    if !authors.is_empty() {
        out.push_str(&format!("{authors}. "));
    }
    out.push_str(&format!("{title}{}", gbt_type_marker(e)));

    match e.zotero_type.as_str() {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => {
            let mut seg = String::new();
            if let Some(j) = journal {
                seg.push_str(j);
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            if let Some(v) = volume {
                seg.push_str(&format!(", {v}"));
                if let Some(i) = issue {
                    seg.push_str(&format!("({i})"));
                }
            }
            if let Some(p) = pages {
                seg.push_str(&format!(": {p}"));
            }
            if seg.is_empty() {
                out.push('.');
            } else {
                out.push_str(&format!(" {seg}."));
            }
        }
        "conferencePaper" | "bookSection" => {
            // 题名[C]//会议录名称. 出版地: 出版者, 出版年: 页码.
            let mut seg = String::new();
            if let Some(j) = journal {
                seg.push_str(j);
            }
            if place.is_some() || publisher.is_some() {
                if !seg.is_empty() {
                    seg.push_str(". ");
                }
                if let Some(p) = place {
                    seg.push_str(&format!("{p}: "));
                }
                if let Some(p) = publisher {
                    seg.push_str(p);
                }
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(&format!(", {y}"));
                } else {
                    seg.push_str(y);
                }
            }
            if let Some(p) = pages {
                seg.push_str(&format!(": {p}"));
            }
            if seg.is_empty() {
                out.push('.');
            } else {
                out.push_str(&format!("{seg}."));
            }
        }
        "preprint" => {
            // 题名[EB/OL]. arXiv:1706.03762, 2017. https://arxiv.org/abs/…
            let aid = r
                .arxiv_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut seg = String::new();
            if let Some(a) = aid {
                seg.push_str(&format!("arXiv:{a}"));
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(&format!(", {y}"));
                } else {
                    seg.push_str(y);
                }
            }
            if !seg.is_empty() {
                out.push_str(&format!(" {seg}."));
            }
            if let Some(u) = link {
                out.push_str(&format!(" {u}."));
            } else if seg.is_empty() {
                out.push('.');
            }
        }
        "webpage" => {
            // 题名[EB/OL]. (发布日期). 获取路径
            out.push(' ');
            if let Some(d) = date_text(r) {
                out.push_str(&format!("({d}). "));
            } else if let Some(y) = &year {
                out.push_str(&format!("({y}). "));
            }
            if let Some(u) = link {
                out.push_str(&u);
            }
        }
        _ => {
            // book / thesis / report: 题名[M]. 出版地: 出版者, 年.
            let mut seg = String::new();
            if place.is_some() || publisher.is_some() {
                if let Some(p) = place {
                    seg.push_str(&format!("{p}: "));
                }
                if let Some(p) = publisher {
                    seg.push_str(p);
                }
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            if seg.is_empty() {
                out.push('.');
            } else {
                out.push_str(&format!(" {seg}."));
            }
            if e.zotero_type == "report" {
                if let Some(u) = link {
                    out.push_str(&format!(" {u}"));
                }
            }
        }
    }
    out
}

/// GB/T document-type marker including its separator: `[J].`, `[C]//`,
/// `[M].`, `[M]//`, `[D].`, `[R].`, `[EB/OL].` or `[Z].`.
fn gbt_type_marker(e: &PreparedEntry) -> String {
    match e.zotero_type.as_str() {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => "[J].",
        "conferencePaper" => "[C]//",
        "book" => "[M].",
        "bookSection" => "[M]//",
        "thesis" => "[D].",
        "report" => "[R].",
        "preprint" | "webpage" => "[EB/OL].",
        _ => "[Z].",
    }
    .to_string()
}

// ---------- MLA 9 ----------

/// MLA author: `Family, Given`.
fn mla_author(a: &AuthorName) -> String {
    if a.literal || a.given.is_empty() {
        a.family.clone()
    } else {
        format!("{}, {}", a.family, a.given)
    }
}

/// MLA author list: two (`A, and B`) or three+ (`A, et al`). No trailing
/// period — the renderer adds sentence punctuation.
fn mla_authors(authors: &[AuthorName]) -> String {
    if authors.is_empty() {
        return String::new();
    }
    if authors.len() == 1 {
        return mla_author(&authors[0]);
    }
    if authors.len() == 2 {
        return format!(
            "{}, and {}",
            mla_author(&authors[0]),
            mla_author(&authors[1])
        );
    }
    format!("{}, et al", mla_author(&authors[0]))
}

fn render_mla(e: &PreparedEntry) -> String {
    let r = &e.record;
    let title_raw = title_of(e);
    let title = strip_terminal(&title_raw);
    let year = super::year_of(r).map(|y| y.to_string());
    let journal = r
        .publication
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let volume = r.volume.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let issue = r.issue.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let pages = r.pages.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let publisher = r
        .publisher
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let link = link_of(e);

    let mut out = String::new();
    if !e.authors.is_empty() {
        out.push_str(&format!("{}. ", mla_authors(&e.authors)));
    }

    match e.zotero_type.as_str() {
        "journalArticle" | "magazineArticle" | "newspaperArticle" => {
            // Article title in quotes; container italic — plain text here.
            out.push_str(&format!("\"{title}.\" "));
            let mut seg = String::new();
            if let Some(j) = journal {
                seg.push_str(j);
                if let Some(v) = volume {
                    seg.push_str(&format!(", vol. {v}"));
                }
                if let Some(i) = issue {
                    seg.push_str(&format!(", no. {i}"));
                }
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            if let Some(p) = pages {
                seg.push_str(&format!(", pp. {}", en_dash_pages(p)));
            }
            out.push_str(seg.trim());
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
        "conferencePaper" | "bookSection" => {
            out.push_str(&format!("\"{title}.\" "));
            let mut seg = String::new();
            if let Some(j) = journal {
                seg.push_str(j);
            }
            if let Some(p) = publisher {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(p);
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            if let Some(p) = pages {
                seg.push_str(&format!(", pp. {}", en_dash_pages(p)));
            }
            out.push_str(seg.trim());
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
        "preprint" => {
            out.push_str(&format!("\"{title}.\" "));
            let mut seg = String::from("arXiv");
            if let Some(y) = &year {
                seg.push_str(&format!(", {y}"));
            }
            if let Some(aid) = r
                .arxiv_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                seg.push_str(&format!(", arXiv:{aid}"));
            }
            out.push_str(&seg);
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
        "book" => {
            // Standalone works: title italic (plain text).
            out.push_str(&format!("{title}. "));
            let mut seg = String::new();
            if let Some(p) = publisher {
                seg.push_str(p);
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            out.push_str(seg.trim());
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
        "webpage" => {
            out.push_str(&format!("\"{title}.\" "));
            let mut seg = String::new();
            if let Some(j) = journal {
                seg.push_str(j);
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            out.push_str(seg.trim());
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
        _ => {
            out.push_str(&format!("\"{title}.\" "));
            let mut seg = String::new();
            if let Some(p) = publisher {
                seg.push_str(p);
            }
            if let Some(y) = &year {
                if !seg.is_empty() {
                    seg.push_str(", ");
                }
                seg.push_str(y);
            }
            out.push_str(seg.trim());
            out.push('.');
            if let Some(u) = link {
                out.push_str(&format!(" {u}"));
            }
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::catalog::papers::PaperKind;
    use crate::features::paper::export::{generate_local, LocalFormat};

    fn fixture(path: &str, title: &str) -> PaperRecord {
        let id = path.replace(['/', '\\'], "-");
        PaperRecord::local_pdf(id, title.to_string()).at_path(path)
    }

    /// English journal article (4 authors, volume/issue/pages, DOI).
    fn journal_record() -> PaperRecord {
        let mut r = fixture(
            "papers/bert",
            "BERT: Pre-training of Deep Bidirectional Transformers",
        );
        r.authors = vec![
            "Jacob Devlin".into(),
            "Ming-Wei Chang".into(),
            "Kenton Lee".into(),
            "Kristina Toutanova".into(),
        ];
        r.year = Some(2019);
        r.date = Some("2019-06".into());
        r.zotero_item_type = Some("journalArticle".into());
        r.publication = Some("Proceedings of NAACL-HLT".into());
        r.volume = Some("1".into());
        r.issue = Some("1".into());
        r.pages = Some("4171-4186".into());
        r.doi = Some("10.18653/v1/N19-1423".into());
        r
    }

    /// arXiv preprint (8 authors).
    fn arxiv_record() -> PaperRecord {
        let mut r = fixture("papers/attention", "Attention Is All You Need");
        r.paper_type = PaperKind::Arxiv;
        r.authors = vec![
            "Ashish Vaswani".into(),
            "Noam Shazeer".into(),
            "Niki Parmar".into(),
            "Jakob Uszkoreit".into(),
            "Llion Jones".into(),
            "Aidan N. Gomez".into(),
            "Łukasz Kaiser".into(),
            "Illia Polosukhin".into(),
        ];
        r.year = Some(2017);
        r.arxiv_id = Some("1706.03762".into());
        r.zotero_item_type = Some("preprint".into());
        r
    }

    /// Chinese conference paper (4 authors, place + publisher).
    fn chinese_conference_record() -> PaperRecord {
        let mut r = fixture("papers/cjk-survey", "基于大模型的检索增强生成方法综述");
        r.authors = vec!["张三".into(), "李四".into(), "王五".into(), "赵六".into()];
        r.year = Some(2026);
        r.zotero_item_type = Some("conferencePaper".into());
        r.publication = Some("第二十届全国计算语言学会议".into());
        r.place = Some("哈尔滨".into());
        r.publisher = Some("中国中文信息学会".into());
        r.pages = Some("12-20".into());
        r
    }

    fn one(record: PaperRecord, style: ExportStyle) -> String {
        generate_local(&[record], LocalFormat::Text(style)).content
    }

    #[test]
    fn apa_english_journal() {
        assert_eq!(
            one(journal_record(), ExportStyle::Apa),
            "Devlin, J., Chang, M.-W., Lee, K., & Toutanova, K. (2019). BERT: Pre-training of \
             Deep Bidirectional Transformers. Proceedings of NAACL-HLT, 1(1), 4171–4186. \
             https://doi.org/10.18653/v1/N19-1423."
        );
    }

    #[test]
    fn apa_arxiv_preprint() {
        assert_eq!(
            one(arxiv_record(), ExportStyle::Apa),
            "Vaswani, A., Shazeer, N., Parmar, N., Uszkoreit, J., Jones, L., Gomez, A. N., \
             Kaiser, Ł., & Polosukhin, I. (2017). Attention Is All You Need. arXiv. \
             https://arxiv.org/abs/1706.03762."
        );
    }

    #[test]
    fn apa_chinese_conference() {
        assert_eq!(
            one(chinese_conference_record(), ExportStyle::Apa),
            "张三, 李四, 王五, & 赵六 (2026). 基于大模型的检索增强生成方法综述. In \
             第二十届全国计算语言学会议 (pp. 12–20). 中国中文信息学会."
        );
    }

    #[test]
    fn gbt_english_journal() {
        assert_eq!(
            one(journal_record(), ExportStyle::Gbt7714),
            "DEVLIN J, CHANG M-W, LEE K, et al. BERT: Pre-training of Deep Bidirectional \
             Transformers[J]. Proceedings of NAACL-HLT, 2019, 1(1): 4171-4186."
        );
    }

    #[test]
    fn gbt_arxiv_preprint() {
        assert_eq!(
            one(arxiv_record(), ExportStyle::Gbt7714),
            "VASWANI A, SHAZEER N, PARMAR N, et al. Attention Is All You Need[EB/OL]. \
             arXiv:1706.03762, 2017. https://arxiv.org/abs/1706.03762."
        );
    }

    #[test]
    fn gbt_chinese_conference() {
        assert_eq!(
            one(chinese_conference_record(), ExportStyle::Gbt7714),
            "张三, 李四, 王五, 等. 基于大模型的检索增强生成方法综述[C]//第二十届全国计算语言学会议. \
             哈尔滨: 中国中文信息学会, 2026: 12-20."
        );
    }

    #[test]
    fn mla_english_journal() {
        assert_eq!(
            one(journal_record(), ExportStyle::Mla),
            "Devlin, Jacob, et al. \"BERT: Pre-training of Deep Bidirectional Transformers.\" \
             Proceedings of NAACL-HLT, vol. 1, no. 1, 2019, pp. 4171–4186. \
             https://doi.org/10.18653/v1/N19-1423"
        );
    }

    #[test]
    fn mla_arxiv_preprint() {
        assert_eq!(
            one(arxiv_record(), ExportStyle::Mla),
            "Vaswani, Ashish, et al. \"Attention Is All You Need.\" arXiv, 2017, \
             arXiv:1706.03762. https://arxiv.org/abs/1706.03762"
        );
    }

    #[test]
    fn mla_chinese_conference() {
        assert_eq!(
            one(chinese_conference_record(), ExportStyle::Mla),
            "张三, et al. \"基于大模型的检索增强生成方法综述.\" 第二十届全国计算语言学会议, \
             中国中文信息学会, 2026, pp. 12–20."
        );
    }

    #[test]
    fn multiple_citations_are_blank_line_separated() {
        let out = generate_local(
            &[journal_record(), arxiv_record()],
            LocalFormat::Text(ExportStyle::Apa),
        );
        assert_eq!(out.content.matches("\n\n").count(), 1);
        assert_eq!(out.count, 2);
    }

    #[test]
    fn apa_without_year_uses_nd() {
        let mut r = journal_record();
        r.year = None;
        r.date = None;
        assert!(one(r, ExportStyle::Apa).contains("(n.d.)."));
    }

    #[test]
    fn apa_without_author_leads_with_title() {
        let mut r = journal_record();
        r.authors = vec![];
        r.creators = None;
        let text = one(r, ExportStyle::Apa);
        assert!(text.starts_with("BERT: Pre-training of Deep Bidirectional Transformers (2019)."));
    }

    #[test]
    fn gbt_latin_initials_and_hyphens() {
        let mut r = fixture("papers/one", "A Study");
        r.authors = vec!["Jean-Paul Smith".into()];
        r.year = Some(2000);
        r.zotero_item_type = Some("book".into());
        r.publisher = Some("Springer".into());
        assert!(one(r, ExportStyle::Gbt7714).starts_with("SMITH J-P. A Study[M]."));
    }
}
