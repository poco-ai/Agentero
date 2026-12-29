use super::search::{permitted_file, resolve_source};
use super::*;
use crate::features::{
    paper::{capabilities::find_local_pdf, source::read_tex},
    pdf::layout_index,
};

pub(super) fn optional_existing(vault: &Path, rel: &str) -> Result<Option<PathBuf>> {
    match existing(vault, rel) {
        Ok(path) => Ok(Some(path)),
        Err(e) if e.code() == "source_not_found" => Ok(None),
        Err(e) => Err(e),
    }
}
fn layout_file(vault: &Path, paper: &str) -> Result<PathBuf> {
    existing(vault, &format!("{paper}/source/layout.json"))
}
pub(super) fn optional_layout_file(vault: &Path, paper: &str) -> Result<Option<PathBuf>> {
    Ok(optional_existing(vault, &format!("{paper}/source/layout.json"))?.filter(|p| p.is_file()))
}
pub(super) fn pdf_file(vault: &Path, paper: &str) -> Result<PathBuf> {
    let folder = existing(vault, paper)?;
    let path = find_local_pdf(&folder).ok_or_else(|| missing("paper has no local PDF"))?;
    existing(vault, &relative(vault, &path)?)
}
pub(super) fn optional_pdf_file(vault: &Path, paper: &str) -> Result<Option<PathBuf>> {
    match pdf_file(vault, paper) {
        Ok(path) => Ok(Some(path)),
        Err(e) if e.code() == "source_not_found" => Ok(None),
        Err(e) => Err(e),
    }
}
/// Revision for layout-addressed evidence (regions, `--part layout`, layout
/// sections). Falls back to the PDF revision when only `layout-index.json`
/// exists alongside a PDF.
pub(super) fn layout_revision(vault: &Path, paper: &str) -> Result<String> {
    let path = match optional_layout_file(vault, paper)? {
        Some(layout) => layout,
        None => pdf_file(vault, paper)?,
    };
    file_revision(&path)
}
/// Valid revisions for physical page reads of a paper folder.
///
/// Physical page reads use the PDF text layer first and fall back to
/// `source/layout.json` only when the PDF is missing, unreadable, or a page
/// has no embedded text layer:
/// - `primary` is the PDF revision whenever a local PDF exists on desktop, so
///   creating or regenerating `layout.json` never invalidates PDF page
///   citations, while legacy layout-only page citations (`file_revision(layout)`)
///   cleanly report `stale_citation`.
/// - `layout_fallback` covers pages that fell back to `layout.json` while a
///   local PDF exists, so changes to either file invalidate them.
pub(super) struct PhysicalPageRevisions {
    pub primary: String,
    pub layout_fallback: Option<String>,
}
impl PhysicalPageRevisions {
    pub(super) fn matches(&self, revision: &str) -> bool {
        self.primary == revision || self.layout_fallback.as_deref() == Some(revision)
    }
    pub(super) fn for_source(&self, used_layout_fallback: bool) -> &str {
        if used_layout_fallback {
            self.layout_fallback.as_deref().unwrap_or(&self.primary)
        } else {
            &self.primary
        }
    }
}
pub(super) fn physical_page_revisions(vault: &Path, paper: &str) -> Result<PhysicalPageRevisions> {
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if let Some(pdf) = optional_pdf_file(vault, paper)? {
        let pdf_rev = file_revision(&pdf)?;
        let layout_fallback = match optional_layout_file(vault, paper)? {
            Some(layout) => Some(content_revision(
                format!("layout-fallback:{pdf_rev}:{}", file_revision(&layout)?).as_bytes(),
            )),
            None => None,
        };
        return Ok(PhysicalPageRevisions {
            primary: pdf_rev,
            layout_fallback,
        });
    }
    Ok(PhysicalPageRevisions {
        primary: layout_revision(vault, paper)?,
        layout_fallback: None,
    })
}
fn directory_entries(vault: &Path, rel: &str) -> Result<Vec<Value>> {
    let mut entries = Vec::new();
    for e in std::fs::read_dir(existing(vault, rel)?)? {
        let e = e?;
        let path = format!("{rel}/{}", e.file_name().to_string_lossy());
        if validate_rel(&path).is_err() || !permitted_file(&path) || e.file_type()?.is_symlink() {
            continue;
        }
        let meta = e.metadata()?;
        if !meta.is_file() && !meta.is_dir() {
            continue;
        }
        entries.push(json!({"name":e.file_name().to_string_lossy(),"path":path,"kind":if meta.is_dir(){"directory"}else{"file"},"revision":format!("{}:{:?}",meta.len(),meta.modified().ok())}));
    }
    entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(entries)
}
pub(super) fn directory_revision(vault: &Path, rel: &str) -> Result<String> {
    Ok(content_revision(&serde_json::to_vec(&directory_entries(
        vault, rel,
    )?)?))
}
fn read_text(path: &Path) -> Result<String> {
    if path.metadata()?.len() > 32 * 1024 * 1024 {
        return Err(usage("source exceeds the 32 MiB text limit"));
    }
    let text =
        std::fs::read_to_string(path).map_err(|_| usage("source must be a UTF-8 text file"))?;
    if text.contains('\0') {
        return Err(usage("binary input is not a text source"));
    }
    Ok(text)
}
struct Fragment {
    text: String,
    locator: Value,
    revision: Option<String>,
}
impl Fragment {
    fn new(text: String, locator: Value) -> Self {
        Self {
            text,
            locator,
            revision: None,
        }
    }
    fn with_revision(text: String, locator: Value, revision: String) -> Self {
        Self {
            text,
            locator,
            revision: Some(revision),
        }
    }
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

/// Match a requested section query against candidate `(title, is_top_level)` pairs.
/// Returns `(matched_indices, used_fallback)`:
/// 1. Exact `section_key` match.
/// 2. Prefix match (`query_key.chars().count() >= 3`).
/// 3. Substring match (`query_key.chars().count() >= 4`).
///
/// When fallback matches multiple headings and exactly one is top-level, prefer it.
fn match_section_indices(candidates: &[(&str, bool)], query: &str) -> (Vec<usize>, bool) {
    let key = section_key(query);
    if key.is_empty() {
        return (Vec::new(), false);
    }
    let keys: Vec<String> = candidates.iter().map(|(t, _)| section_key(t)).collect();
    let exact: Vec<usize> = keys
        .iter()
        .enumerate()
        .filter(|(_, k)| k.as_str() == key)
        .map(|(i, _)| i)
        .collect();
    if !exact.is_empty() {
        return (exact, false);
    }
    let prefer_unique_top = |indices: Vec<usize>| -> Vec<usize> {
        if indices.len() <= 1 {
            return indices;
        }
        let top: Vec<usize> = indices
            .iter()
            .copied()
            .filter(|&i| candidates[i].1)
            .collect();
        if top.len() == 1 {
            top
        } else {
            indices
        }
    };
    let key_len = key.chars().count();
    if key_len >= 3 {
        let prefix: Vec<usize> = keys
            .iter()
            .enumerate()
            .filter(|(_, k)| k.starts_with(&key))
            .map(|(i, _)| i)
            .collect();
        if !prefix.is_empty() {
            return (prefer_unique_top(prefix), true);
        }
    }
    if key_len >= 4 {
        let contains: Vec<usize> = keys
            .iter()
            .enumerate()
            .filter(|(_, k)| k.contains(&key))
            .map(|(i, _)| i)
            .collect();
        if !contains.is_empty() {
            return (prefer_unique_top(contains), true);
        }
    }
    (Vec::new(), false)
}

fn select_text_section(
    text: &str,
    section: &str,
    mut loc: Value,
) -> Result<(Fragment, String, bool)> {
    let is_heading = |l: &str| {
        let t = l.trim_start();
        l.starts_with('#')
            || t.starts_with("\\section{")
            || t.starts_with("\\subsection{")
            || t.starts_with("\\subsubsection{")
    };
    let extract_title = |l: &str| -> String {
        let t = l.trim();
        if t.starts_with('#') {
            t.trim_matches('#').trim().to_owned()
        } else {
            t.trim_end_matches('}')
                .split('{')
                .next_back()
                .unwrap_or(t)
                .trim()
                .to_owned()
        }
    };
    let all_lines: Vec<&str> = text.lines().collect();
    let headings: Vec<(usize, &str, String, bool)> = all_lines
        .iter()
        .enumerate()
        .filter(|(_, l)| is_heading(l))
        .map(|(i, l)| {
            let title = extract_title(l);
            let md_level = l.chars().take_while(|c| *c == '#').count();
            let top = heading_depth(&title).map_or(
                md_level == 1 || l.trim_start().starts_with("\\section{"),
                |d| d <= 1,
            );
            (i, *l, title, top)
        })
        .collect();
    let pairs: Vec<(&str, bool)> = headings
        .iter()
        .map(|(_, _, t, top)| (t.as_str(), *top))
        .collect();
    let (matched_idx, used_fallback) = match_section_indices(&pairs, section);
    let idx = match matched_idx.as_slice() {
        [] => {
            let mut titles: Vec<String> = headings
                .iter()
                .filter(|(_, _, _, top)| *top)
                .map(|(_, _, t, _)| t.chars().take(96).collect())
                .collect();
            for (_, _, t, top) in &headings {
                if titles.len() >= 32 {
                    break;
                }
                if !top {
                    let s: String = t.chars().take(96).collect();
                    if !s.is_empty() && !titles.contains(&s) {
                        titles.push(s);
                    }
                }
            }
            titles.truncate(32);
            return Err(missing("section not found").with_details(json!({"candidates": titles})));
        }
        [one] => *one,
        _ => {
            return Err(AppError::domain(
                "ambiguous_section",
                "heading occurs more than once; choose a candidate",
            )
            .with_details(json!({
                "candidates": matched_idx
                    .iter()
                    .take(20)
                    .map(|&i| json!({"line_from": headings[i].0 + 1, "line_to": headings[i].0 + 1}))
                    .collect::<Vec<_>>()
            })));
        }
    };
    let (start, heading, matched_title, _) = &headings[idx];
    let start = *start;
    let depth = heading.chars().take_while(|c| *c == '#').count();
    let end = all_lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find(|(_, l)| {
            is_heading(l) && (depth == 0 || l.chars().take_while(|c| *c == '#').count() <= depth)
        })
        .map_or(all_lines.len(), |(i, _)| i);
    let start_line = start as u32 + 1;
    let end_line = end as u32;
    loc["section"] = json!(matched_title);
    loc["line_from"] = json!(start_line);
    loc["line_to"] = json!(end_line);
    let body = all_lines[start..end].join("\n");
    Ok((
        Fragment::new(body, loc),
        matched_title.clone(),
        used_fallback,
    ))
}

fn selected_text(text: &str, input: &ReadInput, mut loc: Value) -> Result<Fragment> {
    if let (Some(start), Some(end)) = (loc["char_from"].as_u64(), loc["char_to"].as_u64()) {
        if end < start || end > text.chars().count() as u64 {
            return Err(usage("invalid character span"));
        }
        let passage = text
            .chars()
            .skip(start as usize)
            .take((end - start) as usize)
            .collect();
        return Ok(Fragment::new(passage, loc));
    }
    if let Some(quote) = input.quote.as_deref() {
        if quote.trim().is_empty() {
            return Err(usage("quote must contain text"));
        }
        let mut positions = text.match_indices(quote);
        let (byte, _) = positions.next().ok_or_else(|| missing("quote not found"))?;
        if let Some((second, _)) = positions.next() {
            let length = quote.chars().count();
            let locators: Vec<_> = [byte, second].into_iter().chain(positions.map(|(i, _)| i))
                .take(20).map(|i| {
                    let before = &text[..i];
                    let start = before.chars().count();
                    let line = before.bytes().filter(|b| *b == b'\n').count() + 1;
                    json!({"line_from":line, "line_to":line + quote.bytes().filter(|b| *b == b'\n').count(),
                           "char_from":start, "char_to":start+length})
                }).collect();
            return Err(AppError::domain(
                "ambiguous_quote",
                "quote occurs more than once; choose a candidate citation",
            )
            .with_details(json!({"candidates":locators})));
        }
        let before = &text[..byte];
        let context = input
            .max_chars
            .unwrap_or(4000)
            .saturating_sub(quote.chars().count())
            .min(144)
            / 2;
        let start = before
            .char_indices()
            .rev()
            .take(context)
            .last()
            .map_or(byte, |(i, _)| i);
        let after = byte + quote.len();
        let end = text[after..]
            .char_indices()
            .nth(200)
            .map_or(text.len(), |(i, _)| after + i);
        let passage = &text[start..end];
        let char_from = text[..start].chars().count();
        loc["char_from"] = json!(char_from);
        loc["char_to"] = json!(char_from + passage.chars().count());
        loc["line_from"] = json!(1 + before.bytes().filter(|b| *b == b'\n').count());
        loc["line_to"] = json!(1 + text[..after].bytes().filter(|b| *b == b'\n').count());
        return Ok(Fragment::new(passage.to_owned(), loc));
    }
    if let Some(section) = &input.section {
        return Ok(select_text_section(text, section, loc)?.0);
    }
    if let Some(raw) = input.lines.as_deref() {
        let (start, end) = positive_range(raw)?;
        if end as usize > text.lines().count() {
            return Err(missing("line outside source"));
        }
        loc["line_from"] = json!(start);
        loc["line_to"] = json!(end);
        return Ok(Fragment::new(
            text.lines()
                .skip(start as usize - 1)
                .take((end - start + 1) as usize)
                .collect::<Vec<_>>()
                .join("\n"),
            loc,
        ));
    }
    Ok(Fragment::new(text.to_owned(), loc))
}

struct ReadWindow<'a> {
    vault: &'a Path,
    key: &'a str,
    cursor: Option<&'a str>,
    budget: usize,
}
impl ReadWindow<'_> {
    fn cite_candidates(
        &self,
        source: &str,
        kind: &str,
        revision: &str,
        error: AppError,
    ) -> AppError {
        let Some(locators) = error.details().and_then(|d| d["candidates"].as_array()) else {
            return error;
        };
        let candidates: Vec<_> = locators
            .iter()
            .filter_map(|locator| {
                let cite = make_citation(self.vault, source, revision, kind, locator).ok()?;
                Some(json!({"locator":locator,"cite":cite}))
            })
            .collect();
        error.with_details(json!({"candidates":candidates}))
    }

    fn render(
        &self,
        source: &str,
        kind: &str,
        revision: &str,
        fragments: Vec<Fragment>,
    ) -> Result<Value> {
        let start = offset(self.cursor, self.key, revision)?;
        let mut position = 0usize;
        let mut body = String::new();
        let mut evidence = Vec::new();
        let stop = start.saturating_add(self.budget);
        for (index, f) in fragments.into_iter().enumerate() {
            if index != 0 {
                if position >= start && position < stop {
                    body.push('\n')
                }
                position += 1;
            }
            let len = f.text.chars().count();
            let end = position + len;
            if end > start && position < stop {
                let skip = start.saturating_sub(position);
                let take = stop.saturating_sub(position + skip);
                let slice: String = f.text.chars().skip(skip).take(take).collect();
                let excerpt: String = slice.chars().take(260).collect();
                let card_rev = f.revision.as_deref().unwrap_or(revision);
                evidence.push(card(
                    self.vault, source, kind, f.locator, card_rev, &excerpt,
                )?);
                body.push_str(&slice);
            }
            position = end;
        }
        if start > position {
            return Err(usage("cursor offset outside source"));
        }
        let next = next(self.key, revision, stop, position)?;
        Ok(
            json!({"source":source,"revision":revision,"text":body,"evidence":evidence,"truncated":next.is_some(),"next_cursor":next}),
        )
    }
}
fn raw_region(r: &layout_index::RawLayoutRegion) -> Value {
    let kind = match r.kind.as_str() {
        "image" | "chart" | "table" | "formula" | "algorithm" | "figure" => r.kind.as_str(),
        "paragraph_title" | "section" => "section",
        _ => "paragraph",
    };
    json!({
        "region": r.id,
        "page": r.page_index + 1,
        "kind": kind,
        "box": [round4(r.bbox.x), round4(r.bbox.y), round4(r.bbox.w), round4(r.bbox.h)],
        "score": round4(r.score),
    })
}
fn layout_page_text(layout: &layout_index::RawLayout, page: u32) -> String {
    layout_index::deduped_page_regions(layout, page - 1)
        .into_iter()
        .filter_map(|r| r.text.as_deref().or(r.title.as_deref()))
        .collect::<Vec<_>>()
        .join("\n")
}

