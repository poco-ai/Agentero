use super::*;
use crate::features::pdf::layout_index;
use walkdir::WalkDir;

pub(super) fn kind_for(path: &str, parent: Option<&PaperRecord>) -> &'static str {
    if let Some(paper) = parent {
        if path.strip_prefix(&paper.path) == Some("/NOTES.md") {
            return "note";
        }
        return "body";
    }
    if path.ends_with("/NOTES.md") || path.starts_with("notes/") {
        "note"
    } else if path.starts_with("papers/") {
        "body"
    } else {
        "file"
    }
}

/// Classify direct paths against catalog ownership, including custom import directories.
pub fn source_kind(vault: &Path, rel: &str) -> Result<&'static str> {
    for ancestor in Path::new(rel)
        .ancestors()
        .filter(|s| !s.as_os_str().is_empty())
    {
        if let Some(parent) = papers::get_by_path(vault, &ancestor.to_string_lossy())? {
            return Ok(kind_for(rel, Some(&parent)));
        }
    }
    Ok(kind_for(rel, None))
}
pub(super) fn permitted_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or("");
    !(name == "catalog.sqlite"
        || name == "metadata.json"
        || path.split('/').any(|s| s == "marks")
        || path.ends_with("/source/layout.json")
        || path.ends_with("/source/layout-index.json")
        || path.ends_with("/source/agentero-cite.json"))
}

pub(super) fn missing_prefix(source: &str) -> bool {
    source.split_once('/').is_some_and(|(key, data)| {
        key.len() == 16 && key.bytes().all(|b| b.is_ascii_hexdigit()) && data.starts_with("ey")
    })
}

pub(super) fn resolve_source(vault: &Path, source: &str) -> Result<String> {
    if source.starts_with("agentero://cite/") {
        return Ok(resolve_citation(vault, source)?.0);
    }
    if missing_prefix(source) && !vault.join(source).exists() {
        return Err(AppError::domain(
            "invalid_citation",
            "Citation appears to be missing agentero://cite/",
        ));
    }
    validate_rel(source)?;
    if vault.join(source.replace('\\', "/")).exists() {
        return relative(vault, &existing(vault, source)?);
    }
    paper(vault, source)?
        .map(|p| p.path)
        .ok_or_else(|| missing(source))
}
fn in_scope(path: &str, scope: &[String]) -> bool {
    scope.is_empty() || scope.iter().any(|s| Path::new(path).starts_with(s))
}
fn accepts(kind: &str, filter: &[String]) -> bool {
    filter.is_empty() || filter.iter().any(|v| v == kind)
}

