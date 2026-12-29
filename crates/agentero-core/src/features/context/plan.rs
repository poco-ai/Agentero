//! Turn a request plus catalog facts into a [`ContextPlan`] and a prompt block.

use super::types::*;
use crate::error::AppError;
use crate::features::evidence;
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::fs::{normalize_rel, sanitize_vault_rel};
use serde_json::json;
use std::collections::HashMap;
use std::path::Path;

/// Catalog facts the resolver needs. The prompt does not receive the abstract.
#[derive(Debug, Clone)]
pub struct AnchorFacts {
    pub anchor: ContextAnchor,
    pub paper: Option<PaperBrief>,
    pub file_path: Option<String>,
    pub directory_path: Option<String>,
    pub citation_uri: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PaperBrief {
    pub id: String,
    pub path: String,
    pub title: String,
}

impl PaperBrief {
    fn from_record(record: &PaperRecord) -> Self {
        Self {
            id: record.id.clone(),
            path: record.path.clone(),
            title: record.title.clone(),
        }
    }
}

/// Resolve anchors against the open vault. Unknown paths are dropped.
pub fn resolve_in_vault(
    vault: &Path,
    request: &ContextRequest,
    expansion: ContextExpansion,
) -> Result<ContextPlan, AppError> {
    let mut facts = Vec::new();
    for anchor in &request.anchors {
        if let Some(fact) = facts_for_anchor(vault, anchor)? {
            facts.push(fact);
        }
    }
    Ok(plan_from_facts(&facts, expansion))
}

/// Anchors kept when the catalog cannot be opened. The quote and path still
/// go into the prompt.
pub fn facts_from_anchors(anchors: &[ContextAnchor]) -> Vec<AnchorFacts> {
    anchors
        .iter()
        .filter(|anchor| {
            nonempty(anchor.quote.as_deref()).is_some()
                || nonempty(anchor.paper_path.as_deref()).is_some()
                || nonempty(anchor.file_path.as_deref()).is_some()
        })
        .map(|anchor| AnchorFacts {
            paper: nonempty(anchor.paper_path.as_deref()).map(|path| PaperBrief {
                id: path.clone(),
                path,
                title: String::new(),
            }),
            file_path: if nonempty(anchor.paper_path.as_deref()).is_some() {
                None
            } else {
                nonempty(anchor.file_path.as_deref())
            },
            directory_path: None,
            citation_uri: None,
            anchor: anchor.clone(),
        })
        .collect()
}

/// Pure planner. Tests build [`AnchorFacts`] without a catalog.
pub fn plan_from_facts(facts: &[AnchorFacts], expansion: ContextExpansion) -> ContextPlan {
    let mut sources: Vec<ContextSource> = Vec::new();
    let mut immediate = Vec::new();
    for fact in facts {
        if fact.anchor.kind == ContextAnchorKind::Mention && fact.file_path.is_some() {
            if let Some(file) = &fact.file_path {
                push_source(
                    &mut sources,
                    ContextSource {
                        kind: ContextSourceKind::File,
                        path: file.clone(),
                        paper_id: fact.paper.as_ref().map(|paper| paper.id.clone()),
                        title: None,
                        source: fact.anchor.source,
                        passive: fact.anchor.passive,
                    },
                );
            }
        } else if let Some(paper) = &fact.paper {
            push_source(
                &mut sources,
                ContextSource {
                    kind: ContextSourceKind::Paper,
                    path: paper.path.clone(),
                    paper_id: Some(paper.id.clone()),
                    title: Some(paper.title.clone()),
                    source: fact.anchor.source,
                    passive: fact.anchor.passive,
                },
            );
        } else if let Some(dir) = &fact.directory_path {
            push_source(
                &mut sources,
                ContextSource {
                    kind: ContextSourceKind::Directory,
                    path: dir.clone(),
                    paper_id: None,
                    title: None,
                    source: fact.anchor.source,
                    passive: fact.anchor.passive,
                },
            );
        } else if let Some(file) = &fact.file_path {
            push_source(
                &mut sources,
                ContextSource {
                    kind: ContextSourceKind::File,
                    path: file.clone(),
                    paper_id: None,
                    title: None,
                    source: fact.anchor.source,
                    passive: fact.anchor.passive,
                },
            );
        }
        immediate.push(immediate_from(fact));
    }
    // Keep explicitly numbered inline sources first in `[Source N]` order,
    // followed by unnumbered explicit sources and passive background files last.
    sources.sort_by_key(|source| match (source.source, source.passive) {
        (Some(n), _) => (0u8, n),
        (None, false) => (1u8, 0),
        (None, true) => (2u8, 0),
    });
    ContextPlan {
        expansion,
        immediate,
        sources,
    }
}

fn push_source(sources: &mut Vec<ContextSource>, source: ContextSource) {
    if let Some(existing) = sources
        .iter_mut()
        .find(|existing| existing.kind == source.kind && existing.path == source.path)
    {
        if existing.source.is_none() && source.source.is_some() {
            existing.source = source.source;
        }
        if existing.passive && !source.passive {
            existing.passive = false;
        }
        return;
    }
    sources.push(source);
}

fn immediate_from(fact: &AnchorFacts) -> ImmediateEvidence {
    let (quote, quote_truncated) = clip_quote(fact.anchor.quote.as_deref());
    ImmediateEvidence {
        annotation: fact.anchor.annotation,
        source: fact.anchor.source,
        passive: fact.anchor.passive,
        paper_id: fact.paper.as_ref().map(|paper| paper.id.clone()),
        paper_path: fact.paper.as_ref().map(|paper| paper.path.clone()),
        file_path: fact.file_path.clone(),
        directory_path: fact.directory_path.clone(),
        title: fact.paper.as_ref().map(|paper| paper.title.clone()),
        page: fact.anchor.page,
        section: nonempty(fact.anchor.section.as_deref()),
        line_from: fact.anchor.line_from,
        line_to: fact.anchor.line_to,
        quote,
        quote_truncated,
        comment: nonempty(fact.anchor.comment.as_deref()),
        before: nonempty(fact.anchor.before.as_deref()),
        after: nonempty(fact.anchor.after.as_deref()),
        translation: nonempty(fact.anchor.translation.as_deref()),
        citation_uri: fact.citation_uri.clone(),
    }
}

impl ImmediateEvidence {
    pub fn is_whole_paper(&self) -> bool {
        self.paper_path.is_some()
            && self.file_path.is_none()
            && self.annotation.is_none()
            && self.page.is_none()
            && self.section.is_none()
            && self.line_from.is_none()
            && self.line_to.is_none()
            && self.quote.is_none()
            && self.comment.is_none()
            && self.before.is_none()
            && self.after.is_none()
            && self.translation.is_none()
    }

