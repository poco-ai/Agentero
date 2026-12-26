//! Unified Vault knowledge graph snapshot combining Markdown wikilinks,
//! catalog papers, paper-attached sub-notes, and co-cited unimported ghost
//! papers from parsed citation sidecars.

use crate::error::AppError;
use crate::features::markdown::frontmatter::split_off_frontmatter;
use crate::features::markdown::wiki::index::{is_derived_paper_body, is_markdown, WikiIndex};
use crate::features::markdown::wiki::models::{LinkFragment, ResolvedLink, WikiDocument};
use crate::features::markdown::wiki::util::stem_of;
use crate::features::paper::analyze::refs::{self, citing, latex, CiteSidecar};
use crate::features::paper::catalog::catalog_db_path;
use crate::features::paper::catalog::papers::{self, PaperRecord};
use crate::features::paper::citations::arxiv_id_from_doi;
use crate::features::paper::identity::is_paper_internal_dir;
use crate::features::paper::scholar_api::identifiers::{clean_doi, strip_arxiv_version};
use crate::fs::normalize_rel_lexical;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

const DEFAULT_MIN_GHOST_CO_CITATIONS: usize = 2;
const DEFAULT_MAX_GHOST_NODES: usize = 80;
const MAX_GHOST_NODES_CAP: usize = 500;
const NOTE_HEAD_READ_BYTES: usize = 8192;
const MAX_NOTE_TAGS: usize = 12;
const NOTE_EXCERPT_CHARS: usize = 180;
const PAPER_EXCERPT_CHARS: usize = 200;
const MIN_TITLE_MATCH_LEN: usize = 15;
const MIN_GHOST_TITLE_KEY_LEN: usize = 12;

/// Tuning parameters for building a [`VaultGraphSnapshot`].
#[derive(Debug, Clone, Default, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphSnapshotOptions {
    /// Minimum distinct library papers citing an unimported paper before it
    /// appears as a ghost node. Defaults to `2`.
    #[serde(default)]
    pub min_ghost_co_citations: Option<u32>,
    /// Maximum number of ghost nodes to return, ranked by co-citation count.
    /// Defaults to `80` (capped at `500`).
    #[serde(default)]
    pub max_ghost_nodes: Option<u32>,
}

/// Standalone Vault Markdown note node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphNoteNode {
    pub id: String,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub excerpt: Option<String>,
}

/// Library paper node backed by `catalog.sqlite`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphPaperNode {
    pub id: String,
    pub path: String,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<i32>,
    pub venue: Option<String>,
    pub citation_count: Option<i64>,
    pub paper_notes_count: u32,
    pub main_note_path: Option<String>,
    pub pdf_path: Option<String>,
    pub tags: Vec<String>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub excerpt: Option<String>,
}

/// Paper-attached Markdown note node (e.g. `{paper}/NOTES.md` or sub-note).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphPaperNoteNode {
    pub id: String,
    pub path: String,
    pub parent_paper_id: String,
    pub title: String,
    pub is_main_note: bool,
    pub tags: Vec<String>,
    pub excerpt: Option<String>,
}

/// Citation direction of an unimported ghost paper relative to the library.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum VaultGraphGhostDirection {
    /// Co-cited by library papers (`library -> ghost`).
    #[default]
    Referenced,
    /// Cites library papers (`ghost -> library`).
    Citing,
    /// Both co-cited by and citing library papers.
    Both,
}

/// Unimported paper linked to multiple library papers (either co-cited as a
/// reference or citing library papers according to the reverse-citation cache).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphGhostNode {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<i32>,
    #[serde(default)]
    pub date: Option<String>,
    pub venue: Option<String>,
    #[serde(default)]
    pub citation_count: Option<i64>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub url: Option<String>,
    /// Ready-to-import identifier (DOI → arXiv → URL → title).
    pub identifier: String,
    #[serde(default)]
    pub direction: VaultGraphGhostDirection,
    /// Sorted vault-relative paths of library papers citing this ghost paper.
    pub co_cited_by: Vec<String>,
    /// Sorted vault-relative paths of library papers cited by this ghost paper.
    #[serde(default)]
    pub cites_library: Vec<String>,
}

/// Unified discriminated node union for the Vault graph.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VaultGraphNode {
    Note(VaultGraphNoteNode),
    Paper(VaultGraphPaperNode),
    PaperNote(VaultGraphPaperNoteNode),
    Ghost(VaultGraphGhostNode),
}

impl VaultGraphNode {
    pub fn id(&self) -> &str {
        match self {
            Self::Note(n) => &n.id,
            Self::Paper(p) => &p.id,
            Self::PaperNote(pn) => &pn.id,
            Self::Ghost(g) => &g.id,
        }
    }

    fn kind_rank(&self) -> u8 {
        match self {
            Self::Paper(_) => 0,
            Self::Note(_) => 1,
            Self::PaperNote(_) => 2,
            Self::Ghost(_) => 3,
        }
    }
}

/// Relationship category between two graph nodes.
#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord, specta::Type,
)]
#[serde(rename_all = "snake_case")]
pub enum VaultGraphEdgeKind {
    Wikilink,
    Citation,
    Bridge,
    PaperNoteLink,
}

/// Directed edge between two graph nodes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphEdge {
    pub source: String,
    pub target: String,
    pub kind: VaultGraphEdgeKind,
    pub label: Option<String>,
    /// When a note-paper bridge targets (or originates from) a paper's sub-note,
    /// `target` points to the parent paper node and `via_paper_note` carries the
    /// sub-note's vault-relative path so the UI can fold/unfold paper notes cleanly.
    pub via_paper_note: Option<String>,
    pub weight: u32,
}

/// Complete graph snapshot returned to the desktop frontend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphSnapshot {
    pub nodes: Vec<VaultGraphNode>,
    pub edges: Vec<VaultGraphEdge>,
    /// Total qualifying ghost candidates before per-direction `max_ghost_nodes` capping.
    pub total_ghost_candidates: u32,
    /// Timestamp of the last reverse-citation scan cache (`citing-scan.json`), if any.
    #[serde(default)]
    pub citing_scan_updated_at: Option<String>,
    /// Number of library seeds stored in the reverse-citation scan cache.
    #[serde(default)]
    pub citing_scan_seeds: u32,
}

/// Lightweight detached projection copied out of [`WikiIndex`] so the global
/// mutex can be released immediately before reading SQLite, sidecars, and note
/// previews.
#[derive(Debug, Clone)]
pub struct WikiGraphInputs {
    documents: Vec<WikiDocStub>,
    links: Vec<WikiLinkStub>,
}

#[derive(Debug, Clone)]
struct WikiDocStub {
    path: String,
    first_h1: Option<String>,
}

#[derive(Debug, Clone)]
struct WikiLinkStub {
    source: String,
    target_path: String,
    display_text: Option<String>,
    fragment: Option<LinkFragment>,
}

impl WikiGraphInputs {
    pub fn from_index(index: &WikiIndex) -> Self {
        let documents = index
            .documents()
            .iter()
            .map(WikiDocStub::from_document)
            .collect();
        let links = index
            .edges
            .iter()
            .filter_map(WikiLinkStub::from_resolved)
            .collect();
        Self { documents, links }
    }
}

impl WikiDocStub {
    fn from_document(doc: &WikiDocument) -> Self {
        let first_h1 = doc
            .headings
            .iter()
            .find(|h| h.level == 1)
            .map(|h| h.text.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            path: normalize_rel_lexical(&doc.path),
            first_h1,
        }
    }
}

impl WikiLinkStub {
    fn from_resolved(link: &ResolvedLink) -> Option<Self> {
        let target_path = link.target_path.as_deref()?;
        let source = normalize_rel_lexical(&link.occurrence.source);
        let target_path = normalize_rel_lexical(target_path);
        if source.is_empty() || target_path.is_empty() || source == target_path {
            return None;
        }
        Some(Self {
            source,
            target_path,
            display_text: link
                .occurrence
                .display_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            fragment: link.occurrence.fragment.clone(),
        })
    }
}

/// Build a unified Vault graph snapshot directly from a [`WikiIndex`].
pub fn build_vault_graph_snapshot(
    vault_root: &Path,
    index: &WikiIndex,
    options: &VaultGraphSnapshotOptions,
) -> Result<VaultGraphSnapshot, AppError> {
    let inputs = WikiGraphInputs::from_index(index);
    build_vault_graph_snapshot_from_inputs(vault_root, inputs, options)
}