struct PhysicalPages {
    revision: String,
    fragments: Vec<Fragment>,
}

fn read_layout_region(vault: &Path, paper: &str, id: &str) -> Result<(String, Fragment, Value)> {
    let rev = layout_revision(vault, paper)?;
    let layout = layout_index::load_raw_layout(vault, paper)?;
    let (page, text, region_json) = if let Some(r) = layout.regions.iter().find(|r| r.id == id) {
        (
            r.page_index + 1,
            r.text.clone().or(r.title.clone()).unwrap_or_default(),
            raw_region(r),
        )
    } else {
        let _ = optional_existing(vault, &format!("{paper}/source/layout-index.json"))?;
        let owned = layout_index::get_region(vault, paper, id)?;
        let r = &owned.item;
        let region_json = json!({
            "region": id,
            "page": r.page,
            "kind": r.kind,
            "box": [round4(r.bbox.x), round4(r.bbox.y), round4(r.bbox.w), round4(r.bbox.h)],
            "score": round4(r.score),
        });
        // Sidebar ids (table-1, figure-2, ...) can differ from the
        // underlying layout id. Prefer the actual region text.
        let raw = layout
            .regions
            .iter()
            .find(|item| item.id == r.layout_region_id);
        if raw.is_some_and(|item| item.page_index + 1 != r.page) {
            return Err(AppError::domain(
                "stale_citation",
                "Layout index and source page differ",
            ));
        }
        let text = raw
            .and_then(|item| item.text.as_ref())
            .or(r.text.as_ref())
            .or(r.title.as_ref())
            .or_else(|| raw.and_then(|item| item.title.as_ref()));
        (r.page, text.cloned().unwrap_or_default(), region_json)
    };
    Ok((
        rev,
        Fragment::new(text, json!({"page": page, "region": id})),
        region_json,
    ))
}