    /// True when this evidence item represents a passively auto-attached whole
    /// file or directory with no selection, line range, or annotation details.
    pub fn is_whole_passive_file(&self) -> bool {
        self.passive
            && (self.file_path.is_some() || self.directory_path.is_some())
            && self.source.is_none()
            && self.annotation.is_none()
            && self.page.is_none()
            && self.section.is_none()
            && self.line_from.is_none()
            && self.line_to.is_none()
            && self.quote.is_none()
            && self.comment.is_none()
            && self.before.is_none()
            && self.after.is_none()
            && self.translation.is_none()
    }
}

fn clip_quote(quote: Option<&str>) -> (Option<String>, bool) {
    let Some(quote) = quote.map(str::trim).filter(|text| !text.is_empty()) else {
        return (None, false);
    };
    let mut chars = quote.chars();
    let clipped: String = chars.by_ref().take(PROMPT_QUOTE_CHARS).collect();
    let truncated = chars.next().is_some();
    (Some(clipped), truncated)
}

fn nonempty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// Options for rendering the compact per-turn context block used inside
/// trailing `<agentero_context>...</agentero_context>` when static guidance
/// lives in the ACP session `systemPrompt`.
#[derive(Debug, Default)]
pub struct SlimContextRender<'a> {
    /// Optional concise asset summary keyed by paper path (e.g. `"TeX, PDF, layout"`).
    pub paper_assets: Option<&'a HashMap<String, String>>,
    /// True when the passive background source changed from a prior turn in this session.
    pub passive_changed: bool,
}