/// Build a unified Vault graph snapshot from detached [`WikiGraphInputs`].
pub fn build_vault_graph_snapshot_from_inputs(
    vault_root: &Path,
    inputs: WikiGraphInputs,
    options: &VaultGraphSnapshotOptions,
) -> Result<VaultGraphSnapshot, AppError> {
    let min_co_citations = options
        .min_ghost_co_citations
        .map(|n| (n as usize).max(1))
        .unwrap_or(DEFAULT_MIN_GHOST_CO_CITATIONS);
    let max_ghost_nodes = options
        .max_ghost_nodes
        .map(|n| (n as usize).min(MAX_GHOST_NODES_CAP))
        .unwrap_or(DEFAULT_MAX_GHOST_NODES);

    // 1. Load library papers from catalog.sqlite (without creating the DB in a
    //    markdown-only vault).
    let raw_papers = if catalog_db_path(vault_root).is_file() {
        papers::list_all_unique_by_id(vault_root)?
    } else {
        Vec::new()
    };

    let mut paper_records: BTreeMap<String, PaperRecord> = BTreeMap::new();
    for mut record in raw_papers {
        let norm = normalize_rel_lexical(&record.path);
        if norm.is_empty() || !vault_root.join(&norm).is_dir() {
            continue;
        }
        record.path = norm.clone();
        paper_records.entry(norm).or_insert(record);
    }

    let mut paper_nodes: BTreeMap<String, VaultGraphPaperNode> = BTreeMap::new();
    for (paper_path, record) in &paper_records {
        let tags = record
            .tags
            .iter()
            .map(|t| t.name.trim())
            .filter(|name| !name.is_empty() && !papers::is_internal_tag_name(name))
            .map(str::to_string)
            .collect::<Vec<_>>();
        let title = if record.title.trim().is_empty() {
            stem_of(paper_path)
        } else {
            record.title.trim().to_string()
        };
        let venue = record
            .publication
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let excerpt = record
            .summary
            .as_deref()
            .or(record.abstract_text.as_deref())
            .and_then(|text| clean_excerpt(text, PAPER_EXCERPT_CHARS));
        let pdf_path = find_primary_pdf(vault_root, paper_path);

        paper_nodes.insert(
            paper_path.clone(),
            VaultGraphPaperNode {
                id: paper_path.clone(),
                path: paper_path.clone(),
                title,
                authors: record.authors.clone(),
                year: record.year,
                venue,
                citation_count: record.citation_count,
                paper_notes_count: 0,
                main_note_path: None,
                pdf_path,
                tags,
                doi: record
                    .doi
                    .as_deref()
                    .and_then(clean_doi)
                    .or_else(|| non_empty_trimmed(record.doi.as_deref())),
                arxiv_id: record
                    .arxiv_id
                    .as_deref()
                    .map(strip_arxiv_version)
                    .filter(|s| !s.is_empty()),
                excerpt,
            },
        );
    }

    // 2. Classify Markdown documents into standalone Vault notes vs
    //    paper-attached sub-notes.
    let mut note_nodes: BTreeMap<String, VaultGraphNoteNode> = BTreeMap::new();
    let mut paper_note_nodes: BTreeMap<String, VaultGraphPaperNoteNode> = BTreeMap::new();
    let mut paper_note_owner: HashMap<String, String> = HashMap::new();
    let mut edge_acc = EdgeAccumulator::default();

    for doc in &inputs.documents {
        let rel_path = Path::new(&doc.path);
        if !is_markdown(rel_path) || is_derived_paper_body(rel_path) {
            continue;
        }
        if let Some(parent_paper) = owning_paper_path(&doc.path, &paper_records) {
            let within = doc
                .path
                .strip_prefix(&format!("{parent_paper}/"))
                .unwrap_or("");
            if is_inside_paper_internal_dir(within) {
                continue;
            }
            let is_main_note = within.eq_ignore_ascii_case("NOTES.md");
            let meta =
                extract_note_metadata(vault_root, &doc.path, doc.first_h1.as_deref(), is_main_note);
            if let Some(paper_node) = paper_nodes.get_mut(&parent_paper) {
                paper_node.paper_notes_count += 1;
                if is_main_note {
                    paper_node.main_note_path = Some(doc.path.clone());
                }
            }
            paper_note_owner.insert(doc.path.clone(), parent_paper.clone());
            edge_acc.add(
                doc.path.clone(),
                parent_paper.clone(),
                VaultGraphEdgeKind::PaperNoteLink,
                None,
                None,
            );
            paper_note_nodes.insert(
                doc.path.clone(),
                VaultGraphPaperNoteNode {
                    id: doc.path.clone(),
                    path: doc.path.clone(),
                    parent_paper_id: parent_paper,
                    title: meta.title,
                    is_main_note,
                    tags: meta.tags,
                    excerpt: meta.excerpt,
                },
            );
        } else {
            let meta = extract_note_metadata(vault_root, &doc.path, doc.first_h1.as_deref(), false);
            note_nodes.insert(
                doc.path.clone(),
                VaultGraphNoteNode {
                    id: doc.path.clone(),
                    path: doc.path.clone(),
                    title: meta.title,
                    tags: meta.tags,
                    excerpt: meta.excerpt,
                },
            );
        }
    }

    // 3. Project resolved Markdown/wikilink occurrences into `wikilink` and
    //    `bridge` edges (preserving `via_paper_note` for clean fold/unfold).
    for link in &inputs.links {
        let src_kind =
            classify_link_endpoint(&link.source, &note_nodes, &paper_note_owner, &paper_records);
        let tgt_kind = classify_link_endpoint(
            &link.target_path,
            &note_nodes,
            &paper_note_owner,
            &paper_records,
        );
        let (Some(src), Some(tgt)) = (src_kind, tgt_kind) else {
            continue;
        };
        let label = format_wiki_edge_label(link);

        match (src, tgt) {
            (Endpoint::Note(s), Endpoint::Note(t)) => {
                if s != t {
                    edge_acc.add(s, t, VaultGraphEdgeKind::Wikilink, label, None);
                }
            }
            (Endpoint::Note(note_id), Endpoint::Paper(paper_id)) => {
                edge_acc.add(note_id, paper_id, VaultGraphEdgeKind::Bridge, label, None);
            }
            (
                Endpoint::Note(note_id),
                Endpoint::PaperNote {
                    note_path,
                    paper_id,
                },
            ) => {
                edge_acc.add(
                    note_id,
                    paper_id,
                    VaultGraphEdgeKind::Bridge,
                    label,
                    Some(note_path),
                );
            }
            (
                Endpoint::PaperNote {
                    note_path,
                    paper_id,
                },
                Endpoint::Note(note_id),
            ) => {
                // Canonicalize bridge direction as `note -> paper` with
                // `via_paper_note` so folded mode connects `note <-> paper` and
                // unfolded mode rewires `target` to `via_paper_note` uniformly.
                edge_acc.add(
                    note_id,
                    paper_id,
                    VaultGraphEdgeKind::Bridge,
                    label,
                    Some(note_path),
                );
            }
            (
                Endpoint::PaperNote {
                    note_path: src_pn,
                    paper_id: src_paper,
                },
                Endpoint::PaperNote {
                    note_path: tgt_pn,
                    paper_id: tgt_paper,
                },
            ) => {
                if src_paper == tgt_paper {
                    if src_pn != tgt_pn {
                        edge_acc.add(src_pn, tgt_pn, VaultGraphEdgeKind::Wikilink, label, None);
                    }
                } else {
                    edge_acc.add(
                        src_paper,
                        tgt_paper,
                        VaultGraphEdgeKind::Bridge,
                        label,
                        Some(tgt_pn),
                    );
                }
            }
            (
                Endpoint::PaperNote {
                    paper_id: src_paper,
                    ..
                },
                Endpoint::Paper(tgt_paper),
            ) => {
                // Ignore links from a paper's note to its own PDF/PAPER.md;
                // `paper_note_link` already represents that attachment.
                if src_paper != tgt_paper {
                    edge_acc.add(
                        src_paper,
                        tgt_paper,
                        VaultGraphEdgeKind::Bridge,
                        label,
                        None,
                    );
                }
            }
            (Endpoint::Paper(_), _) => {
                // Derived `PAPER.md` is excluded from `WikiIndex` sources.
            }
        }
    }

    // 4. Scan parsed `agentero-cite.json` sidecars for library-to-library
    //    citations and co-cited unimported ghost papers.
    let catalog_matcher = CatalogMatcher::new(&paper_records);
    let mut ghost_aggregator = GhostAggregator::default();

    for paper_path in paper_records.keys() {
        let sidecar_path = vault_root
            .join(paper_path)
            .join("source")
            .join(refs::SIDECAR_FILE);
        let Some(sidecar) = refs::read_sidecar(&sidecar_path) else {
            continue;
        };
        ingest_sidecar(
            paper_path,
            &sidecar,
            &paper_records,
            &catalog_matcher,
            &mut edge_acc,
            &mut ghost_aggregator,
        );
    }

    // 4b. Ingest cached reverse citations (`.agentero/citing-scan.json`) so
    //     high-frequency unimported papers citing the library also appear as
    //     ghost nodes without making network requests during snapshot build.
    let citing_cache = citing::graph_citing_cache(vault_root);
    let citing_scan_updated_at = citing_cache.generated_at;
    let citing_scan_seeds = citing_cache.seed_count as u32;
    for (cited_paper_path, entry) in citing_cache.edges {
        if !paper_records.contains_key(&cited_paper_path) {
            continue;
        }
        let year = entry
            .date
            .as_deref()
            .and_then(|d| d.get(..4))
            .and_then(|y| y.parse::<i32>().ok());
        let meta = refs::CitationMeta {
            title: entry.title.clone(),
            authors: Vec::new(),
            year,
            venue: None,
            doi: entry.doi.clone(),
            arxiv_id: entry.arxiv_id.clone(),
            url: entry.url.clone(),
        };
        if catalog_matcher
            .match_citation(&meta, &cited_paper_path)
            .is_some()
        {
            continue;
        }
        ghost_aggregator.ingest_citing(&cited_paper_path, &entry, meta);
    }

    let (ghost_nodes, total_ghost_candidates) =
        ghost_aggregator.finalize(min_co_citations, max_ghost_nodes, &mut edge_acc);

    // 5. Assemble deterministic sorted output.
    let mut nodes: Vec<VaultGraphNode> = Vec::with_capacity(
        paper_nodes.len() + note_nodes.len() + paper_note_nodes.len() + ghost_nodes.len(),
    );
    nodes.extend(paper_nodes.into_values().map(VaultGraphNode::Paper));
    nodes.extend(note_nodes.into_values().map(VaultGraphNode::Note));
    nodes.extend(
        paper_note_nodes
            .into_values()
            .map(VaultGraphNode::PaperNote),
    );
    nodes.extend(ghost_nodes.into_iter().map(VaultGraphNode::Ghost));
    nodes.sort_by(|a, b| {
        a.kind_rank()
            .cmp(&b.kind_rank())
            .then_with(|| a.id().cmp(b.id()))
    });

    let edges = edge_acc.into_sorted_edges();

    Ok(VaultGraphSnapshot {
        nodes,
        edges,
        total_ghost_candidates,
        citing_scan_updated_at,
        citing_scan_seeds,
    })
}