fn read_layout_page(
    vault: &Path,
    paper: &str,
    page: u32,
) -> Result<(String, Vec<Fragment>, Vec<Value>)> {
    let rev = layout_revision(vault, paper)?;
    let layout = layout_index::load_raw_layout(vault, paper)?;
    let count = layout_index::page_count(&layout);
    if page > count {
        return Err(missing("page outside source"));
    }
    let rows = layout_index::deduped_page_regions(&layout, page - 1);
    let fragments = rows
        .iter()
        .filter_map(|r| {
            let text = r.text.as_deref().or(r.title.as_deref())?;
            Some(Fragment::new(
                text.to_owned(),
                json!({"page": page, "region": r.id}),
            ))
        })
        .collect();
    let regions = rows.into_iter().map(raw_region).collect();
    Ok((rev, fragments, regions))
}

fn read_layout_pages_fallback(
    vault: &Path,
    paper: &str,
    requested_pages: Option<&[u32]>,
    revision: &str,
) -> Result<PhysicalPages> {
    layout_file(vault, paper)?;
    let layout = layout_index::load_raw_layout(vault, paper)?;
    let count = layout_index::page_count(&layout);
    let pages: Vec<u32> = requested_pages
        .map(<[u32]>::to_vec)
        .unwrap_or_else(|| (1..=count).collect());
    if pages.iter().any(|page| *page > count) {
        return Err(missing("page outside source"));
    }
    let fragments = pages
        .into_iter()
        .map(|page| Fragment::new(layout_page_text(&layout, page), json!({"page": page})))
        .collect();
    Ok(PhysicalPages {
        revision: revision.to_owned(),
        fragments,
    })
}