/// Compact context block for trailing `<agentero_context>...</agentero_context>`.
/// Omits static CLI/citation prose already delivered via ACP `systemPrompt`,
/// merges paper asset capabilities inline, and separates passive background
/// files into a single concise line.
pub fn render_slim_context_block(plan: &ContextPlan, opts: &SlimContextRender<'_>) -> String {
    if plan.immediate.is_empty() && plan.sources.is_empty() {
        return String::new();
    }
    let mut lines: Vec<String> = Vec::new();
    if plan.expansion == ContextExpansion::PromptOnly {
        lines.push(
            "The Agentero CLI is unavailable. Use the supplied passages and other available evidence. Identify any gaps."
                .to_string(),
        );
    }

    let (passive_sources, explicit_sources): (Vec<&ContextSource>, Vec<&ContextSource>) = plan
        .sources
        .iter()
        .partition(|source| source.passive && source.source.is_none());

    if !explicit_sources.is_empty() {
        lines.push("Sources:".to_string());
        for source in explicit_sources {
            let kind = source_kind_label(source.kind);
            let title = format_source_title(source);
            let id = format_source_id(source);
            let prefix = match source.source {
                Some(n) => format!("[Source {n}] "),
                None => String::new(),
            };
            let assets = format_paper_assets(source, opts.paper_assets);
            lines.push(format!(
                "- {prefix}{kind} `{path}`{id}{title}{assets}",
                path = source.path
            ));
        }
    }

    for source in passive_sources {
        let kind = source_kind_label(source.kind);
        let label = if opts.passive_changed {
            format!("Active {kind} changed (background)")
        } else {
            format!("Active {kind} (background)")
        };
        let title = format_source_title(source);
        let id = format_source_id(source);
        let assets = format_paper_assets(source, opts.paper_assets);
        lines.push(format!(
            "{label}: `{path}`{id}{title}{assets}",
            path = source.path
        ));
    }

    append_immediate_evidence(&mut lines, plan);
    lines.join("\n")
}

/// Prompt block inserted ahead of the user request. It names the paper and the
/// quote. It does not include the abstract or the body.
pub fn render_prompt_block(plan: &ContextPlan) -> String {
    if plan.immediate.is_empty() && plan.sources.is_empty() {
        return String::new();
    }
    let mut lines = vec!["Research context for this turn. Attachments are starting points. Respect any source limits the user specifies.".to_string()];
    lines.push(match plan.expansion {
        ContextExpansion::Cli => "Use native tools for local files and Agentero CLI for the catalog, online literature, PDF locations and citations. A read_ref lasts one turn. Cite the full cite URI or a verified location.",
        ContextExpansion::PromptOnly => "The Agentero CLI is unavailable. Use the supplied passages and other available evidence. Identify any gaps.",
    }.to_string());
    if !plan.sources.is_empty() {
        lines.push("Attached vault sources:".to_string());
        for source in &plan.sources {
            let kind = source_kind_label(source.kind);
            let title = format_source_title(source);
            let id = format_source_id(source);
            let prefix = match source.source {
                Some(n) => format!("[Source {n}] "),
                None => String::new(),
            };
            let role = if source.passive && source.source.is_none() {
                " (currently open; background context)"
            } else {
                ""
            };
            lines.push(format!(
                "- {prefix}{kind} `{path}`{id}{title}{role}",
                path = source.path
            ));
        }
    }
    append_immediate_evidence(&mut lines, plan);
    lines.join("\n")
}

fn source_kind_label(kind: ContextSourceKind) -> &'static str {
    match kind {
        ContextSourceKind::Paper => "paper",
        ContextSourceKind::File => "file",
        ContextSourceKind::Directory => "directory",
    }
}