struct Matcher {
    terms: Vec<String>,
    any: bool,
}
impl Matcher {
    fn score(&self, text: &str) -> usize {
        let lower = text.to_lowercase();
        let mut score = 0;
        for term in &self.terms {
            let count = lower.matches(term).count();
            if !self.any && count == 0 {
                return 0;
            }
            score += count.min(10);
        }
        score
    }
    fn excerpt_span(&self, text: &str) -> (usize, String) {
        // Bound excerpts in characters. Unicode case folding can change byte lengths.
        let lower = text.to_lowercase();
        let folded_byte = self
            .terms
            .iter()
            .filter_map(|q| lower.find(q))
            .min()
            .unwrap_or(0);
        let mut folded_offset = 0;
        let byte = text
            .char_indices()
            .find_map(|(i, c)| {
                folded_offset += c.to_lowercase().map(char::len_utf8).sum::<usize>();
                (folded_offset > folded_byte).then_some(i)
            })
            .unwrap_or(0);
        let start = text[..byte]
            .char_indices()
            .rev()
            .nth(65)
            .map_or(0, |(i, _)| i);
        (
            text[..start].chars().count(),
            text[start..].chars().take(260).collect(),
        )
    }
    fn excerpt(&self, text: &str) -> String {
        self.excerpt_span(text).1
    }
    fn span_card(
        &self,
        vault: &Path,
        (source, kind): (&str, &str),
        revision: &str,
        mut locator: Value,
        content: &str,
        offset: usize,
    ) -> Result<Value> {
        let (local_start, excerpt) = self.excerpt_span(content);
        let start = offset + local_start;
        locator["char_from"] = json!(start);
        locator["char_to"] = json!(start + excerpt.chars().count());
        card(vault, source, kind, locator, revision, &excerpt)
    }
    fn body_card(
        &self,
        vault: &Path,
        source: &str,
        revision: &str,
        locator: Value,
        content: &str,
        offset: usize,
    ) -> Result<Value> {
        self.span_card(vault, (source, "body"), revision, locator, content, offset)
    }
}
pub fn search(vault: &Path, mut input: SearchInput) -> Result<Value> {
    let vault = std::fs::canonicalize(vault)?;
    let cursor = input.cursor.take();
    let key = query_key(&vault, &input)?;
    let limit = input.limit.unwrap_or(20);
    if !(1..=50).contains(&limit) {
        return Err(usage("limit must be 1..50"));
    }
    let matcher = Matcher {
        terms: input
            .query
            .split_whitespace()
            .map(str::to_lowercase)
            .collect(),
        any: match input.matching.as_deref().unwrap_or("all") {
            "all" => false,
            "any" => true,
            _ => return Err(usage("match must be all or any")),
        },
    };
    if matcher.terms.is_empty() {
        return Err(usage("query must contain at least one word"));
    }
    if input
        .kind
        .iter()
        .any(|s| !["metadata", "body", "note", "file"].contains(&s.as_str()))
    {
        return Err(usage("unknown evidence kind"));
    }
    let scope = input
        .scope
        .iter()
        .map(|r| resolve_source(&vault, r))
        .collect::<Result<Vec<_>>>()?;
    let mut hits = Vec::new();
    let mut tex_papers = std::collections::HashMap::new();
    let records = papers::list_all(&vault)?;
    for p in &records {
        if !in_scope(&p.path, &scope)
            || !papers::paper_has_all_tags(p, &input.tag)
            || existing(&vault, &p.path).is_err()
        {
            continue;
        }
        if accepts("metadata", &input.kind) {
            let content = format!(
                "{}\n{}\n{}",
                p.title,
                p.authors.join(", "),
                p.abstract_text.as_deref().unwrap_or("")
            );
            let score = matcher.score(&content);
            if score > 0 {
                let rev = content_revision(&serde_json::to_vec(p)?);
                hits.push((
                    score + 2,
                    card(
                        &vault,
                        &p.path,
                        "metadata",
                        json!({}),
                        &rev,
                        &matcher.excerpt(&content),
                    )?,
                ));
            }
        }
        if !accepts("body", &input.kind) {
            continue;
        }
        if let Some(tex) = crate::features::paper::source::read_tex(&existing(&vault, &p.path)?) {
            // The walk below cites the individual TeX files with real line numbers.
            tex_papers.insert(p.path.as_str(), tex.files);
            continue;
        }
        let mut matched_layout_pages = std::collections::HashSet::new();
        if let Ok(Some(path)) = super::read::optional_layout_file(&vault, &p.path) {
            if let Ok(layout) = layout_index::load_raw_layout(&vault, &p.path) {
                if let Ok(revision) = file_revision(&path) {
                    for r in layout_index::deduped_regions(&layout) {
                        let body = r.text.as_deref().or(r.title.as_deref()).unwrap_or_default();
                        let score = matcher.score(body);
                        if score > 0 {
                            matched_layout_pages.insert(r.page_index + 1);
                            hits.push((
                                score,
                                matcher.body_card(
                                    &vault,
                                    &p.path,
                                    &revision,
                                    json!({"page":r.page_index+1,"region":r.id}),
                                    body,
                                    0,
                                )?,
                            ));
                        }
                    }
                }
            }
        }
        if !vault.join(&p.path).join("PAPER.md").is_file() {
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            if let Ok(Some(pdf_path)) = super::read::optional_pdf_file(&vault, &p.path) {
                if let Ok(pdf) = std::fs::read(pdf_path) {
                    if let Ok(pages) =
                        crate::features::pdf::text::extract_text(&pdf, None, usize::MAX)
                    {
                        let mut revision = None;
                        for page in pages.pages {
                            if matched_layout_pages.contains(&page.page) {
                                continue;
                            }
                            let score = matcher.score(&page.text);
                            if score > 0 {
                                let rev = revision.get_or_insert_with(|| content_revision(&pdf));
                                hits.push((
                                    score,
                                    matcher.body_card(
                                        &vault,
                                        &p.path,
                                        rev,
                                        json!({"page":page.page}),
                                        &page.text,
                                        0,
                                    )?,
                                ));
                            }
                        }
                    }
                }
            }
        }
    }
    let by_path: std::collections::HashMap<_, _> =
        records.iter().map(|p| (Path::new(&p.path), p)).collect();
    let walk = WalkDir::new(&vault)
        .follow_links(false)
        .max_depth(32)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_symlink() {
                return false;
            }
            let Ok(rel) = e.path().strip_prefix(&vault) else {
                return false;
            };
            let name = rel.to_string_lossy().replace('\\', "/");
            validate_rel(&name).is_ok()
                && (in_scope(&name, &scope) || scope.iter().any(|s| Path::new(s).starts_with(rel)))
        });
    for entry in walk
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
    {
        let rel = relative(&vault, entry.path())?;
        if !permitted_file(&rel) {
            continue;
        }
        let parent = Path::new(&rel)
            .ancestors()
            .find_map(|x| by_path.get(x).copied());
        let kind = kind_for(&rel, parent);
        if entry
            .path()
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            // Explicit file scopes can search an individual PDF (e.g. an appendix
            // under attachments/); unscoped or folder-scoped searches skip PDFs here.
            if scope.contains(&rel)
                && accepts(kind, &input.kind)
                && (input.tag.is_empty()
                    || parent.is_some_and(|p| papers::paper_has_all_tags(p, &input.tag)))
            {
                #[cfg(not(any(target_os = "ios", target_os = "android")))]
                if let Ok(pdf) = std::fs::read(entry.path()) {
                    if let Ok(pages) =
                        crate::features::pdf::text::extract_text(&pdf, None, usize::MAX)
                    {
                        let mut revision = None;
                        for page in pages.pages {
                            let score = matcher.score(&page.text);
                            if score > 0 {
                                let rev = revision.get_or_insert_with(|| content_revision(&pdf));
                                hits.push((
                                    score,
                                    matcher.span_card(
                                        &vault,
                                        (&rel, kind),
                                        rev,
                                        json!({"page": page.page}),
                                        &page.text,
                                        0,
                                    )?,
                                ));
                            }
                        }
                    }
                }
            }
            continue;
        }
        // Explicit file scopes can intentionally target a bibliography or appendix.
        if kind == "body" && !scope.contains(&rel) {
            let ext = entry
                .path()
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(
                ext.as_str(),
                "bib"
                    | "bbl"
                    | "sty"
                    | "cls"
                    | "aux"
                    | "log"
                    | "bst"
                    | "blg"
                    | "toc"
                    | "out"
                    | "synctex"
                    | "fls"
                    | "fdb_latexmk"
            ) || rel
                .split('/')
                .any(|p| p.eq_ignore_ascii_case("attachments"))
            {
                continue;
            }
            if let Some(p) = parent {
                if let Some(files) = tex_papers.get(p.path.as_str()) {
                    if !files.contains(entry.path()) {
                        continue;
                    }
                } else if rel != format!("{}/PAPER.md", p.path) && ext != "tex" {
                    continue;
                }
            }
        }
        if !accepts(kind, &input.kind)
            || (!input.tag.is_empty()
                && !parent.is_some_and(|p| papers::paper_has_all_tags(p, &input.tag)))
        {
            continue;
        }
        if entry.metadata().is_err() || entry.path().metadata()?.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        if content.contains('\0') {
            continue;
        }
        let is_tex = entry
            .path()
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tex") || ext.eq_ignore_ascii_case("ltx"));
        let mut revision = None;
        let mut char_offset = 0usize;
        let mut byte_offset = 0usize;
        let multi_term_all = matcher.terms.len() > 1 && !matcher.any;
        let mut para_byte_start = 0usize;
        let mut para_byte_end = 0usize;
        let mut para_char_start = 0usize;
        let mut para_line_from = 0usize;
        let mut para_line_to = 0usize;
        let mut para_line_count = 0usize;
        let mut para_had_line_hit = false;
        let mut para_scorable = String::new();
        let flush_para = |hits: &mut Vec<(usize, Value)>,
                          revision: &mut Option<String>,
                          para_byte_start: usize,
                          para_byte_end: usize,
                          para_char_start: usize,
                          para_line_from: usize,
                          para_line_to: usize,
                          para_line_count: usize,
                          para_had_line_hit: bool,
                          para_scorable: &str|
         -> Result<()> {
            if !multi_term_all
                || para_had_line_hit
                || para_line_count <= 1
                || para_scorable.is_empty()
            {
                return Ok(());
            }
            let score = matcher.score(para_scorable);
            if score == 0 {
                return Ok(());
            }
            let raw_para = &content[para_byte_start..para_byte_end];
            let rev = revision.get_or_insert_with(|| content_revision(content.as_bytes()));
            let locator = json!({"line_from": para_line_from, "line_to": para_line_to});
            let hit = if kind == "body" {
                matcher.body_card(&vault, &rel, rev, locator, raw_para, para_char_start)?
            } else {
                card(&vault, &rel, kind, locator, rev, &matcher.excerpt(raw_para))?
            };
            hits.push((score, hit));
            Ok(())
        };
        for (i, raw_line) in content.split_inclusive('\n').enumerate() {
            let line = raw_line.strip_suffix('\n').unwrap_or(raw_line);
            let line = line.strip_suffix('\r').unwrap_or(line);
            let line_start = char_offset;
            let line_byte_start = byte_offset;
            char_offset += raw_line.chars().count();
            byte_offset += raw_line.len();
            if line.trim().is_empty() {
                flush_para(
                    &mut hits,
                    &mut revision,
                    para_byte_start,
                    para_byte_end,
                    para_char_start,
                    para_line_from,
                    para_line_to,
                    para_line_count,
                    para_had_line_hit,
                    &para_scorable,
                )?;
                para_line_count = 0;
                para_had_line_hit = false;
                para_scorable.clear();
                continue;
            }
            if is_tex && line.trim_start().starts_with('%') {
                continue;
            }
            if para_line_count == 0 {
                para_byte_start = line_byte_start;
                para_char_start = line_start;
                para_line_from = i + 1;
            }
            para_byte_end = line_byte_start + line.len();
            para_line_to = i + 1;
            para_line_count += 1;
            if multi_term_all {
                if !para_scorable.is_empty() {
                    para_scorable.push('\n');
                }
                para_scorable.push_str(line);
            }
            let score = matcher.score(line);
            if score > 0 {
                para_had_line_hit = true;
                let revision = revision.get_or_insert_with(|| content_revision(content.as_bytes()));
                let locator = json!({"line_from":i+1,"line_to":i+1});
                let hit = if kind == "body" {
                    matcher.body_card(&vault, &rel, revision, locator, line, line_start)?
                } else {
                    card(
                        &vault,
                        &rel,
                        kind,
                        locator,
                        revision,
                        &matcher.excerpt(line),
                    )?
                };
                let boost = if kind == "body" {
                    read::heading_title(line).map_or(0, |title| {
                        if read::section_key(title) == read::section_key(&input.query) {
                            1000
                        } else if matcher.score(title) > 0 {
                            50
                        } else {
                            0
                        }
                    })
                } else {
                    0
                };
                hits.push((score + boost, hit));
            }
            if para_line_count >= 24 {
                flush_para(
                    &mut hits,
                    &mut revision,
                    para_byte_start,
                    para_byte_end,
                    para_char_start,
                    para_line_from,
                    para_line_to,
                    para_line_count,
                    para_had_line_hit,
                    &para_scorable,
                )?;
                para_line_count = 0;
                para_had_line_hit = false;
                para_scorable.clear();
            }
        }
        flush_para(
            &mut hits,
            &mut revision,
            para_byte_start,
            para_byte_end,
            para_char_start,
            para_line_from,
            para_line_to,
            para_line_count,
            para_had_line_hit,
            &para_scorable,
        )?;
    }
    hits.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1["source"].as_str().cmp(&b.1["source"].as_str()))
            .then_with(|| {
                a.1["locator"]["page"]
                    .as_u64()
                    .cmp(&b.1["locator"]["page"].as_u64())
            })
            .then_with(|| {
                a.1["locator"]["line_from"]
                    .as_u64()
                    .cmp(&b.1["locator"]["line_from"].as_u64())
            })
            .then_with(|| a.1["cite"].as_str().cmp(&b.1["cite"].as_str()))
    });
    list_page(
        hits.into_iter().map(|(_, item)| item).collect(),
        cursor.as_deref(),
        &key,
        limit,
    )
}