/// Read physical pages from the PDF text layer first, lazily falling back to
/// `source/layout.json` only when a page has no embedded text layer or when
/// the PDF cannot be read (missing, unreadable, or mobile).
fn read_physical_pages(
    vault: &Path,
    paper: &str,
    requested_pages: Option<&[u32]>,
) -> Result<PhysicalPages> {
    let revs = physical_page_revisions(vault, paper)?;

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if let Some(pdf_path) = optional_pdf_file(vault, paper)? {
        let extracted = std::fs::read(&pdf_path)
            .map_err(AppError::from)
            .and_then(|bytes| {
                crate::features::pdf::text::extract_text(&bytes, requested_pages, usize::MAX)
            });
        match extracted {
            Ok(result) => {
                if requested_pages.is_some_and(|p| p.iter().any(|n| *n > result.page_count)) {
                    return Err(missing("page outside PDF"));
                }
                let mut layout_cache: Option<Option<layout_index::RawLayout>> = None;
                let mut used_any_fallback = false;
                let mut fragments = Vec::with_capacity(result.pages.len());
                for page in result.pages {
                    if !page.text.trim().is_empty() {
                        fragments.push(Fragment::with_revision(
                            page.text,
                            json!({"page": page.page}),
                            revs.for_source(false).to_owned(),
                        ));
                        continue;
                    }
                    let layout = match &mut layout_cache {
                        Some(cached) => cached.as_ref(),
                        None => {
                            let loaded = if optional_layout_file(vault, paper)?.is_some() {
                                layout_index::load_raw_layout(vault, paper).ok()
                            } else {
                                None
                            };
                            layout_cache = Some(loaded);
                            layout_cache.as_ref().and_then(Option::as_ref)
                        }
                    };
                    if let Some(layout) = layout {
                        used_any_fallback = true;
                        fragments.push(Fragment::with_revision(
                            layout_page_text(layout, page.page),
                            json!({"page": page.page}),
                            revs.for_source(true).to_owned(),
                        ));
                    } else {
                        fragments.push(Fragment::with_revision(
                            String::new(),
                            json!({"page": page.page}),
                            revs.for_source(false).to_owned(),
                        ));
                    }
                }
                return Ok(PhysicalPages {
                    revision: revs.for_source(used_any_fallback).to_owned(),
                    fragments,
                });
            }
            Err(pdf_err) => {
                if optional_layout_file(vault, paper)?.is_some() {
                    return read_layout_pages_fallback(
                        vault,
                        paper,
                        requested_pages,
                        revs.for_source(true),
                    );
                }
                return Err(pdf_err);
            }
        }
    }

    #[cfg(any(target_os = "ios", target_os = "android"))]
    if optional_layout_file(vault, paper)?.is_none() {
        return Err(missing("native PDF text is unavailable on this platform"));
    }

    read_layout_pages_fallback(vault, paper, requested_pages, &revs.primary)
}

static HEADINGS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(
        r"\\(chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}",
    )
    .unwrap()
});

pub(super) fn section_key(s: &str) -> String {
    static PREFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"^(?:(?i:(?:appendix|section)\s+)(?:[A-Za-z0-9]+(?:\.\d+)*)[.):]?\s+|(?:\d+(?:\.\d+)*)[.)]?\s+|[A-Z](?:\.\d+)+[.):]?\s+|[A-Z][.):]\s+|(?:I|II|III|IV|V|VI|VII|VIII|IX|X)[.):]\s+)",
        )
        .unwrap()
    });
    let trimmed = s.trim();
    let stripped = PREFIX.replace(trimmed, "");
    let candidate = if stripped.trim().is_empty() {
        trimmed
    } else {
        stripped.trim()
    };
    candidate.to_lowercase()
}

fn heading_depth(title: &str) -> Option<usize> {
    static NUM_PREFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:(?i:appendix\s+)?([A-Z]|\d+)((?:\.\d+)*))[.):]?\s+\S").unwrap()
    });
    static ROMAN_PREFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:I|II|III|IV|V|VI|VII|VIII|IX|X)[.):]\s+\S").unwrap()
    });
    let trimmed = title.trim();
    if let Some(cap) = NUM_PREFIX.captures(trimmed) {
        let sub = cap.get(2).map_or("", |m| m.as_str());
        let dots = sub.bytes().filter(|b| *b == b'.').count();
        return Some(1 + dots);
    }
    if ROMAN_PREFIX.is_match(trimmed) {
        return Some(1);
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "abstract"
            | "introduction"
            | "background"
            | "related work"
            | "related works"
            | "preliminaries"
            | "method"
            | "methods"
            | "methodology"
            | "approach"
            | "experiments"
            | "evaluation"
            | "results"
            | "discussion"
            | "limitations"
            | "conclusion"
            | "conclusions"
            | "acknowledgements"
            | "acknowledgments"
            | "references"
            | "appendix"
            | "appendices"
    ) {
        return Some(1);
    }
    None
}

pub(super) fn heading_title(line: &str) -> Option<&str> {
    let line = line.trim();
    if line.starts_with('#') {
        return Some(line.trim_matches('#').trim());
    }
    if line.starts_with('%') {
        return None;
    }
    HEADINGS.captures(line)?.get(2).map(|m| m.as_str().trim())
}

fn outline(dir: &Path) -> Vec<String> {
    let mut titles = Vec::new();
    if let Some(tex) = read_tex(dir) {
        titles.extend(
            HEADINGS
                .captures_iter(&tex.text)
                .filter(|h| matches!(&h[1], "chapter" | "section"))
                .map(|h| h[2].trim().to_string())
                .filter(|t| !t.is_empty() && t.chars().count() <= 96)
                .take(24),
        );
    } else if dir
        .join("PAPER.md")
        .symlink_metadata()
        .is_ok_and(|m| m.is_file())
    {
        if let Ok(text) = read_text(&dir.join("PAPER.md")) {
            let all: Vec<(usize, String)> = text
                .lines()
                .filter_map(|line| {
                    let trimmed = line.trim();
                    let md_level = trimmed.chars().take_while(|c| *c == '#').count();
                    let title = heading_title(trimmed)?;
                    if title.is_empty() || title.chars().count() > 96 {
                        return None;
                    }
                    let depth =
                        heading_depth(title).unwrap_or(if md_level > 0 { md_level } else { 2 });
                    Some((depth, title.to_owned()))
                })
                .collect();
            let top: Vec<String> = all
                .iter()
                .filter(|(depth, _)| *depth <= 1)
                .map(|(_, title)| title.clone())
                .collect();
            if top.len() >= 4 {
                titles.extend(top.into_iter().take(24));
            } else {
                titles.extend(all.into_iter().map(|(_, title)| title).take(24));
            }
        }
    }
    titles
}