fn format_source_title(source: &ContextSource) -> String {
    source
        .title
        .as_deref()
        .filter(|text| !text.is_empty())
        .map(|text| format!(" — {text}"))
        .unwrap_or_default()
}

fn format_source_id(source: &ContextSource) -> String {
    source
        .paper_id
        .as_deref()
        .filter(|text| !text.is_empty())
        .map(|text| format!(" (id {text})"))
        .unwrap_or_default()
}

fn format_paper_assets(
    source: &ContextSource,
    paper_assets: Option<&HashMap<String, String>>,
) -> String {
    if source.kind != ContextSourceKind::Paper {
        return String::new();
    }
    paper_assets
        .and_then(|map| map.get(&source.path))
        .map(|summary| summary.trim())
        .filter(|summary| !summary.is_empty())
        .map(|summary| format!(" ({summary})"))
        .unwrap_or_default()
}

fn append_immediate_evidence(lines: &mut Vec<String>, plan: &ContextPlan) {
    for item in &plan.immediate {
        if plan.expansion == ContextExpansion::Cli
            && (item.is_whole_paper() || item.is_whole_passive_file())
        {
            continue;
        }
        if !lines.is_empty() {
            lines.push(String::new());
        }
        if let Some(n) = item.annotation {
            lines.push(format!("Annotation {n}"));
        } else if let Some(n) = item.source {
            lines.push(format!("Source {n}"));
        }
        if let Some(id) = item.paper_id.as_deref().filter(|text| !text.is_empty()) {
            lines.push(format!("Paper ref: {id}"));
        }
        if let Some(path) = item.paper_path.as_deref() {
            lines.push(format!("Paper path: {path}"));
        }
        if let Some(path) = item.file_path.as_deref() {
            lines.push(format!("File: {path}"));
        }
        if let Some(path) = item.directory_path.as_deref() {
            lines.push(format!("Directory: {path}"));
        }
        if let Some(title) = item.title.as_deref().filter(|text| !text.is_empty()) {
            lines.push(format!("Title: {title}"));
        }
        if let Some(page) = item.page {
            lines.push(format!("Page: {page}"));
        }
        if let Some(section) = item.section.as_deref() {
            lines.push(format!("Section: {section}"));
        }
        if let Some(from) = item.line_from {
            let to = item.line_to.filter(|to| *to > from);
            match to {
                Some(to) => lines.push(format!("Lines: {from}-{to}")),
                None => lines.push(format!("Line: {from}")),
            }
        }
        if let Some(uri) = item.citation_uri.as_deref() {
            lines.push(format!("Citation: {uri}"));
        }
        if let Some(quote) = item.quote.as_deref() {
            lines.push("Quoted text:".to_string());
            for line in quote.lines() {
                lines.push(format!("> {line}"));
            }
            if item.quote_truncated {
                let is_pdf = item
                    .file_path
                    .as_deref()
                    .is_some_and(|path| path.to_ascii_lowercase().ends_with(".pdf"));
                if is_pdf {
                    if let (Some(file), Some(page)) = (item.file_path.as_deref(), item.page) {
                        lines.push(format!(
                            "The quote above is truncated. read \"{file}\" --page {page} returns the full page. Do not guess the rest."
                        ));
                    } else {
                        lines.push(
                            "The quote above is truncated. read the PDF with --page to inspect the full page. Do not guess the rest."
                                .to_string(),
                        );
                    }
                } else {
                    lines.push(
                        "The quote above is truncated. read SOURCE --quote TEXT returns a larger window. Do not guess the rest."
                            .to_string(),
                    );
                }
            }
        }
        if let Some(comment) = item.comment.as_deref() {
            lines.push(format!("User comment on this quote only: {comment}"));
        }
        if let Some(before) = item.before.as_deref() {
            lines.push(format!("Before quote (excerpt): {before}"));
        }
        if let Some(after) = item.after.as_deref() {
            lines.push(format!("After quote (excerpt): {after}"));
        }
        if let Some(translation) = item.translation.as_deref() {
            lines.push(format!(
                "Translation of the quoted sentences: {translation}"
            ));
        }
    }
}