enum Endpoint {
    Note(String),
    Paper(String),
    PaperNote { note_path: String, paper_id: String },
}

fn classify_link_endpoint(
    rel_path: &str,
    note_nodes: &BTreeMap<String, VaultGraphNoteNode>,
    paper_note_owner: &HashMap<String, String>,
    paper_records: &BTreeMap<String, PaperRecord>,
) -> Option<Endpoint> {
    if let Some(paper_id) = paper_note_owner.get(rel_path) {
        return Some(Endpoint::PaperNote {
            note_path: rel_path.to_string(),
            paper_id: paper_id.clone(),
        });
    }
    if note_nodes.contains_key(rel_path) {
        return Some(Endpoint::Note(rel_path.to_string()));
    }
    if paper_records.contains_key(rel_path) {
        return Some(Endpoint::Paper(rel_path.to_string()));
    }
    if let Some(paper_id) = owning_paper_path(rel_path, paper_records) {
        return Some(Endpoint::Paper(paper_id));
    }
    None
}

fn owning_paper_path(
    rel_path: &str,
    paper_records: &BTreeMap<String, PaperRecord>,
) -> Option<String> {
    let mut cur = Path::new(rel_path).parent();
    while let Some(dir) = cur {
        let dir_str = dir.to_string_lossy();
        if dir_str.is_empty() {
            break;
        }
        let norm = normalize_rel_lexical(&dir_str);
        if paper_records.contains_key(&norm) {
            return Some(norm);
        }
        cur = dir.parent();
    }
    None
}

fn is_inside_paper_internal_dir(rel_within_paper: &str) -> bool {
    let Some((first_segment, _)) = rel_within_paper.split_once('/') else {
        return false;
    };
    is_paper_internal_dir(first_segment)
}

fn find_primary_pdf(vault_root: &Path, paper_path: &str) -> Option<String> {
    let dir = vault_root.join(paper_path);
    let entries = fs::read_dir(&dir).ok()?;
    let folder_name = Path::new(paper_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let preferred = format!("{folder_name}.pdf");
    let mut pdfs: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name
            .rsplit_once('.')
            .is_some_and(|(stem, ext)| !stem.is_empty() && ext.eq_ignore_ascii_case("pdf"))
        {
            pdfs.push(name);
        }
    }
    if pdfs.is_empty() {
        return None;
    }
    pdfs.sort();
    let chosen = pdfs
        .iter()
        .find(|name| name.eq_ignore_ascii_case(&preferred))
        .unwrap_or(&pdfs[0]);
    Some(normalize_rel_lexical(&format!("{paper_path}/{chosen}")))
}