fn tex_section(text: &str, section: &str) -> Result<(Fragment, String, bool)> {
    let headings: Vec<_> = HEADINGS.captures_iter(text).collect();
    let pairs: Vec<(&str, bool)> = headings
        .iter()
        .map(|h| (h[2].trim(), matches!(&h[1], "chapter" | "section")))
        .collect();
    let (matched_idx, used_fallback) = match_section_indices(&pairs, section);
    let index = match matched_idx.as_slice() {
        [] => {
            let mut titles: Vec<_> = headings
                .iter()
                .filter(|h| matches!(&h[1], "chapter" | "section"))
                .map(|h| h[2].trim().chars().take(96).collect::<String>())
                .collect();
            for h in &headings {
                if titles.len() >= 32 {
                    break;
                }
                if !matches!(&h[1], "chapter" | "section") {
                    let t: String = h[2].trim().chars().take(96).collect();
                    if !t.is_empty() && !titles.contains(&t) {
                        titles.push(t);
                    }
                }
            }
            titles.truncate(32);
            return Err(missing("section not found").with_details(json!({"candidates":titles})));
        }
        [one] => *one,
        _ => {
            let candidates: Vec<_> = matched_idx
                .iter()
                .take(16)
                .map(|&i| {
                    let h = &headings[i];
                    let from = 1 + text[..h.get(0).unwrap().start()]
                        .bytes()
                        .filter(|b| *b == b'\n')
                        .count();
                    json!({"line_from":from,"line_to":from})
                })
                .collect();
            return Err(
                AppError::domain("ambiguous_section", "section occurs more than once")
                    .with_details(json!({"candidates":candidates})),
            );
        }
    };
    let first = &headings[index];
    let matched_title = first[2].trim().to_owned();
    let level = |s: &str| match s {
        "chapter" => 0,
        "section" => 1,
        "subsection" => 2,
        _ => 3,
    };
    let end = headings[index + 1..]
        .iter()
        .find(|h| level(&h[1]) <= level(&first[1]))
        .map_or(text.len(), |h| h.get(0).unwrap().start());
    Ok((
        Fragment::new(
            text[first.get(0).unwrap().start()..end].to_owned(),
            json!({"section": matched_title}),
        ),
        matched_title,
        used_fallback,
    ))
}

#[cfg(any(target_os = "ios", target_os = "android"))]
fn section_start(_: &Path, _: &str, _: &str) -> Option<Value> {
    None
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn pdf_page_line_keys(pdf: &Path, page: u32) -> Option<Vec<String>> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::SystemTime;

    type CacheKey = (PathBuf, u64, SystemTime, u32);
    static PAGE_KEYS: OnceLock<Mutex<HashMap<CacheKey, Vec<String>>>> = OnceLock::new();

    let meta = std::fs::metadata(pdf).ok()?;
    if meta.len() > 128 * 1024 * 1024 {
        return None;
    }
    let cache_key = if cfg!(test) {
        None
    } else {
        meta.modified()
            .ok()
            .map(|m| (pdf.to_path_buf(), meta.len(), m, page))
    };
    if let Some(key) = &cache_key {
        if let Ok(guard) = PAGE_KEYS.get_or_init(Mutex::default).lock() {
            if let Some(cached) = guard.get(key) {
                return Some(cached.clone());
            }
        }
    }
    let extracted = crate::features::pdf::text::extract_text(
        &std::fs::read(pdf).ok()?,
        Some(&[page]),
        usize::MAX,
    )
    .ok()?;
    let keys: Vec<String> = extracted
        .pages
        .first()?
        .text
        .lines()
        .map(section_key)
        .filter(|k| !k.is_empty())
        .collect();
    if let Some(key) = cache_key {
        if let Ok(mut guard) = PAGE_KEYS.get_or_init(Mutex::default).lock() {
            if guard.len() >= 256 {
                guard.clear();
            }
            guard.insert(key, keys.clone());
        }
    }
    Some(keys)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn section_start(vault: &Path, paper: &str, section: &str) -> Option<Value> {
    let pdf = pdf_file(vault, paper).ok()?;
    let path = relative(vault, &pdf).ok()?;
    let raw = layout_file(vault, paper).ok()?;
    let revision = file_revision(&raw).ok()?;
    let layout = layout_index::load_raw_layout(vault, paper).ok()?;
    let key = section_key(section);
    let mut sections = layout_index::document_anchors(&layout)
        .into_iter()
        .filter(|r| {
            r.kind == "section"
                && r.title
                    .as_deref()
                    .or(r.text.as_deref())
                    .is_some_and(|title| section_key(title) == key)
        });
    let r = sections.next()?;
    if sections.next().is_some() || file_revision(&raw).ok()? != revision {
        return None;
    }
    // Legacy layout sidecars do not carry a PDF digest. Confirm the
    // heading on that physical page before emitting a PDF deep link.
    let line_keys = pdf_page_line_keys(&pdf, r.page)?;
    if !line_keys.iter().any(|line_key| line_key == &key) {
        return None;
    }
    let loc = json!({"page":r.page,"region":r.id});
    let cite = make_citation(vault, paper, &revision, "body", &loc).ok()?;
    Some(
        json!({"page":r.page,"region":r.id,"pdf":format!("{}#page={}",path.replace('%',"%25").replace('#',"%23").replace('?',"%3F").replace(' ',"%20"),r.page),"cite":cite}),
    )
}

struct LayoutSectionsResult {
    fragments: Vec<Fragment>,
    section_start: Option<Value>,
    matched_titles: Vec<String>,
    used_fallback: bool,
}

fn layout_sections(
    vault: &Path,
    paper: &str,
    requested: &[String],
) -> Result<Option<LayoutSectionsResult>> {
    layout_file(vault, paper)?;
    let layout = layout_index::load_raw_layout(vault, paper)?;
    let running = layout_index::running_headers(&layout);
    let regions: Vec<_> = layout_index::deduped_regions(&layout)
        .into_iter()
        .filter(|r| !running.contains(r.id.as_str()))
        .collect();
    let heading = |r: &layout_index::RawLayoutRegion| {
        (r.kind.contains("title") && r.kind != "figure_title")
            || r.kind.contains("header")
            || r.kind.contains("section")
            || r.kind == "heading"
    };
    let heading_rows: Vec<(usize, &layout_index::RawLayoutRegion, &str, bool)> = regions
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, r)| heading(r))
        .filter_map(|(idx, r)| {
            let title = r.title.as_deref().or(r.text.as_deref())?;
            let top = heading_depth(title).is_some_and(|d| d <= 1);
            Some((idx, r, title, top))
        })
        .collect();
    let pairs: Vec<(&str, bool)> = heading_rows
        .iter()
        .map(|(_, _, title, top)| (*title, *top))
        .collect();

    let mut fragments = Vec::with_capacity(requested.len());
    let mut matched_titles = Vec::with_capacity(requested.len());
    let mut any_fallback = false;
    let mut first_region: Option<&layout_index::RawLayoutRegion> = None;

    for section in requested {
        let (matched_idx, used_fallback) = match_section_indices(&pairs, section);
        let h_idx = match matched_idx.as_slice() {
            [] => return Ok(None),
            [one] => *one,
            _ => {
                let candidates: Vec<_> = matched_idx
                    .iter()
                    .take(16)
                    .map(|&j| {
                        let r = heading_rows[j].1;
                        json!({"page": r.page_index + 1, "region": r.id})
                    })
                    .collect();
                return Err(AppError::domain(
                    "ambiguous_section",
                    "layout section occurs more than once",
                )
                .with_details(json!({"candidates": candidates})));
            }
        };
        any_fallback |= used_fallback;
        let (i, first, start_title, _) = heading_rows[h_idx];
        if first_region.is_none() {
            first_region = Some(first);
        }
        let start_depth = heading_depth(start_title);
        let stops_section = |r: &layout_index::RawLayoutRegion| {
            if !heading(r) {
                return false;
            }
            match start_depth {
                Some(depth) => {
                    let next_title = r.title.as_deref().or(r.text.as_deref()).unwrap_or("");
                    match heading_depth(next_title) {
                        Some(next_depth) => next_depth <= depth,
                        // Unnumbered minor heading inside a numbered section (e.g. paragraph title)
                        // does not end the section unless we started from a leaf subsection.
                        None => depth >= 3,
                    }
                }
                None => true,
            }
        };
        let text = std::iter::once(first)
            .chain(
                regions[i + 1..]
                    .iter()
                    .copied()
                    .take_while(|r| !stops_section(r)),
            )
            .filter_map(|r| r.text.as_deref().or(r.title.as_deref()))
            .collect::<Vec<_>>()
            .join("\n");
        let title_owned = start_title.trim().to_owned();
        fragments.push(Fragment::new(
            text,
            json!({"page": first.page_index + 1, "section": title_owned}),
        ));
        matched_titles.push(title_owned);
    }

    let start_info = first_region.and_then(|first| {
        let pdf = pdf_file(vault, paper).ok()?;
        let pdf_rel = relative(vault, &pdf).ok()?;
        let rev = layout_revision(vault, paper).ok()?;
        let page = first.page_index + 1;
        let loc = json!({"page": page, "region": first.id});
        let cite = make_citation(vault, paper, &rev, "body", &loc).ok()?;
        Some(json!({
            "page": page,
            "region": first.id,
            "pdf": format!(
                "{}#page={}",
                pdf_rel
                    .replace('%', "%25")
                    .replace('#', "%23")
                    .replace('?', "%3F")
                    .replace(' ', "%20"),
                page
            ),
            "cite": cite
        }))
    });

    Ok(Some(LayoutSectionsResult {
        fragments,
        section_start: start_info,
        matched_titles,
        used_fallback: any_fallback,
    }))
}