fn facts_for_anchor(vault: &Path, anchor: &ContextAnchor) -> Result<Option<AnchorFacts>, AppError> {
    let raw = anchor
        .paper_path
        .as_deref()
        .filter(|text| !text.trim().is_empty())
        .or(anchor.file_path.as_deref())
        .map(str::trim)
        .unwrap_or("");
    if raw.is_empty()
        && anchor
            .quote
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
    {
        return Ok(None);
    }
    let rel = if raw.is_empty() {
        None
    } else {
        vault_rel(vault, raw)
    };
    // A numbered mention identifies the exact entry the user chose. A paper
    // and its child directory can have separate [Source N] markers.
    let numbered_mention = anchor.kind == ContextAnchorKind::Mention && anchor.source.is_some();
    let paper = match rel.as_deref() {
        Some(path) if numbered_mention && vault.join(path).is_dir() => {
            papers::get_by_path(vault, path)?
        }
        Some(path) => paper_for_rel(vault, path)?,
        None => None,
    };
    let (file_path, directory_path) = match (&paper, rel.as_deref()) {
        (Some(_), _) | (_, None) => (None, None),
        (None, Some(path)) if vault.join(path).is_dir() => (None, Some(path.to_string())),
        (None, Some(path)) => (Some(path.to_string()), None),
    };
    if paper.is_none()
        && file_path.is_none()
        && directory_path.is_none()
        && nonempty(anchor.quote.as_deref()).is_none()
    {
        return Ok(None);
    }
    // Explicit PDF mentions and attachment PDF selections keep their file path
    // and citation. Main PDF selections and background context still refer to
    // the paper and its page locators.
    let file_path = file_path.or_else(|| {
        let paper = paper.as_ref()?;
        let path = vault_rel(vault, anchor.file_path.as_deref()?)?;
        (Path::new(&path).starts_with(&paper.path)
            && (numbered_mention
                || !path.to_ascii_lowercase().ends_with(".pdf")
                || is_attachment_pdf(&paper.path, &path))
            && vault.join(&path).is_file())
        .then_some(path)
    });
    let citation_uri = citation_for(vault, paper.as_ref(), file_path.as_deref(), anchor);
    Ok(Some(AnchorFacts {
        anchor: anchor.clone(),
        paper: paper.as_ref().map(PaperBrief::from_record),
        file_path,
        directory_path,
        citation_uri,
    }))
}

fn vault_rel(vault: &Path, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = Path::new(trimmed);
    let relative = if candidate.is_absolute() {
        candidate
            .strip_prefix(vault)
            .ok()?
            .to_string_lossy()
            .into_owned()
    } else {
        trimmed.to_string()
    };
    sanitize_vault_rel(&normalize_rel(&relative)).ok()
}

fn paper_for_rel(vault: &Path, rel: &str) -> Result<Option<PaperRecord>, AppError> {
    let mut cursor = rel.to_string();
    loop {
        if let Some(paper) = papers::get_by_path(vault, &cursor)? {
            return Ok(Some(paper));
        }
        let Some(parent) = parent_rel(&cursor) else {
            return Ok(None);
        };
        cursor = parent;
    }
}

fn parent_rel(rel: &str) -> Option<String> {
    let slash = rel.rfind('/')?;
    let parent = &rel[..slash];
    if parent.is_empty() {
        None
    } else {
        Some(parent.to_string())
    }
}

fn is_attachment_pdf(paper_path: &str, file_path: &str) -> bool {
    let Ok(rel) = Path::new(file_path).strip_prefix(paper_path) else {
        return false;
    };
    rel.components()
        .next()
        .is_some_and(|c| c.as_os_str().eq_ignore_ascii_case("attachments"))
        && file_path.to_ascii_lowercase().ends_with(".pdf")
}