fn format_wiki_edge_label(link: &WikiLinkStub) -> Option<String> {
    match &link.fragment {
        Some(LinkFragment::Annotation { id }) => match &link.display_text {
            Some(display) => Some(format!("@{id} · {display}")),
            None => Some(format!("@{id}")),
        },
        Some(LinkFragment::Heading { path }) if !path.is_empty() => link
            .display_text
            .clone()
            .or_else(|| Some(format!("#{}", path.join(" > ")))),
        _ => link.display_text.clone(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct EdgeKey {
    source: String,
    target: String,
    kind: VaultGraphEdgeKind,
    via_paper_note: Option<String>,
}

struct EdgeValue {
    label: Option<String>,
    weight: u32,
}

#[derive(Default)]
struct EdgeAccumulator {
    map: HashMap<EdgeKey, EdgeValue>,
}

impl EdgeAccumulator {
    fn add(
        &mut self,
        source: String,
        target: String,
        kind: VaultGraphEdgeKind,
        label: Option<String>,
        via_paper_note: Option<String>,
    ) {
        if source == target {
            return;
        }
        let key = EdgeKey {
            source,
            target,
            kind,
            via_paper_note,
        };
        self.map
            .entry(key)
            .and_modify(|existing| {
                existing.weight = existing.weight.saturating_add(1);
                if existing.label.is_none() && label.is_some() {
                    existing.label = label.clone();
                }
            })
            .or_insert(EdgeValue { label, weight: 1 });
    }

    fn into_sorted_edges(self) -> Vec<VaultGraphEdge> {
        let mut edges: Vec<VaultGraphEdge> = self
            .map
            .into_iter()
            .map(|(key, val)| VaultGraphEdge {
                source: key.source,
                target: key.target,
                kind: key.kind,
                label: val.label,
                via_paper_note: key.via_paper_note,
                weight: val.weight,
            })
            .collect();
        edges.sort_by(|a, b| {
            a.kind
                .cmp(&b.kind)
                .then_with(|| a.source.cmp(&b.source))
                .then_with(|| a.target.cmp(&b.target))
                .then_with(|| a.via_paper_note.cmp(&b.via_paper_note))
        });
        edges
    }
}

struct CatalogMatcher {
    by_doi: HashMap<String, String>,
    by_arxiv: HashMap<String, String>,
    by_title: HashMap<String, String>,
}

impl CatalogMatcher {
    fn new(paper_records: &BTreeMap<String, PaperRecord>) -> Self {
        let mut by_doi = HashMap::new();
        let mut by_arxiv = HashMap::new();
        let mut by_title = HashMap::new();
        for (path, record) in paper_records {
            if let Some(doi) = record.doi.as_deref().and_then(normalize_doi_key) {
                by_doi.entry(doi).or_insert_with(|| path.clone());
            }
            if let Some(arxiv) = record.arxiv_id.as_deref().and_then(normalize_arxiv_key) {
                by_arxiv.entry(arxiv).or_insert_with(|| path.clone());
            }
            let title_key = latex::title_compact_key(&record.title);
            if title_key.len() >= MIN_TITLE_MATCH_LEN {
                by_title.entry(title_key).or_insert_with(|| path.clone());
            }
        }
        Self {
            by_doi,
            by_arxiv,
            by_title,
        }
    }

    fn match_citation(&self, meta: &refs::CitationMeta, self_paper_path: &str) -> Option<&str> {
        let doi_norm = meta.doi.as_deref().and_then(normalize_doi_key);
        let candidate = doi_norm
            .as_deref()
            .and_then(|doi| self.by_doi.get(doi))
            .or_else(|| {
                doi_norm
                    .as_deref()
                    .and_then(arxiv_id_from_doi)
                    .and_then(|arxiv| self.by_arxiv.get(&arxiv))
            })
            .or_else(|| {
                meta.arxiv_id
                    .as_deref()
                    .and_then(normalize_arxiv_key)
                    .and_then(|arxiv| self.by_arxiv.get(&arxiv))
            })
            .or_else(|| {
                meta.title.as_deref().and_then(|title| {
                    let key = latex::title_compact_key(title);
                    (key.len() >= MIN_TITLE_MATCH_LEN)
                        .then(|| self.by_title.get(&key))
                        .flatten()
                })
            });
        candidate
            .map(String::as_str)
            .filter(|matched| *matched != self_paper_path)
    }
}

fn ingest_sidecar(
    citing_paper: &str,
    sidecar: &CiteSidecar,
    paper_records: &BTreeMap<String, PaperRecord>,
    catalog_matcher: &CatalogMatcher,
    edge_acc: &mut EdgeAccumulator,
    ghosts: &mut GhostAggregator,
) {
    for citation in &sidecar.citations {
        let label = non_empty_trimmed(citation.display.as_deref())
            .or_else(|| non_empty_trimmed(citation.raw_key.as_deref()));

        // Prefer a still-valid `local_match`, falling back to live catalog
        // lookup so newly imported papers immediately link up without
        // requiring a full sidecar re-parse.
        let local_target = citation
            .local_match
            .as_ref()
            .map(|m| normalize_rel_lexical(&m.paper_path))
            .filter(|p| p != citing_paper && paper_records.contains_key(p))
            .or_else(|| {
                catalog_matcher
                    .match_citation(&citation.metadata, citing_paper)
                    .map(str::to_string)
            });

        if let Some(target_paper) = local_target {
            edge_acc.add(
                citing_paper.to_string(),
                target_paper,
                VaultGraphEdgeKind::Citation,
                label,
                None,
            );
        } else {
            ghosts.ingest(citing_paper, &citation.metadata, label);
        }
    }
}

#[derive(Default)]
struct GhostCluster {
    alive: bool,
    doi: Option<String>,
    arxiv_id: Option<String>,
    title: Option<String>,
    authors: Vec<String>,
    year: Option<i32>,
    date: Option<String>,
    venue: Option<String>,
    citation_count: Option<i64>,
    url: Option<String>,
    /// Library papers that cite this ghost (`library -> ghost`).
    citing_papers: BTreeMap<String, Option<String>>,
    /// Library papers that this ghost cites (`ghost -> library`).
    cited_library_papers: BTreeMap<String, Option<String>>,
}

#[derive(Default)]
struct GhostAggregator {
    clusters: Vec<GhostCluster>,
    doi_index: HashMap<String, usize>,
    arxiv_index: HashMap<String, usize>,
    title_index: HashMap<String, usize>,
}

impl GhostAggregator {
    fn upsert_cluster(&mut self, meta: &refs::CitationMeta) -> Option<usize> {
        let clean_doi_val = meta
            .doi
            .as_deref()
            .and_then(clean_doi)
            .filter(|s| !s.is_empty());
        let doi_key = clean_doi_val.as_deref().map(|d| d.to_ascii_lowercase());

        let arxiv_val = meta
            .arxiv_id
            .as_deref()
            .map(strip_arxiv_version)
            .filter(|s| !s.is_empty())
            .or_else(|| doi_key.as_deref().and_then(arxiv_id_from_doi));
        let arxiv_key = arxiv_val.as_deref().map(|a| a.to_ascii_lowercase());

        let title_val = non_empty_trimmed(meta.title.as_deref());
        let title_key = title_val
            .as_deref()
            .map(latex::title_compact_key)
            .filter(|k| k.len() >= MIN_GHOST_TITLE_KEY_LEN);

        // Require at least one stable identity key; skip noisy titleless stubs.
        if doi_key.is_none() && arxiv_key.is_none() && title_key.is_none() {
            return None;
        }

        let mut matched: Vec<usize> = Vec::with_capacity(3);
        if let Some(k) = &doi_key {
            if let Some(&idx) = self.doi_index.get(k) {
                matched.push(idx);
            }
        }
        if let Some(k) = &arxiv_key {
            if let Some(&idx) = self.arxiv_index.get(k) {
                matched.push(idx);
            }
        }
        if let Some(k) = &title_key {
            if let Some(&idx) = self.title_index.get(k) {
                matched.push(idx);
            }
        }
        matched.sort_unstable();
        matched.dedup();

        let target_idx = if let Some(&primary) = matched.first() {
            for &other in matched.iter().skip(1) {
                self.merge_clusters(primary, other);
            }
            primary
        } else {
            let idx = self.clusters.len();
            self.clusters.push(GhostCluster {
                alive: true,
                ..Default::default()
            });
            idx
        };

        let cluster = &mut self.clusters[target_idx];
        if cluster.doi.is_none() {
            cluster.doi = clean_doi_val;
        }
        if cluster.arxiv_id.is_none() {
            cluster.arxiv_id = arxiv_val;
        }
        if let Some(new_title) = title_val {
            let replace = match &cluster.title {
                None => true,
                Some(existing) => new_title.len() > existing.len(),
            };
            if replace {
                cluster.title = Some(new_title);
            }
        }
        if meta.authors.len() > cluster.authors.len() {
            cluster.authors = meta.authors.clone();
        }
        if cluster.year.is_none() {
            cluster.year = meta.year;
        }
        if cluster.venue.is_none() {
            cluster.venue = non_empty_trimmed(meta.venue.as_deref());
        }
        if cluster.url.is_none() {
            cluster.url = non_empty_trimmed(meta.url.as_deref());
        }

        if let Some(k) = doi_key {
            self.doi_index.insert(k, target_idx);
        }
        if let Some(k) = arxiv_key {
            self.arxiv_index.insert(k, target_idx);
        }
        if let Some(k) = title_key {
            self.title_index.insert(k, target_idx);
        }
        Some(target_idx)
    }

    fn ingest(&mut self, citing_paper: &str, meta: &refs::CitationMeta, label: Option<String>) {
        let Some(target_idx) = self.upsert_cluster(meta) else {
            return;
        };
        let cluster = &mut self.clusters[target_idx];
        cluster
            .citing_papers
            .entry(citing_paper.to_string())
            .and_modify(|existing_label| {
                if existing_label.is_none() && label.is_some() {
                    *existing_label = label.clone();
                }
            })
            .or_insert(label);
    }

    fn ingest_citing(
        &mut self,
        cited_library_paper: &str,
        entry: &citing::GraphCitingEntry,
        meta: refs::CitationMeta,
    ) {
        let Some(target_idx) = self.upsert_cluster(&meta) else {
            return;
        };
        let cluster = &mut self.clusters[target_idx];
        if let Some(date) = non_empty_trimmed(entry.date.as_deref()) {
            let replace = match &cluster.date {
                None => true,
                Some(existing) => date.len() > existing.len(),
            };
            if replace {
                cluster.date = Some(date);
            }
        }
        let count = i64::from(entry.citation_count);
        cluster.citation_count = Some(cluster.citation_count.map_or(count, |prev| prev.max(count)));
        cluster
            .cited_library_papers
            .entry(cited_library_paper.to_string())
            .or_insert(None);
    }

    fn merge_clusters(&mut self, into: usize, from: usize) {
        if into == from || !self.clusters[from].alive {
            return;
        }
        let absorbed = std::mem::take(&mut self.clusters[from]);
        let dst = &mut self.clusters[into];
        if dst.doi.is_none() {
            dst.doi = absorbed.doi;
        }
        if dst.arxiv_id.is_none() {
            dst.arxiv_id = absorbed.arxiv_id;
        }
        if let Some(other_title) = absorbed.title {
            let replace = match &dst.title {
                None => true,
                Some(existing) => other_title.len() > existing.len(),
            };
            if replace {
                dst.title = Some(other_title);
            }
        }
        if absorbed.authors.len() > dst.authors.len() {
            dst.authors = absorbed.authors;
        }
        if dst.year.is_none() {
            dst.year = absorbed.year;
        }
        if let Some(other_date) = absorbed.date {
            let replace = match &dst.date {
                None => true,
                Some(existing) => other_date.len() > existing.len(),
            };
            if replace {
                dst.date = Some(other_date);
            }
        }
        if dst.venue.is_none() {
            dst.venue = absorbed.venue;
        }
        dst.citation_count = match (dst.citation_count, absorbed.citation_count) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        if dst.url.is_none() {
            dst.url = absorbed.url;
        }
        for (paper, label) in absorbed.citing_papers {
            dst.citing_papers
                .entry(paper)
                .and_modify(|existing| {
                    if existing.is_none() && label.is_some() {
                        *existing = label.clone();
                    }
                })
                .or_insert(label);
        }
        for (paper, label) in absorbed.cited_library_papers {
            dst.cited_library_papers
                .entry(paper)
                .and_modify(|existing| {
                    if existing.is_none() && label.is_some() {
                        *existing = label.clone();
                    }
                })
                .or_insert(label);
        }

        for idx in self.doi_index.values_mut() {
            if *idx == from {
                *idx = into;
            }
        }
        for idx in self.arxiv_index.values_mut() {
            if *idx == from {
                *idx = into;
            }
        }
        for idx in self.title_index.values_mut() {
            if *idx == from {
                *idx = into;
            }
        }
    }

    fn finalize(
        self,
        min_co_citations: usize,
        max_ghost_nodes: usize,
        edge_acc: &mut EdgeAccumulator,
    ) -> (Vec<VaultGraphGhostNode>, u32) {
        struct FinalCandidate {
            node: VaultGraphGhostNode,
            ref_edges: BTreeMap<String, Option<String>>,
            citing_edges: BTreeMap<String, Option<String>>,
            ref_ok: bool,
            citing_ok: bool,
        }

        let candidates: Vec<FinalCandidate> = self
            .clusters
            .into_iter()
            .filter_map(|c| {
                if !c.alive {
                    return None;
                }
                let ref_ok = c.citing_papers.len() >= min_co_citations;
                let citing_ok = c.cited_library_papers.len() >= min_co_citations;
                if !ref_ok && !citing_ok {
                    return None;
                }
                let id = ghost_stable_id(&c)?;
                let identifier = c
                    .doi
                    .clone()
                    .or_else(|| c.arxiv_id.as_ref().map(|a| format!("arXiv:{a}")))
                    .or_else(|| c.url.clone())
                    .or_else(|| c.title.clone())?;
                let title = c.title.clone().unwrap_or_else(|| identifier.clone());
                let direction = match (ref_ok, citing_ok) {
                    (true, true) => VaultGraphGhostDirection::Both,
                    (true, false) => VaultGraphGhostDirection::Referenced,
                    (false, true) => VaultGraphGhostDirection::Citing,
                    (false, false) => unreachable!(),
                };
                let ref_edges = if ref_ok {
                    c.citing_papers
                } else {
                    BTreeMap::new()
                };
                let citing_edges = if citing_ok {
                    c.cited_library_papers
                } else {
                    BTreeMap::new()
                };
                let co_cited_by = ref_edges.keys().cloned().collect::<Vec<_>>();
                let cites_library = citing_edges.keys().cloned().collect::<Vec<_>>();
                let node = VaultGraphGhostNode {
                    id,
                    title,
                    authors: c.authors,
                    year: c.year,
                    date: c.date,
                    venue: c.venue,
                    citation_count: c.citation_count,
                    doi: c.doi,
                    arxiv_id: c.arxiv_id,
                    url: c.url,
                    identifier,
                    direction,
                    co_cited_by,
                    cites_library,
                };
                Some(FinalCandidate {
                    node,
                    ref_edges,
                    citing_edges,
                    ref_ok,
                    citing_ok,
                })
            })
            .collect();

        let total_candidates = candidates.len() as u32;

        // Cap each direction independently so classic co-cited references never
        // crowd out recent unimported papers citing the library.
        let mut ref_order: Vec<usize> = candidates
            .iter()
            .enumerate()
            .filter_map(|(idx, c)| c.ref_ok.then_some(idx))
            .collect();
        ref_order.sort_by(|&a, &b| {
            let ca = &candidates[a].node;
            let cb = &candidates[b].node;
            cb.co_cited_by
                .len()
                .cmp(&ca.co_cited_by.len())
                .then_with(|| cb.year.unwrap_or(0).cmp(&ca.year.unwrap_or(0)))
                .then_with(|| ca.id.cmp(&cb.id))
        });
        ref_order.truncate(max_ghost_nodes);

        let mut citing_order: Vec<usize> = candidates
            .iter()
            .enumerate()
            .filter_map(|(idx, c)| c.citing_ok.then_some(idx))
            .collect();
        citing_order.sort_by(|&a, &b| {
            let ca = &candidates[a].node;
            let cb = &candidates[b].node;
            cb.cites_library
                .len()
                .cmp(&ca.cites_library.len())
                .then_with(|| {
                    cb.date
                        .as_deref()
                        .unwrap_or("")
                        .cmp(ca.date.as_deref().unwrap_or(""))
                })
                .then_with(|| cb.year.unwrap_or(0).cmp(&ca.year.unwrap_or(0)))
                .then_with(|| {
                    cb.citation_count
                        .unwrap_or(0)
                        .cmp(&ca.citation_count.unwrap_or(0))
                })
                .then_with(|| ca.id.cmp(&cb.id))
        });
        citing_order.truncate(max_ghost_nodes);

        let mut keep = HashSet::with_capacity(ref_order.len() + citing_order.len());
        keep.extend(ref_order);
        keep.extend(citing_order);

        let mut nodes = Vec::with_capacity(keep.len());
        for (idx, candidate) in candidates.into_iter().enumerate() {
            if !keep.contains(&idx) {
                continue;
            }
            for (citing_paper, label) in candidate.ref_edges {
                edge_acc.add(
                    citing_paper,
                    candidate.node.id.clone(),
                    VaultGraphEdgeKind::Citation,
                    label,
                    None,
                );
            }
            for (cited_paper, label) in candidate.citing_edges {
                edge_acc.add(
                    candidate.node.id.clone(),
                    cited_paper,
                    VaultGraphEdgeKind::Citation,
                    label,
                    None,
                );
            }
            nodes.push(candidate.node);
        }

        (nodes, total_candidates)
    }
}

fn ghost_stable_id(cluster: &GhostCluster) -> Option<String> {
    if let Some(doi) = &cluster.doi {
        return Some(format!("ghost:doi:{}", doi.to_ascii_lowercase()));
    }
    if let Some(arxiv) = &cluster.arxiv_id {
        return Some(format!("ghost:arxiv:{}", arxiv.to_ascii_lowercase()));
    }
    if let Some(title) = &cluster.title {
        let key = latex::title_compact_key(title);
        if key.len() >= MIN_GHOST_TITLE_KEY_LEN {
            return Some(format!("ghost:title:{key}"));
        }
    }
    None
}

fn normalize_doi_key(raw: &str) -> Option<String> {
    clean_doi(raw)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
}

fn normalize_arxiv_key(raw: &str) -> Option<String> {
    let stripped = strip_arxiv_version(raw);
    (!stripped.is_empty()).then(|| stripped.to_ascii_lowercase())
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

struct NoteMeta {
    title: String,
    tags: Vec<String>,
    excerpt: Option<String>,
}

fn extract_note_metadata(
    vault_root: &Path,
    rel_path: &str,
    first_h1: Option<&str>,
    is_main_paper_note: bool,
) -> NoteMeta {
    let head = read_file_head(&vault_root.join(rel_path), NOTE_HEAD_READ_BYTES).unwrap_or_default();
    let (frontmatter, body) = split_off_frontmatter(&head);
    let (fm_title, fm_tags) = parse_frontmatter_title_and_tags(&frontmatter);

    let fallback_title = if is_main_paper_note {
        "NOTES.md".to_string()
    } else {
        stem_of(rel_path)
    };
    let title = fm_title
        .or_else(|| {
            first_h1
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .unwrap_or(fallback_title);

    let mut tags = Vec::new();
    let mut seen_tags = HashSet::new();
    for tag in fm_tags.into_iter().chain(extract_inline_tags(&body)) {
        if tags.len() >= MAX_NOTE_TAGS {
            break;
        }
        let clean = tag.trim().trim_start_matches('#').trim();
        if clean.is_empty() {
            continue;
        }
        if seen_tags.insert(clean.to_lowercase()) {
            tags.push(clean.to_string());
        }
    }

    let excerpt = extract_markdown_excerpt(&body, NOTE_EXCERPT_CHARS);

    NoteMeta {
        title,
        tags,
        excerpt,
    }
}

fn read_file_head(path: &Path, max_bytes: usize) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut buf = vec![0u8; max_bytes];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    match std::str::from_utf8(&buf) {
        Ok(s) => Some(s.to_string()),
        Err(err) if err.error_len().is_none() => {
            buf.truncate(err.valid_up_to());
            std::str::from_utf8(&buf).ok().map(str::to_string)
        }
        Err(_) => None,
    }
}

fn parse_frontmatter_title_and_tags(frontmatter: &str) -> (Option<String>, Vec<String>) {
    if frontmatter.is_empty() {
        return (None, Vec::new());
    }
    let mut title = None;
    let mut tags = Vec::new();
    let lines: Vec<&str> = frontmatter.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.trim() == "---" || line.starts_with(char::is_whitespace) {
            i += 1;
            continue;
        }
        if title.is_none() {
            if let Some(rest) = line.strip_prefix("title:") {
                if let Some(val) = unquote_yaml_scalar(rest) {
                    title = Some(val);
                }
                i += 1;
                continue;
            }
        }
        let tag_rest = line
            .strip_prefix("tags:")
            .or_else(|| line.strip_prefix("tag:"));
        if let Some(rest) = tag_rest {
            let trimmed = rest.trim();
            if trimmed.starts_with('[') && trimmed.ends_with(']') {
                for item in trimmed[1..trimmed.len() - 1].split(',') {
                    if let Some(val) = unquote_yaml_scalar(item) {
                        tags.push(val);
                    }
                }
            } else if !trimmed.is_empty() {
                for item in trimmed.split(',') {
                    if let Some(val) = unquote_yaml_scalar(item) {
                        tags.push(val);
                    }
                }
            } else {
                let mut j = i + 1;
                while j < lines.len() {
                    let sub = lines[j];
                    if !sub.starts_with(char::is_whitespace) {
                        break;
                    }
                    let sub_trimmed = sub.trim_start();
                    if let Some(item) = sub_trimmed.strip_prefix("- ") {
                        if let Some(val) = unquote_yaml_scalar(item) {
                            tags.push(val);
                        }
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    (title, tags)
}

fn unquote_yaml_scalar(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let unquoted = if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        serde_json::from_str::<String>(s).unwrap_or_else(|_| s[1..s.len() - 1].to_string())
    } else if s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2 {
        s[1..s.len() - 1].replace("''", "'")
    } else {
        s.to_string()
    };
    let trimmed = unquoted.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn extract_inline_tags(body: &str) -> Vec<String> {
    let mut tags = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.starts_with('#') && trimmed.trim_start_matches('#').starts_with(' ')
        {
            continue;
        }
        let mut in_code = false;
        let mut in_wikilink = false;
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        let mut idx = 0;
        while idx < chars.len() {
            let (byte_pos, ch) = chars[idx];
            if ch == '`' {
                in_code = !in_code;
                idx += 1;
                continue;
            }
            if !in_code {
                if ch == '[' && idx + 1 < chars.len() && chars[idx + 1].1 == '[' {
                    in_wikilink = true;
                    idx += 2;
                    continue;
                }
                if in_wikilink && ch == ']' && idx + 1 < chars.len() && chars[idx + 1].1 == ']' {
                    in_wikilink = false;
                    idx += 2;
                    continue;
                }
                if !in_wikilink && ch == '#' {
                    let prev_ok = idx == 0
                        || chars[idx - 1].1.is_whitespace()
                        || matches!(chars[idx - 1].1, '(' | '[' | ',' | ';' | '，' | '、');
                    if prev_ok && idx + 1 < chars.len() && chars[idx + 1].1.is_alphabetic() {
                        let start = byte_pos + ch.len_utf8();
                        let mut end_idx = idx + 1;
                        while end_idx < chars.len() {
                            let c = chars[end_idx].1;
                            if c.is_alphanumeric() || matches!(c, '_' | '-' | '/') {
                                end_idx += 1;
                            } else {
                                break;
                            }
                        }
                        let end = if end_idx < chars.len() {
                            chars[end_idx].0
                        } else {
                            line.len()
                        };
                        let candidate = line[start..end].trim_end_matches('/');
                        if !candidate.is_empty() {
                            tags.push(candidate.to_string());
                        }
                        idx = end_idx;
                        continue;
                    }
                }
            }
            idx += 1;
        }
    }
    tags
}

fn extract_markdown_excerpt(body: &str, max_chars: usize) -> Option<String> {
    let mut in_fence = false;
    let mut paragraph_lines: Vec<&str> = Vec::new();

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            if !paragraph_lines.is_empty() {
                break;
            }
            continue;
        }
        if in_fence {
            continue;
        }
        if trimmed.is_empty() {
            if !paragraph_lines.is_empty() {
                break;
            }
            continue;
        }
        if trimmed.starts_with('#')
            || trimmed == "---"
            || trimmed == "***"
            || trimmed == "___"
            || trimmed.starts_with("<!--")
            || trimmed.starts_with("![[")
            || trimmed.starts_with("![")
        {
            if !paragraph_lines.is_empty() {
                break;
            }
            continue;
        }
        let cleaned_line = trimmed
            .trim_start_matches("> ")
            .trim_start_matches("- ")
            .trim_start_matches("* ");
        if cleaned_line.is_empty() {
            continue;
        }
        paragraph_lines.push(cleaned_line);
        if paragraph_lines.len() >= 3 {
            break;
        }
    }

    if paragraph_lines.is_empty() {
        return None;
    }
    let joined = paragraph_lines.join(" ");
    let stripped = strip_lightweight_markdown(&joined);
    clean_excerpt(&stripped, max_chars)
}

fn strip_lightweight_markdown(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("[[") {
            if let Some(close) = after.find("]]") {
                let inner = &after[..close];
                let display = inner
                    .split_once('|')
                    .map(|(_, alias)| alias)
                    .unwrap_or(inner);
                out.push_str(display.trim());
                rest = &after[close + 2..];
                continue;
            }
        }
        if let Some(after) = rest.strip_prefix('[') {
            if let Some(close_bracket) = after.find("](") {
                let tail = &after[close_bracket + 2..];
                if let Some(close_paren) = tail.find(')') {
                    out.push_str(&after[..close_bracket]);
                    rest = &tail[close_paren + 1..];
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        if !matches!(ch, '*' | '`' | '~') {
            out.push(ch);
        }
        rest = &rest[ch.len_utf8()..];
    }
    out
}

fn clean_excerpt(raw: &str, max_chars: usize) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= max_chars {
        return Some(collapsed);
    }
    let truncated: String = collapsed
        .chars()
        .take(max_chars.saturating_sub(1))
        .collect();
    Some(format!("{}…", truncated.trim_end()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::analyze::refs::{Citation, CitationMeta, CiteSource, LocalMatch};
    use crate::features::paper::catalog::papers::{PaperKind, PaperTag};
    use tempfile::tempdir;

    fn write_file(root: &Path, rel: &str, content: &str) {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(full, content).unwrap();
    }

    struct SeedPaper<'a> {
        path: &'a str,
        id: &'a str,
        title: &'a str,
        year: Option<i32>,
        doi: Option<&'a str>,
        arxiv_id: Option<&'a str>,
        tags: &'a [&'a str],
    }

    fn seed_paper(vault: &Path, spec: SeedPaper<'_>) {
        fs::create_dir_all(vault.join(spec.path)).unwrap();
        let mut rec =
            PaperRecord::local_pdf(spec.id.to_string(), spec.title.to_string()).at_path(spec.path);
        rec.paper_type = if spec.arxiv_id.is_some() {
            PaperKind::Arxiv
        } else if spec.doi.is_some() {
            PaperKind::Doi
        } else {
            PaperKind::Pdf
        };
        rec.year = spec.year;
        rec.doi = spec.doi.map(str::to_string);
        rec.arxiv_id = spec.arxiv_id.map(str::to_string);
        rec.authors = vec!["Alice Researcher".into(), "Bob Scientist".into()];
        rec.publication = Some("NeurIPS".into());
        rec.citation_count = Some(420);
        rec.tags = spec.tags.iter().map(|t| PaperTag::new(*t)).collect();
        papers::upsert_paper(vault, &rec).unwrap();
    }

    fn write_sidecar(vault: &Path, paper_path: &str, citations: Vec<Citation>) {
        let sidecar = CiteSidecar {
            schema_version: refs::SCHEMA_VERSION,
            source: CiteSource {
                mode: "s2".into(),
                generated_at: "2026-01-01T00:00:00.000Z".into(),
                fingerprint: "test".into(),
            },
            citations,
            messages: Vec::new(),
        };
        let path = vault
            .join(paper_path)
            .join("source")
            .join(refs::SIDECAR_FILE);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_string_pretty(&sidecar).unwrap()).unwrap();
    }

    fn make_citation(
        id: &str,
        display: Option<&str>,
        meta: CitationMeta,
        local_match: Option<&str>,
    ) -> Citation {
        Citation {
            id: id.into(),
            raw_key: Some(id.into()),
            display: display.map(str::to_string),
            raw: None,
            metadata: meta,
            local_match: local_match.map(|p| LocalMatch {
                paper_path: p.into(),
                match_by: "doi".into(),
            }),
            source: "s2".into(),
            status: "resolved".into(),
        }
    }

    #[test]
    fn builds_note_wikilinks_with_tags_and_excerpts() {
        let dir = tempdir().unwrap();
        write_file(
            dir.path(),
            "Notes/Survey.md",
            "---\ntitle: Attention Survey\ntags: [survey, attention]\n---\n\nA concise overview of [[Roofline|HBM Roofline]] and [KV Note](KV.md) with #systems.\n",
        );
        write_file(
            dir.path(),
            "Notes/Roofline.md",
            "# GPU Roofline\n\nMemory bandwidth analysis.\n",
        );
        write_file(dir.path(), "Notes/KV.md", "KV cache measurements.\n");

        let mut index = WikiIndex::default();
        index.rebuild(dir.path().to_str().unwrap()).unwrap();

        let snapshot =
            build_vault_graph_snapshot(dir.path(), &index, &VaultGraphSnapshotOptions::default())
                .unwrap();

        let notes: Vec<&VaultGraphNoteNode> = snapshot
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::Note(note) => Some(note),
                _ => None,
            })
            .collect();
        assert_eq!(notes.len(), 3);

        let survey = notes.iter().find(|n| n.id == "Notes/Survey.md").unwrap();
        assert_eq!(survey.title, "Attention Survey");
        assert_eq!(survey.tags, vec!["survey", "attention", "systems"]);
        assert!(survey.excerpt.as_deref().unwrap().contains("HBM Roofline"));

        let roofline = notes.iter().find(|n| n.id == "Notes/Roofline.md").unwrap();
        assert_eq!(roofline.title, "GPU Roofline");

        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Wikilink
                && e.source == "Notes/Survey.md"
                && e.target == "Notes/Roofline.md"
                && e.label.as_deref() == Some("HBM Roofline")
        }));
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Wikilink
                && e.source == "Notes/Survey.md"
                && e.target == "Notes/KV.md"
        }));
    }

    #[test]
    fn builds_paper_local_citations_including_live_catalog_fallback() {
        let dir = tempdir().unwrap();
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/transformer",
                id: "1706.03762",
                title: "Attention Is All You Need",
                year: Some(2017),
                doi: Some("10.5555/3295222"),
                arxiv_id: Some("1706.03762"),
                tags: &["foundation", "@zotero:internal"],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/flash1",
                id: "2205.14135",
                title:
                    "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness",
                year: Some(2022),
                doi: None,
                arxiv_id: Some("2205.14135"),
                tags: &["kernel"],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/flash2",
                id: "2307.08691",
                title: "FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning",
                year: Some(2023),
                doi: None,
                arxiv_id: Some("2307.08691"),
                tags: &["kernel"],
            },
        );
        write_file(dir.path(), "papers/flash2/flash2.pdf", "%PDF-1.4");

        // flash1 cites transformer via persisted `local_match`.
        write_sidecar(
            dir.path(),
            "papers/flash1",
            vec![make_citation(
                "vaswani",
                Some("[1]"),
                CitationMeta {
                    title: Some("Attention Is All You Need".into()),
                    arxiv_id: Some("1706.03762".into()),
                    ..Default::default()
                },
                Some("papers/transformer"),
            )],
        );

        // flash2 cites flash1 WITHOUT `local_match` (simulating flash1 imported
        // after flash2's sidecar was parsed) -> live catalog fallback matches!
        // Also has a stale `local_match` to a deleted paper -> ignored.
        write_sidecar(
            dir.path(),
            "papers/flash2",
            vec![
                make_citation(
                    "dao2022",
                    Some("[2]"),
                    CitationMeta {
                        title: Some("FlashAttention".into()),
                        arxiv_id: Some("2205.14135v2".into()),
                        ..Default::default()
                    },
                    None,
                ),
                make_citation(
                    "deleted",
                    Some("[9]"),
                    CitationMeta {
                        title: Some("A Removed Paper Title For Testing".into()),
                        ..Default::default()
                    },
                    Some("papers/removed"),
                ),
            ],
        );

        let mut index = WikiIndex::default();
        index.rebuild(dir.path().to_str().unwrap()).unwrap();

        let snapshot =
            build_vault_graph_snapshot(dir.path(), &index, &VaultGraphSnapshotOptions::default())
                .unwrap();

        let transformer = snapshot
            .nodes
            .iter()
            .find_map(|n| match n {
                VaultGraphNode::Paper(p) if p.id == "papers/transformer" => Some(p),
                _ => None,
            })
            .unwrap();
        // Internal `@zotero:` tag must be filtered out.
        assert_eq!(transformer.tags, vec!["foundation"]);

        let flash2 = snapshot
            .nodes
            .iter()
            .find_map(|n| match n {
                VaultGraphNode::Paper(p) if p.id == "papers/flash2" => Some(p),
                _ => None,
            })
            .unwrap();
        assert_eq!(flash2.pdf_path.as_deref(), Some("papers/flash2/flash2.pdf"));

        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Citation
                && e.source == "papers/flash1"
                && e.target == "papers/transformer"
                && e.label.as_deref() == Some("[1]")
        }));
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Citation
                && e.source == "papers/flash2"
                && e.target == "papers/flash1"
                && e.label.as_deref() == Some("[2]")
        }));
        assert!(!snapshot.edges.iter().any(|e| e.target == "papers/removed"));
    }

    #[test]
    fn aggregates_cocited_ghost_papers_with_dedup_threshold_and_cap() {
        let dir = tempdir().unwrap();
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p1",
                id: "p1",
                title: "Paper One",
                year: Some(2022),
                doi: None,
                arxiv_id: None,
                tags: &[],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p2",
                id: "p2",
                title: "Paper Two",
                year: Some(2023),
                doi: None,
                arxiv_id: None,
                tags: &[],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p3",
                id: "p3",
                title: "Paper Three",
                year: Some(2024),
                doi: None,
                arxiv_id: None,
                tags: &[],
            },
        );

        // Ghost A ("Online normalizer calculation for softmax") cited by all 3
        // papers with mixed identifiers:
        //   p1: only title
        //   p2: arXiv v1 + title
        //   p3: DOI + arXiv v2 (no title) -> merges transitively with p1 & p2!
        // Ghost B cited by 2 papers (title only).
        // Ghost C cited by only 1 paper (below threshold -> excluded).
        write_sidecar(
            dir.path(),
            "papers/p1",
            vec![
                make_citation(
                    "milakov_title",
                    Some("[19]"),
                    CitationMeta {
                        title: Some("Online normalizer calculation for softmax".into()),
                        authors: vec!["Maxim Milakov".into()],
                        year: Some(2018),
                        ..Default::default()
                    },
                    None,
                ),
                make_citation(
                    "rabe",
                    Some("[23]"),
                    CitationMeta {
                        title: Some("Self-attention Does Not Need O(n^2) Memory".into()),
                        year: Some(2021),
                        ..Default::default()
                    },
                    None,
                ),
                make_citation(
                    "single",
                    Some("[99]"),
                    CitationMeta {
                        title: Some("Only Cited Once Should Not Appear".into()),
                        doi: Some("10.1000/single".into()),
                        year: Some(2020),
                        ..Default::default()
                    },
                    None,
                ),
            ],
        );
        write_sidecar(
            dir.path(),
            "papers/p2",
            vec![
                make_citation(
                    "milakov_arxiv",
                    Some("[14]"),
                    CitationMeta {
                        title: Some("Online normalizer calculation for softmax".into()),
                        arxiv_id: Some("1805.02867v1".into()),
                        authors: vec!["Maxim Milakov".into(), "Natalia Gimelshein".into()],
                        year: Some(2018),
                        venue: Some("arXiv".into()),
                        ..Default::default()
                    },
                    None,
                ),
                make_citation(
                    "rabe_dup",
                    Some("[8]"),
                    CitationMeta {
                        title: Some("Self-attention Does Not Need O(n^2) Memory!".into()),
                        arxiv_id: Some("2112.05682".into()),
                        year: Some(2021),
                        ..Default::default()
                    },
                    None,
                ),
            ],
        );
        write_sidecar(
            dir.path(),
            "papers/p3",
            vec![make_citation(
                "milakov_doi",
                Some("[11]"),
                CitationMeta {
                    doi: Some("https://doi.org/10.48550/arXiv.1805.02867".into()),
                    arxiv_id: Some("arXiv:1805.02867v3".into()),
                    ..Default::default()
                },
                None,
            )],
        );

        let mut index = WikiIndex::default();
        index.rebuild(dir.path().to_str().unwrap()).unwrap();

        // First: default options (threshold 2, cap 80) -> both Ghost A and Ghost B.
        let full =
            build_vault_graph_snapshot(dir.path(), &index, &VaultGraphSnapshotOptions::default())
                .unwrap();
        assert_eq!(full.total_ghost_candidates, 2);

        let ghosts: Vec<&VaultGraphGhostNode> = full
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::Ghost(g) => Some(g),
                _ => None,
            })
            .collect();
        assert_eq!(ghosts.len(), 2);

        let milakov = ghosts
            .iter()
            .find(|g| g.title == "Online normalizer calculation for softmax")
            .expect("merged milakov ghost");
        assert_eq!(
            milakov.co_cited_by,
            vec!["papers/p1", "papers/p2", "papers/p3"]
        );
        assert_eq!(milakov.id, "ghost:doi:10.48550/arxiv.1805.02867");
        assert_eq!(milakov.identifier, "10.48550/arXiv.1805.02867");
        assert_eq!(milakov.authors.len(), 2);

        // Citation edges connect all 3 citing papers to the merged ghost ID.
        let milakov_edges: Vec<&VaultGraphEdge> = full
            .edges
            .iter()
            .filter(|e| e.kind == VaultGraphEdgeKind::Citation && e.target == milakov.id)
            .collect();
        assert_eq!(milakov_edges.len(), 3);

        // Cap test: max_ghost_nodes = 1 keeps only the higher co-cited ghost (milakov).
        let capped = build_vault_graph_snapshot(
            dir.path(),
            &index,
            &VaultGraphSnapshotOptions {
                min_ghost_co_citations: Some(2),
                max_ghost_nodes: Some(1),
            },
        )
        .unwrap();
        assert_eq!(capped.total_ghost_candidates, 2);
        let capped_ghosts: Vec<&VaultGraphGhostNode> = capped
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::Ghost(g) => Some(g),
                _ => None,
            })
            .collect();
        assert_eq!(capped_ghosts.len(), 1);
        assert_eq!(capped_ghosts[0].id, milakov.id);
    }

    #[test]
    fn tracks_paper_notes_and_bridge_folding_metadata() {
        let dir = tempdir().unwrap();
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/flash2",
                id: "2307.08691",
                title: "FlashAttention-2",
                year: Some(2023),
                doi: None,
                arxiv_id: Some("2307.08691"),
                tags: &[],
            },
        );
        write_file(dir.path(), "papers/flash2/flash2.pdf", "%PDF-1.4");
        write_file(
            dir.path(),
            "papers/flash2/NOTES.md",
            "# FlashAttention-2 Reading Notes\n\nSee [[Notes/Roofline]] and [[papers/flash2/flash2.pdf]] and [[papers/flash2/repro]].\n",
        );
        write_file(
            dir.path(),
            "papers/flash2/repro.md",
            "# Triton Repro\n\nKernel benchmark notes.\n",
        );
        // Derived body & internal dirs must not appear as paper_note nodes.
        write_file(dir.path(), "papers/flash2/PAPER.md", "# Derived body\n");
        write_file(
            dir.path(),
            "papers/flash2/source/README.md",
            "# Extracted LaTeX readme\n",
        );
        write_file(
            dir.path(),
            "Notes/Survey.md",
            "# Survey\n\nLinks to [[papers/flash2/NOTES@ann_1|Warp split]] and [[papers/flash2/flash2.pdf@ann_2]].\n",
        );
        write_file(
            dir.path(),
            "Notes/Roofline.md",
            "# Roofline\n\nLinked back from paper notes.\n",
        );

        let mut index = WikiIndex::default();
        index.rebuild(dir.path().to_str().unwrap()).unwrap();

        let snapshot =
            build_vault_graph_snapshot(dir.path(), &index, &VaultGraphSnapshotOptions::default())
                .unwrap();

        // Paper reports 2 sub-notes (NOTES.md + repro.md), excluding PAPER.md and source/README.md.
        let paper = snapshot
            .nodes
            .iter()
            .find_map(|n| match n {
                VaultGraphNode::Paper(p) if p.id == "papers/flash2" => Some(p),
                _ => None,
            })
            .unwrap();
        assert_eq!(paper.paper_notes_count, 2);
        assert_eq!(
            paper.main_note_path.as_deref(),
            Some("papers/flash2/NOTES.md")
        );

        let paper_notes: Vec<&VaultGraphPaperNoteNode> = snapshot
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::PaperNote(pn) => Some(pn),
                _ => None,
            })
            .collect();
        assert_eq!(paper_notes.len(), 2);
        assert!(paper_notes
            .iter()
            .any(|pn| pn.id == "papers/flash2/NOTES.md" && pn.is_main_note));
        assert!(paper_notes
            .iter()
            .any(|pn| pn.id == "papers/flash2/repro.md" && !pn.is_main_note));

        // Each paper note has a `paper_note_link` to parent paper.
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::PaperNoteLink
                && e.source == "papers/flash2/NOTES.md"
                && e.target == "papers/flash2"
        }));
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::PaperNoteLink
                && e.source == "papers/flash2/repro.md"
                && e.target == "papers/flash2"
        }));

        // Bridge via paper sub-note preserves `via_paper_note` and annotation label.
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Bridge
                && e.source == "Notes/Survey.md"
                && e.target == "papers/flash2"
                && e.via_paper_note.as_deref() == Some("papers/flash2/NOTES.md")
                && e.label.as_deref() == Some("@ann_1 · Warp split")
        }));

        // Direct bridge to paper PDF has `via_paper_note: None`.
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Bridge
                && e.source == "Notes/Survey.md"
                && e.target == "papers/flash2"
                && e.via_paper_note.is_none()
                && e.label.as_deref() == Some("@ann_2")
        }));

        // Outgoing link from paper NOTES.md -> Vault note canonicalizes as
        // `bridge` (`Notes/Roofline.md -> papers/flash2`, `via_paper_note: NOTES.md`).
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Bridge
                && e.source == "Notes/Roofline.md"
                && e.target == "papers/flash2"
                && e.via_paper_note.as_deref() == Some("papers/flash2/NOTES.md")
        }));

        // Link between two sub-notes of the same paper is a `wikilink`.
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Wikilink
                && e.source == "papers/flash2/NOTES.md"
                && e.target == "papers/flash2/repro.md"
        }));

        // No self-bridge from paper to itself.
        assert!(!snapshot
            .edges
            .iter()
            .any(|e| e.source == "papers/flash2" && e.target == "papers/flash2"));
    }

    #[test]
    fn builds_citing_and_bidirectional_ghosts_from_citing_cache() {
        let dir = tempdir().unwrap();
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p1",
                id: "2301.00001",
                title: "Base Method One",
                year: Some(2023),
                doi: Some("10.1000/base1"),
                arxiv_id: Some("2301.00001"),
                tags: &[],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p2",
                id: "2302.00002",
                title: "Base Method Two",
                year: Some(2023),
                doi: Some("10.1000/base2"),
                arxiv_id: Some("2302.00002"),
                tags: &[],
            },
        );
        seed_paper(
            dir.path(),
            SeedPaper {
                path: "papers/p3",
                id: "2401.00003",
                title: "Imported Followup Paper",
                year: Some(2024),
                doi: None,
                arxiv_id: Some("2401.00003"),
                tags: &[],
            },
        );

        // Sidecars make `shared-ref` a referenced ghost AND `both-ghost` co-cited by p1 & p2.
        let shared_ref_meta = CitationMeta {
            title: Some("Shared Classic Reference".into()),
            doi: Some("10.1000/classic-ref".into()),
            year: Some(2019),
            ..Default::default()
        };
        let both_meta = CitationMeta {
            title: Some("Mutual Survey Paper".into()),
            arxiv_id: Some("2405.12345".into()),
            year: Some(2024),
            ..Default::default()
        };
        write_sidecar(
            dir.path(),
            "papers/p1",
            vec![
                make_citation("r1", Some("[1]"), shared_ref_meta.clone(), None),
                make_citation("b1", Some("[2]"), both_meta.clone(), None),
            ],
        );
        write_sidecar(
            dir.path(),
            "papers/p2",
            vec![
                make_citation("r2", Some("[1]"), shared_ref_meta, None),
                make_citation("b2", Some("[2]"), both_meta, None),
            ],
        );

        // `.agentero/citing-scan.json` includes:
        // - `new-citer` citing p1 and p2 (qualifies as Citing ghost)
        // - `both-ghost` citing p1 and p2 (merges with referenced ghost -> Both)
        // - `p3` matched via arXiv DataCite DOI (must be skipped as already in library)
        // - `single-citer` citing only p1 (below threshold 2)
        write_file(
            dir.path(),
            ".agentero/citing-scan.json",
            r#"{
              "schemaVersion": 1,
              "generatedAt": "2026-12-01T00:00:00Z",
              "seeds": {
                "papers/p1": {
                  "s2Id": "s2-p1",
                  "citationCount": 10,
                  "fetchedAt": "2026-12-01T00:00:00Z",
                  "citing": [
                    {"s2Id":"c-new","title":"Newer Follow-up Study","date":"2026-08-15","arxivId":"2608.00010","citationCount":4},
                    {"s2Id":"c-both","title":"Mutual Survey Paper","date":"2025-03-01","doi":"10.48550/arXiv.2405.12345","citationCount":42},
                    {"s2Id":"c-p3","title":"Imported Followup Paper","date":"2024-01-20","doi":"10.48550/arXiv.2401.00003","citationCount":7},
                    {"s2Id":"c-one","title":"Single Citer Paper","date":"2026-09-01","doi":"10.1000/single-citer","citationCount":1}
                  ]
                },
                "papers/p2": {
                  "s2Id": "s2-p2",
                  "citationCount": 8,
                  "fetchedAt": "2026-12-01T00:00:00Z",
                  "citing": [
                    {"s2Id":"c-new","title":"Newer Follow-up Study","date":"2026-08-15","arxivId":"2608.00010","citationCount":6},
                    {"s2Id":"c-both","title":"Mutual Survey Paper","date":"2025-03-01","arxivId":"2405.12345v2","citationCount":45},
                    {"s2Id":"c-p3","title":"Imported Followup Paper","date":"2024-01-20","doi":"10.48550/arXiv.2401.00003","citationCount":7}
                  ]
                }
              }
            }"#,
        );

        let mut index = WikiIndex::default();
        index.rebuild(dir.path().to_str().unwrap()).unwrap();

        let snapshot =
            build_vault_graph_snapshot(dir.path(), &index, &VaultGraphSnapshotOptions::default())
                .unwrap();

        assert_eq!(
            snapshot.citing_scan_updated_at.as_deref(),
            Some("2026-12-01T00:00:00Z")
        );
        assert_eq!(snapshot.citing_scan_seeds, 2);
        assert_eq!(snapshot.total_ghost_candidates, 3);

        let ghosts: Vec<&VaultGraphGhostNode> = snapshot
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::Ghost(g) => Some(g),
                _ => None,
            })
            .collect();
        assert_eq!(ghosts.len(), 3);

        let ref_ghost = ghosts
            .iter()
            .find(|g| g.title == "Shared Classic Reference")
            .unwrap();
        assert_eq!(ref_ghost.direction, VaultGraphGhostDirection::Referenced);
        assert_eq!(ref_ghost.co_cited_by, vec!["papers/p1", "papers/p2"]);
        assert!(ref_ghost.cites_library.is_empty());

        let citing_ghost = ghosts
            .iter()
            .find(|g| g.title == "Newer Follow-up Study")
            .unwrap();
        assert_eq!(citing_ghost.direction, VaultGraphGhostDirection::Citing);
        assert_eq!(citing_ghost.date.as_deref(), Some("2026-08-15"));
        assert_eq!(citing_ghost.year, Some(2026));
        assert_eq!(citing_ghost.citation_count, Some(6));
        assert!(citing_ghost.co_cited_by.is_empty());
        assert_eq!(citing_ghost.cites_library, vec!["papers/p1", "papers/p2"]);
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Citation
                && e.source == citing_ghost.id
                && e.target == "papers/p1"
        }));

        let both_ghost = ghosts
            .iter()
            .find(|g| g.title == "Mutual Survey Paper")
            .unwrap();
        assert_eq!(both_ghost.direction, VaultGraphGhostDirection::Both);
        assert_eq!(both_ghost.co_cited_by, vec!["papers/p1", "papers/p2"]);
        assert_eq!(both_ghost.cites_library, vec!["papers/p1", "papers/p2"]);
        assert_eq!(both_ghost.citation_count, Some(45));
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Citation
                && e.source == "papers/p1"
                && e.target == both_ghost.id
        }));
        assert!(snapshot.edges.iter().any(|e| {
            e.kind == VaultGraphEdgeKind::Citation
                && e.source == both_ghost.id
                && e.target == "papers/p2"
        }));

        // Cap applies per direction so a classic reference does not crowd out a citing ghost.
        let capped = build_vault_graph_snapshot(
            dir.path(),
            &index,
            &VaultGraphSnapshotOptions {
                min_ghost_co_citations: Some(2),
                max_ghost_nodes: Some(1),
            },
        )
        .unwrap();
        let mut capped_titles: Vec<&str> = capped
            .nodes
            .iter()
            .filter_map(|n| match n {
                VaultGraphNode::Ghost(g) => Some(g.title.as_str()),
                _ => None,
            })
            .collect();
        capped_titles.sort();
        assert_eq!(
            capped_titles,
            vec!["Mutual Survey Paper", "Newer Follow-up Study"]
        );
    }
}