pub fn read(vault: &Path, mut input: ReadInput, full_text: bool) -> Result<Value> {
    let cursor = input.cursor.take();
    let key = query_key(vault, &input)?;
    let budget = input.max_chars.unwrap_or(4000);
    if !(1..=20_000).contains(&budget) {
        return Err(usage("max_chars must be 1..20000"));
    }
    let window = ReadWindow {
        vault,
        key: &key,
        cursor: cursor.as_deref(),
        budget,
    };
    let selectors = [
        input.pages.is_some(),
        input.region.is_some(),
        input.section.is_some(),
        input.sections.is_some(),
        input.quote.is_some(),
        input.lines.is_some(),
    ]
    .into_iter()
    .filter(|x| *x)
    .count();
    if selectors > 1 {
        return Err(usage("provide one locator"));
    }
    let requested_sections: Vec<String> = if let Some(list) = &input.sections {
        if list.is_empty() || list.len() > 10 {
            return Err(usage("sections must contain 1..10 section titles"));
        }
        list.clone()
    } else if let Some(one) = &input.section {
        vec![one.clone()]
    } else {
        Vec::new()
    };
    let mut locator = json!({});
    let mut source = if input.source.starts_with("agentero://cite/") {
        if selectors != 0 {
            return Err(usage("citation already specifies its location"));
        }
        let (path, loc) = resolve_citation(vault, &input.source)?;
        locator = loc;
        if input.part.is_none()
            && decode_citation(vault, &input.source)?.kind == "body"
            && existing(vault, &path)?.is_dir()
        {
            input.part = Some("body".into())
        }
        if let Some(region) = locator["region"].as_str() {
            input.region = Some(region.into())
        } else if let Some(s) = locator["section"].as_str() {
            input.section = Some(s.into())
        } else if let Some(pg) = locator["page"].as_u64() {
            input.pages = Some(vec![u32::try_from(pg).map_err(|_| usage("invalid page"))?])
        } else if let Some(n) = locator["line_from"].as_u64() {
            input.lines = Some(format!("{n}-{}", locator["line_to"].as_u64().unwrap_or(n)))
        }
        path
    } else {
        resolve_source(vault, &input.source)?
    };
    let requested_sections: Vec<String> = if !requested_sections.is_empty() {
        requested_sections
    } else if let Some(one) = &input.section {
        vec![one.clone()]
    } else {
        Vec::new()
    };
    if let Some(pages) = input.pages.as_mut() {
        let n = pages.len();
        pages.sort_unstable();
        pages.dedup();
        if n == 0 || n > 200 || n != pages.len() || pages[0] == 0 {
            return Err(usage("pages must contain 1..200 distinct positive numbers"));
        }
    }
    let part = input.part.as_deref().unwrap_or("auto");
    if !matches!(part, "auto" | "body" | "notes" | "metadata" | "layout") {
        return Err(usage("unknown part"));
    }
    if part == "layout" && input.region.is_none() && input.pages.as_ref().map(Vec::len) != Some(1) {
        return Err(usage("layout needs one page or region"));
    }
    let absolute = existing(vault, &source)?;
    let record = if absolute.is_dir() {
        paper(vault, &source)?
    } else {
        None
    };
    if let Some(record) = record {
        if part == "metadata"
            || (part == "auto"
                && input.region.is_none()
                && input.pages.is_none()
                && requested_sections.is_empty()
                && input.quote.is_none()
                && input.lines.is_none())
        {
            if selectors > 0 {
                return Err(usage("metadata does not accept a locator"));
            }
            let revision = content_revision(&serde_json::to_vec(&record)?);
            let text = format!(
                "{}\n{}\n{}",
                record.title,
                record.authors.join(", "),
                record.abstract_text.as_deref().unwrap_or("")
            );
            let mut out = window.render(
                &source,
                "metadata",
                &revision,
                vec![Fragment::new(text, json!({}))],
            )?;
            out["metadata"] = paper_detail(vault, &record, false)?;
            let assets = &out["metadata"]["assets"];
            let layout_ok = layout_file(vault, &source).is_ok();
            let loaded_layout = if layout_ok {
                layout_index::load_raw_layout(vault, &source).ok()
            } else {
                None
            };
            let page_count = loaded_layout.as_ref().map(layout_index::page_count);
            out["coverage"] = json!({
                "tex": assets["tex"].is_string(),
                "markdown": assets["body"].is_string(),
                "pdf": assets["pdf"].is_string(),
                "layout": layout_ok,
                "notes": assets["notes"].is_string(),
                "abstract": record.abstract_text.as_deref().is_some_and(|s| !s.trim().is_empty()),
                "page_count": page_count,
            });
            if !full_text {
                return Ok(out);
            }
            let mut titles = outline(&absolute);
            if titles.is_empty() {
                if let Some(layout) = loaded_layout.as_ref() {
                    let all: Vec<String> = layout_index::document_anchors(layout)
                        .into_iter()
                        .filter(|r| r.kind == "section")
                        .filter_map(|r| r.title.or(r.text))
                        .filter(|s| !s.trim().is_empty() && s.chars().count() <= 96)
                        .collect();
                    let top: Vec<String> = all
                        .iter()
                        .filter(|t| heading_depth(t).is_some_and(|d| d <= 1))
                        .cloned()
                        .collect();
                    titles = if top.len() >= 4 { top } else { all }
                        .into_iter()
                        .take(24)
                        .collect();
                }
            }
            out["outline"] = json!(titles);
            return Ok(out);
        }
        if part == "notes" {
            if input.region.is_some() || input.pages.is_some() {
                return Err(usage("notes use text locators"));
            }
            source = format!("{source}/NOTES.md");
            if !vault.join(&source).exists() {
                return window.render(&source, "note", "missing", vec![]);
            }
        } else {
            if !full_text {
                return Err(AppError::domain(
                    "full_text_required",
                    "paper body requires the full-text grant",
                ));
            }
            if input.region.is_some() || input.pages.is_some() {
                if (part == "layout" || input.region.is_some())
                    && optional_layout_file(vault, &source)?.is_none()
                {
                    return Err(AppError::domain(
                        "missing_layout",
                        "No local layout for this paper",
                    ));
                }
                if let Some(region_id) = input.region.as_deref() {
                    let (rev, mut fragment, mut region) =
                        read_layout_region(vault, &source, region_id)?;
                    if locator
                        .get("page")
                        .is_some_and(|page| &fragment.locator["page"] != page)
                    {
                        return Err(AppError::domain(
                            "stale_citation",
                            "Region page has changed",
                        ));
                    }
                    if locator.get("char_from").is_some() {
                        fragment = selected_text(&fragment.text, &input, locator)?;
                    }
                    let mut out = window.render(&source, "body", &rev, vec![fragment])?;
                    if part == "layout" {
                        region["cite"] = json!(make_citation(
                            vault,
                            &source,
                            &rev,
                            "body",
                            &json!({"region": region["region"], "page": region["page"]})
                        )?);
                        out["regions"] = json!([region]);
                    }
                    return Ok(out);
                }
                if part == "layout" {
                    let page = input
                        .pages
                        .as_deref()
                        .and_then(|p| p.first().copied())
                        .ok_or_else(|| usage("layout needs one page or region"))?;
                    let (rev, fragments, mut regions) = read_layout_page(vault, &source, page)?;
                    let mut out = window.render(&source, "body", &rev, fragments)?;
                    for r in &mut regions {
                        r["cite"] = json!(make_citation(
                            vault,
                            &source,
                            &rev,
                            "body",
                            &json!({"region": r["region"], "page": r["page"]})
                        )?);
                    }
                    out["regions"] = json!(regions);
                    return Ok(out);
                }
                let mut physical = read_physical_pages(vault, &source, input.pages.as_deref())?;
                if locator.get("char_from").is_some() {
                    let [fragment] = physical.fragments.as_mut_slice() else {
                        return Err(usage("a character span selects one page or region"));
                    };
                    let frag_rev = fragment.revision.take();
                    *fragment = selected_text(&fragment.text, &input, locator)?;
                    fragment.revision = frag_rev;
                }
                return window.render(&source, "body", &physical.revision, physical.fragments);
            }
            if let Some(tex) = read_tex(&absolute) {
                // The combined TeX text has its own revision; a citation identifies
                // the paper body (not the bytes of just its main .tex file).
                let revision = content_revision(tex.text.as_bytes());
                if !requested_sections.is_empty() {
                    let mut fragments = Vec::with_capacity(requested_sections.len());
                    let mut matched_titles = Vec::with_capacity(requested_sections.len());
                    let mut any_fallback = false;
                    for sec in &requested_sections {
                        let (frag, title, fallback) = tex_section(&tex.text, sec).map_err(|e| {
                            if e.code() == "ambiguous_section" {
                                window.cite_candidates(&source, "body", &revision, e)
                            } else {
                                e
                            }
                        })?;
                        fragments.push(frag);
                        matched_titles.push(title);
                        any_fallback |= fallback;
                    }
                    let mut result = window.render(&source, "body", &revision, fragments)?;
                    if let Some(start) = matched_titles
                        .first()
                        .and_then(|s| section_start(vault, &source, s))
                    {
                        result["section_start"] = start;
                    }
                    attach_matched_sections(&mut result, &matched_titles, any_fallback);
                    return Ok(result);
                }
                let fragment = selected_text(&tex.text, &input, locator)
                    .map_err(|e| window.cite_candidates(&source, "body", &revision, e))?;
                return window.render(&source, "body", &revision, vec![fragment]);
            }
            let paper_for_start = source.clone();
            if !requested_sections.is_empty() && optional_layout_file(vault, &source)?.is_some() {
                let rev = layout_revision(vault, &source)?;
                let maybe = layout_sections(vault, &source, &requested_sections).map_err(|e| {
                    if e.code() == "ambiguous_section" {
                        window.cite_candidates(&source, "body", &rev, e)
                    } else {
                        e
                    }
                })?;
                if let Some(found) = maybe {
                    let mut result = window.render(&source, "body", &rev, found.fragments)?;
                    if let Some(start) = found.section_start {
                        result["section_start"] = start;
                    }
                    attach_matched_sections(
                        &mut result,
                        &found.matched_titles,
                        found.used_fallback,
                    );
                    return Ok(result);
                }
            }
            if vault.join(&source).join("PAPER.md").exists() {
                source = format!("{source}/PAPER.md");
                if !requested_sections.is_empty() {
                    let path = existing(vault, &source)?;
                    let rel = relative(vault, &path)?;
                    let text = read_text(&path)?;
                    let revision = content_revision(text.as_bytes());
                    let (fragments, matched_titles, any_fallback) =
                        select_text_sections(&text, &requested_sections, locator).map_err(|e| {
                            if e.code() == "ambiguous_section" {
                                window.cite_candidates(&rel, "body", &revision, e)
                            } else {
                                e
                            }
                        })?;
                    let mut result = window.render(&rel, "body", &revision, fragments)?;
                    if let Some(start) = matched_titles
                        .first()
                        .and_then(|s| section_start(vault, &paper_for_start, s))
                    {
                        result["section_start"] = start;
                    }
                    attach_matched_sections(&mut result, &matched_titles, any_fallback);
                    return Ok(result);
                }
            } else {
                let physical = read_physical_pages(vault, &source, None)?;
                let rev = physical.revision;
                let fragments = physical.fragments;
                if !requested_sections.is_empty() {
                    let combined = fragments
                        .iter()
                        .map(|f| f.text.as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let (sec_fragments, matched_titles, any_fallback) =
                        select_text_sections(&combined, &requested_sections, locator).map_err(
                            |e| {
                                if e.code() == "ambiguous_section" {
                                    window.cite_candidates(&source, "body", &rev, e)
                                } else {
                                    e
                                }
                            },
                        )?;
                    let mut result = window.render(&source, "body", &rev, sec_fragments)?;
                    attach_matched_sections(&mut result, &matched_titles, any_fallback);
                    return Ok(result);
                }
                if input.quote.is_some() || input.lines.is_some() {
                    let combined = fragments
                        .iter()
                        .map(|f| f.text.as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let fragment = selected_text(&combined, &input, locator)
                        .map_err(|e| window.cite_candidates(&source, "body", &rev, e))?;
                    return window.render(&source, "body", &rev, vec![fragment]);
                }
                return window.render(&source, "body", &rev, fragments);
            }
        }
    } else if absolute.is_dir() {
        if part != "auto" || selectors > 0 {
            return Err(usage("directory has no text locator"));
        }
        let entries = directory_entries(vault, &source)?;
        let revision = content_revision(&serde_json::to_vec(&entries)?);
        let start = offset(cursor.as_deref(), &key, &revision)?;
        if start > entries.len() {
            return Err(usage("invalid directory offset"));
        }
        let end = start.saturating_add(50).min(entries.len());
        let next = next(&key, &revision, end, entries.len())?;
        return Ok(
            json!({"source":source,"revision":revision,"entries":&entries[start..end],"evidence":[],"truncated":next.is_some(),"next_cursor":next}),
        );
    } else if part != "auto" {
        return Err(usage("part applies to paper directories"));
    }
    if !permitted_file(&source) {
        return Err(denied());
    }
    let path = existing(vault, &source)?;
    source = relative(vault, &path)?;
    if !permitted_file(&source) {
        return Err(denied());
    }
    let is_pdf = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if is_pdf {
        if input.region.is_some() {
            return Err(usage("region selector requires a paper"));
        }
        let kind = source_kind(vault, &source)?;
        if kind == "body" && !full_text {
            return Err(AppError::domain(
                "full_text_required",
                "paper asset requires full-text access",
            ));
        }
        let Some(pages) = input.pages.as_deref() else {
            return Err(usage("read a PDF file by page: pass --page (pages)"));
        };
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            let bytes = std::fs::read(&path)?;
            let revision = content_revision(&bytes);
            let extracted =
                crate::features::pdf::text::extract_text(&bytes, Some(pages), usize::MAX)?;
            if pages.iter().any(|n| *n > extracted.page_count) {
                return Err(missing("page outside PDF"));
            }
            let mut fragments: Vec<Fragment> = extracted
                .pages
                .into_iter()
                .map(|page| Fragment::new(page.text, json!({"page": page.page})))
                .collect();
            if locator.get("char_from").is_some() {
                let [fragment] = fragments.as_mut_slice() else {
                    return Err(usage("a character span selects one page or region"));
                };
                *fragment = selected_text(&fragment.text, &input, locator)?;
            }
            return window.render(&source, kind, &revision, fragments);
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            let _ = pages;
            return Err(missing("native PDF text is unavailable on this platform"));
        }
    }
    if input.region.is_some() || input.pages.is_some() {
        return Err(usage("physical page and region selectors require a paper"));
    }
    let kind = source_kind(vault, &source)?;
    if kind == "body" && !full_text {
        return Err(AppError::domain(
            "full_text_required",
            "paper asset requires full-text access",
        ));
    }
    let text = read_text(&path)?;
    let revision = content_revision(text.as_bytes());
    if !requested_sections.is_empty() {
        let (fragments, matched_titles, any_fallback) =
            select_text_sections(&text, &requested_sections, locator).map_err(|e| {
                if e.code() == "ambiguous_section" {
                    window.cite_candidates(&source, kind, &revision, e)
                } else {
                    e
                }
            })?;
        let mut result = window.render(&source, kind, &revision, fragments)?;
        attach_matched_sections(&mut result, &matched_titles, any_fallback);
        return Ok(result);
    }
    let fragment = selected_text(&text, &input, locator)
        .map_err(|e| window.cite_candidates(&source, kind, &revision, e))?;
    window.render(&source, kind, &revision, vec![fragment])
}

fn select_text_sections(
    text: &str,
    sections: &[String],
    locator: Value,
) -> Result<(Vec<Fragment>, Vec<String>, bool)> {
    let mut fragments = Vec::with_capacity(sections.len());
    let mut matched_titles = Vec::with_capacity(sections.len());
    let mut any_fallback = false;
    for sec in sections {
        let (frag, title, fallback) = select_text_section(text, sec, locator.clone())?;
        fragments.push(frag);
        matched_titles.push(title);
        any_fallback |= fallback;
    }
    Ok((fragments, matched_titles, any_fallback))
}

fn attach_matched_sections(result: &mut Value, matched_titles: &[String], used_fallback: bool) {
    if matched_titles.len() > 1 {
        result["matched_sections"] = json!(matched_titles);
    } else if used_fallback {
        if let Some(title) = matched_titles.first() {
            result["matched_section"] = json!(title);
        }
    }
}