fn citation_for(
    vault: &Path,
    paper: Option<&PaperRecord>,
    file_path: Option<&str>,
    anchor: &ContextAnchor,
) -> Option<String> {
    let (path, kind, locator) = if let Some(paper) = paper {
        if let Some(page) = anchor.page {
            if let Some(file) = file_path.filter(|file| is_attachment_pdf(&paper.path, file)) {
                (
                    file,
                    evidence::source_kind(vault, file).ok()?,
                    json!({"page": page}),
                )
            } else {
                (paper.path.as_str(), "body", json!({"page": page}))
            }
        } else if let Some(file) = file_path {
            (
                file,
                evidence::source_kind(vault, file).ok()?,
                text_locator(anchor),
            )
        } else if anchor.section.is_some() || anchor.line_from.is_some() {
            // Logical text may be served by TeX, PAPER.md, or a PDF layout.
            // Use the locator and underlying source selected by normal reads.
            let value = evidence::read(
                vault,
                evidence::ReadInput {
                    source: paper.path.clone(),
                    section: anchor
                        .section
                        .clone()
                        .filter(|_| anchor.line_from.is_none()),
                    lines: anchor
                        .line_from
                        .map(|first| format!("{first}-{}", anchor.line_to.unwrap_or(first))),
                    max_chars: Some(32),
                    ..Default::default()
                },
                true,
            )
            .ok()?;
            return value["evidence"].as_array()?.first()?["cite"]
                .as_str()
                .map(str::to_owned);
        } else {
            (paper.path.as_str(), "metadata", json!({}))
        }
    } else {
        let path = file_path.filter(|p| vault.join(p).is_file())?;
        let locator = if path.to_ascii_lowercase().ends_with(".pdf") {
            if let Some(page) = anchor.page {
                json!({"page": page})
            } else {
                text_locator(anchor)
            }
        } else {
            text_locator(anchor)
        };
        (path, evidence::source_kind(vault, path).ok()?, locator)
    };
    evidence::current_citation(vault, path, kind, &locator).ok()
}

fn text_locator(anchor: &ContextAnchor) -> serde_json::Value {
    if let Some(line) = anchor.line_from {
        json!({"line_from":line, "line_to":anchor.line_to.unwrap_or(line)})
    } else if let Some(section) = nonempty(anchor.section.as_deref()) {
        json!({"section":section})
    } else {
        json!({})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper_fact(quote: &str) -> AnchorFacts {
        AnchorFacts {
            anchor: ContextAnchor {
                kind: ContextAnchorKind::Selection,
                paper_path: Some("papers/attention".into()),
                page: Some(3),
                section: Some("2.1 Model".into()),
                quote: Some(quote.into()),
                ..ContextAnchor::default()
            },
            paper: Some(PaperBrief {
                id: "attention".into(),
                path: "papers/attention".into(),
                title: "Attention Is All You Need".into(),
            }),
            file_path: None,
            directory_path: None,
            citation_uri: Some("papers/attention/paper.pdf#page=3".into()),
        }
    }

    #[test]
    fn prompt_has_ref_title_page_and_quote_but_not_the_body() {
        let plan = plan_from_facts(&[paper_fact("scaled dot-product")], ContextExpansion::Cli);
        let block = render_prompt_block(&plan);
        assert!(block.contains("Paper ref: attention"));
        assert!(block.contains("Title: Attention Is All You Need"));
        assert!(block.contains("Page: 3"));
        assert!(block.contains("Section: 2.1 Model"));
        assert!(block.contains("> scaled dot-product"));
        assert!(block.contains("papers/attention/paper.pdf#page=3"));
        assert!(!block.contains("Abstract:"));
        assert!(!block.contains("We propose a new"));
        assert_eq!(plan.sources.len(), 1);
        assert_eq!(plan.expansion, ContextExpansion::Cli);
    }

    #[test]
    fn prompt_only_describes_available_evidence() {
        let remote = plan_from_facts(&[paper_fact("one")], ContextExpansion::PromptOnly);
        let fallback = render_prompt_block(&remote);
        assert!(fallback.contains("Agentero CLI is unavailable"));
        assert!(!fallback.contains("context_search"));
    }

    #[test]
    fn quote_without_a_path_preserves_cli_availability() {
        let quote_only = AnchorFacts {
            anchor: ContextAnchor {
                kind: ContextAnchorKind::Selection,
                quote: Some("orphan quote".into()),
                ..ContextAnchor::default()
            },
            paper: None,
            file_path: None,
            directory_path: None,
            citation_uri: None,
        };
        let plan = plan_from_facts(&[quote_only], ContextExpansion::Cli);
        assert!(plan.sources.is_empty());
        assert_eq!(plan.expansion, ContextExpansion::Cli);
        assert!(render_prompt_block(&plan).contains("orphan quote"));
    }

    #[test]
    fn directory_mention_is_a_context_source() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/idea.md"), "a note").unwrap();
        std::fs::write(dir.path().join("Makefile"), "all:\n").unwrap();
        let request = ContextRequest {
            surface: ContextSurface::Sidebar,
            question: String::new(),

            anchors: vec![
                ContextAnchor {
                    kind: ContextAnchorKind::Mention,
                    file_path: Some("notes".into()),
                    ..ContextAnchor::default()
                },
                ContextAnchor {
                    kind: ContextAnchorKind::Mention,
                    file_path: Some("Makefile".into()),
                    ..ContextAnchor::default()
                },
            ],
        };
        let plan = resolve_in_vault(dir.path(), &request, ContextExpansion::Cli).unwrap();
        assert!(plan.sources.iter().any(|source| {
            source.kind == ContextSourceKind::Directory && source.path == "notes"
        }));
        assert!(plan
            .sources
            .iter()
            .any(|source| { source.kind == ContextSourceKind::File && source.path == "Makefile" }));
        let block = render_prompt_block(&plan);
        assert!(block.contains("directory `notes`"));
        assert!(block.contains("Directory: notes"));
        assert!(block.contains("File: Makefile"));
    }

    #[test]
    fn numbered_sources_keep_inline_order_and_separate_passive_background_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/example.md"), "open note").unwrap();
        std::fs::write(dir.path().join("notes/target.md"), "target note").unwrap();
        let request = ContextRequest {
            surface: ContextSurface::Sidebar,
            question: String::new(),
            anchors: vec![
                ContextAnchor {
                    kind: ContextAnchorKind::Mention,
                    file_path: Some("notes/example.md".into()),
                    passive: true,
                    ..ContextAnchor::default()
                },
                ContextAnchor {
                    kind: ContextAnchorKind::Mention,
                    file_path: Some("notes/target.md".into()),
                    source: Some(1),
                    ..ContextAnchor::default()
                },
            ],
        };
        let plan = resolve_in_vault(dir.path(), &request, ContextExpansion::Cli).unwrap();
        assert_eq!(plan.sources.len(), 2);
        assert_eq!(plan.sources[0].path, "notes/target.md");
        assert_eq!(plan.sources[0].source, Some(1));
        assert!(!plan.sources[0].passive);
        assert_eq!(plan.sources[1].path, "notes/example.md");
        assert_eq!(plan.sources[1].source, None);
        assert!(plan.sources[1].passive);
        let block = render_prompt_block(&plan);
        assert!(block.contains("- [Source 1] file `notes/target.md`"));
        assert!(block.contains("- file `notes/example.md` (currently open; background context)"));
        assert!(!block.contains("File: notes/example.md"));
        assert!(block.find("[Source 1]").unwrap() < block.find("notes/example.md").unwrap());

        let slim = render_slim_context_block(&plan, &SlimContextRender::default());
        assert!(!slim.contains("Research context for this turn."));
        assert!(slim.contains("Sources:\n- [Source 1] file `notes/target.md`"));
        assert!(slim.contains("Active file (background): `notes/example.md`"));
        assert!(!slim.contains("File: notes/example.md"));

        let slim_changed = render_slim_context_block(
            &plan,
            &SlimContextRender {
                paper_assets: None,
                passive_changed: true,
            },
        );
        assert!(slim_changed.contains("Active file changed (background): `notes/example.md`"));
    }

    #[test]
    fn slim_context_block_inlines_paper_assets_and_omits_static_headers() {
        let fact = AnchorFacts {
            anchor: ContextAnchor {
                kind: ContextAnchorKind::Mention,
                paper_path: Some("papers/2501.00001".into()),
                source: Some(1),
                ..ContextAnchor::default()
            },
            paper: Some(PaperBrief {
                id: "2501.00001".into(),
                path: "papers/2501.00001".into(),
                title: "Example Paper".into(),
            }),
            file_path: None,
            directory_path: None,
            citation_uri: None,
        };
        let plan = plan_from_facts(&[fact], ContextExpansion::Cli);
        let mut assets = HashMap::new();
        assets.insert(
            "papers/2501.00001".to_string(),
            "TeX, PDF, layout".to_string(),
        );
        let slim = render_slim_context_block(
            &plan,
            &SlimContextRender {
                paper_assets: Some(&assets),
                passive_changed: false,
            },
        );
        assert_eq!(
            slim,
            "Sources:\n- [Source 1] paper `papers/2501.00001` (id 2501.00001) — Example Paper (TeX, PDF, layout)"
        );
    }

    #[test]
    fn explicit_mention_upgrades_selection_source_with_source_number() {
        let selection = paper_fact("scaled dot-product");
        let mention = AnchorFacts {
            anchor: ContextAnchor {
                kind: ContextAnchorKind::Mention,
                file_path: Some("papers/attention".into()),
                source: Some(1),
                ..ContextAnchor::default()
            },
            paper: Some(PaperBrief {
                id: "attention".into(),
                path: "papers/attention".into(),
                title: "Attention Is All You Need".into(),
            }),
            file_path: None,
            directory_path: None,
            citation_uri: None,
        };
        let plan = plan_from_facts(&[selection, mention], ContextExpansion::Cli);
        assert_eq!(plan.sources.len(), 1);
        assert_eq!(plan.sources[0].source, Some(1));
        assert!(render_prompt_block(&plan).contains("- [Source 1] paper `papers/attention`"));
    }

    #[test]
    fn attachment_pdf_selection_keeps_file_path_citation_and_page_hint() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        let paper_dir = vault.join("papers/p1");
        std::fs::create_dir_all(paper_dir.join("attachments")).unwrap();
        std::fs::write(
            paper_dir.join("p1.pdf"),
            crate::features::pdf::tiny_pdf("Main paper"),
        )
        .unwrap();
        let appendix_rel = "papers/p1/attachments/Online Appendix.pdf";
        std::fs::write(
            vault.join(appendix_rel),
            crate::features::pdf::tiny_pdf("Appendix page one"),
        )
        .unwrap();
        let record = PaperRecord::local_pdf("p1".into(), "Demo Paper".into()).at_path("papers/p1");
        papers::upsert_paper(vault, &record).unwrap();

        let long_quote = "a".repeat(PROMPT_QUOTE_CHARS + 50);
        let request = ContextRequest {
            surface: ContextSurface::QuickChat,
            question: "Explain this".into(),
            anchors: vec![ContextAnchor {
                kind: ContextAnchorKind::Selection,
                paper_path: Some("papers/p1".into()),
                file_path: Some(appendix_rel.into()),
                page: Some(1),
                quote: Some(long_quote),
                ..ContextAnchor::default()
            }],
        };

        let plan = resolve_in_vault(vault, &request, ContextExpansion::Cli).unwrap();
        assert_eq!(plan.immediate.len(), 1);
        assert_eq!(plan.immediate[0].file_path.as_deref(), Some(appendix_rel));
        let cite = plan.immediate[0]
            .citation_uri
            .as_deref()
            .expect("attachment pdf citation");
        let (resolved_path, resolved_loc) = evidence::resolve_citation(vault, cite).unwrap();
        assert_eq!(resolved_path, appendix_rel);
        assert_eq!(resolved_loc["page"], 1);

        let block = render_prompt_block(&plan);
        assert!(block.contains(&format!("File: {appendix_rel}")));
        assert!(block.contains(&format!(
            "read \"{appendix_rel}\" --page 1 returns the full page"
        )));
    }
}
