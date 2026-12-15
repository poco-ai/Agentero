//! Undirected similarity between papers. A direct citation is never an edge by itself.
use super::{citing, read_sidecar, SIDECAR_FILE};
use crate::error::AppError;
use crate::features::catalog::papers;
use crate::features::paper::citations::{arxiv_id_from_doi, normalize_arxiv_id, normalize_doi};
use crate::features::scholar_api::{
    sources::{crossref::CrossrefApi, semantic_scholar::SemanticScholarApi},
    traits::AcademicApi,
    ApiError,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Default, Serialize, Deserialize)]
struct Neighborhood {
    #[serde(default)]
    sampled: bool,
    s2: Option<String>,
    title: String,
    authors: Vec<String>,
    year: Option<i32>,
    doi: Option<String>,
    arxiv: Option<String>,
    count: Option<i64>,
    reference_count: Option<usize>,
    refs: Vec<String>,
    citers: Vec<String>,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SimilarityPaper {
    id: String,
    query: Option<String>,
    title: String,
    authors: Vec<String>,
    year: Option<i32>,
    citation_count: Option<i64>,
    identifier: Option<String>,
    references: usize,
    citers: usize,
    partial: bool,
    stale: bool,
    external: bool,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SimilarityLink {
    source: String,
    target: String,
    shared_references: usize,
    shared_citers: usize,
    score: f64,
}

#[derive(Serialize, specta::Type)]
pub struct SimilarityGraph {
    pub nodes: Vec<SimilarityPaper>,
    pub edges: Vec<SimilarityLink>,
}

fn key(doi: Option<&str>, arxiv: Option<&str>) -> Option<String> {
    let doi = doi.and_then(normalize_doi);
    arxiv
        .and_then(normalize_arxiv_id)
        .or_else(|| doi.as_deref().and_then(arxiv_id_from_doi))
        .map(|a| format!("ARXIV:{a}"))
        .or_else(|| doi.map(|d| format!("DOI:{d}")))
}

fn cache_path(vault: &Path, query: &str) -> PathBuf {
    let hash = |v: &[u8]| hex::encode(Sha256::digest(v));
    crate::paths::agentero_cache_dir()
        .join("paper-graph/v1")
        .join(hash(vault.as_os_str().as_encoded_bytes()))
        .join(hash(query.as_bytes()))
}

fn read(vault: &Path, query: &str) -> Option<(Neighborhood, bool)> {
    let path = cache_path(vault, query);
    let age = fs::metadata(&path)
        .ok()?
        .modified()
        .ok()?
        .elapsed()
        .unwrap_or_default();
    Some((
        serde_json::from_slice(&fs::read(path).ok()?).ok()?,
        age > Duration::from_secs(7 * 86400),
    ))
}

fn paper_id(v: &Value) -> Option<String> {
    v.get("paperId")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(String::from)
}
fn ids<'a>(v: &'a Value, field: &str) -> impl Iterator<Item = &'a Value> {
    v.get(field).and_then(Value::as_array).into_iter().flatten()
}

impl Neighborhood {
    fn from_s2(v: &Value) -> Self {
        let doi = v
            .pointer("/externalIds/DOI")
            .and_then(Value::as_str)
            .and_then(normalize_doi);
        let arxiv = v
            .pointer("/externalIds/ArXiv")
            .and_then(Value::as_str)
            .and_then(normalize_arxiv_id);
        Self {
            sampled: false,
            s2: paper_id(v),
            doi,
            arxiv,
            title: v["title"].as_str().unwrap_or_default().into(),
            authors: ids(v, "authors")
                .filter_map(|a| a["name"].as_str().map(String::from))
                .collect(),
            year: v["year"].as_i64().map(|y| y as i32),
            count: v["citationCount"].as_i64(),
            reference_count: v["referenceCount"].as_u64().map(|n| n as usize),
            refs: ids(v, "references")
                .filter_map(|r| {
                    key(
                        r.pointer("/externalIds/DOI").and_then(Value::as_str),
                        r.pointer("/externalIds/ArXiv").and_then(Value::as_str),
                    )
                    .or_else(|| paper_id(r))
                })
                .collect(),
            citers: ids(v, "citations").filter_map(paper_id).collect(),
        }
    }
}

const REFERENCE_FIELDS: &str =
    "title,authors,year,externalIds,citationCount,referenceCount,references.externalIds";

async fn save(vault: &Path, query: &str, n: &Neighborhood) -> Result<(), AppError> {
    let file = cache_path(vault, query);
    if let Some(parent) = file.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(file, serde_json::to_vec(n)?).await?;
    Ok(())
}

// The graph uses the batch endpoint for both directions, keeping large lists off IPC.
// Preserve S2's paper IDs even for works with no DOI or arXiv identifier.
pub async fn enrich(vault: &Path, queries: Vec<String>) -> Result<(), AppError> {
    if queries.is_empty() || queries.len() > 8 {
        return Err(AppError::message("Expected 1–8 graph papers"));
    }
    let fields = format!("{REFERENCE_FIELDS},citations.paperId");
    // A response containing all citers of a popular paper can exceed S2's
    // gateway limit. Retry without the high-fan-out field, never on a 429.
    let rows = match SemanticScholarApi.batch_papers(&queries, &fields).await {
        Err(ApiError::Network(e)) if e.contains("504") || e.contains("timed out") => {
            SemanticScholarApi
                .batch_papers(&queries, REFERENCE_FIELDS)
                .await
        }
        result => result,
    }
    .map_err(|e| AppError::message(e.to_string()))?;
    for (query, row) in queries.into_iter().zip(rows) {
        let mut n = row.as_ref().map(Neighborhood::from_s2).unwrap_or_default();
        // Avoid downloading many full pages of metadata for a partial batch.
        // A single interactive lookup can afford one bounded fallback page.
        if n.count.is_some_and(|count| (1..=1000).contains(&count)) && n.citers.is_empty() {
            if let Some(s2) = n.s2.as_deref() {
                if let Ok(Ok(rows)) =
                    tokio::time::timeout(Duration::from_secs(5), SemanticScholarApi.citations(s2))
                        .await
                {
                    n.citers = rows.iter().filter_map(paper_id).collect();
                }
            }
        }
        if n.refs.is_empty() && n.reference_count != Some(0) {
            if let Some(doi) = n.doi.as_deref().or_else(|| query.strip_prefix("DOI:")) {
                if let Ok(refs) = CrossrefApi.fetch_references(Some(doi), None).await {
                    n.refs = refs
                        .iter()
                        .filter_map(|p| {
                            key(
                                p.identifiers.doi.as_deref(),
                                p.identifiers.arxiv_id.as_deref(),
                            )
                        })
                        .collect();
                }
            }
        }
        if n.s2.is_none() && n.refs.is_empty() {
            continue;
        }
        // A transient provider omission should not destroy usable cached evidence.
        if let Some((old, _)) = read(vault, &query) {
            if old.s2.is_some() && n.s2.is_none() {
                continue;
            }
            if old.s2 == n.s2 {
                if n.refs.is_empty() && n.reference_count != Some(0) {
                    n.refs = old.refs;
                }
                if n.citers.len() < old.citers.len()
                    && n.count.is_some_and(|v| v > n.citers.len() as i64)
                {
                    n.citers = old.citers;
                }
            }
        }
        save(vault, &query, &n).await?;
    }
    Ok(())
}

// Discover co-cited papers by sampling the origin's citing works across the list.
// Rank by repeated appearances. Only the measured overlaps enter the graph.
pub async fn discover(vault: &Path, query: &str) -> Result<Vec<String>, AppError> {
    let (origin, _) =
        read(vault, query).ok_or_else(|| AppError::message("No graph data for origin"))?;
    let mut witnesses = BTreeMap::<String, Vec<String>>::new();
    let sample: Vec<_> = origin
        .citers
        .iter()
        .step_by(origin.citers.len().div_ceil(24).max(1))
        .cloned()
        .collect();
    if !sample.is_empty() {
        let rows = SemanticScholarApi
            .batch_papers(&sample, "references.paperId")
            .await
            .map_err(|e| AppError::message(e.to_string()))?;
        for (citer, row) in sample.iter().zip(rows) {
            let Some(row) = row else { continue };
            for id in ids(&row, "references")
                .filter_map(paper_id)
                .collect::<HashSet<_>>()
            {
                if Some(&id) != origin.s2.as_ref() {
                    witnesses.entry(id).or_default().push(citer.clone());
                }
            }
        }
    }
    let mut ranked: Vec<_> = witnesses.iter().filter(|(_, w)| w.len() >= 2).collect();
    ranked.sort_by_key(|(_, w)| std::cmp::Reverse(w.len()));
    let mut candidates: Vec<_> = ranked
        .into_iter()
        .map(|(id, _)| id.clone())
        .take(40)
        .collect();
    for id in origin.refs.into_iter().chain(sample) {
        if candidates.len() >= 40 {
            break;
        }
        if !candidates.contains(&id) {
            candidates.push(id)
        }
    }
    // Use the actual sampled citing works as co-citation evidence. Downloading
    // every citer of 40 popular candidates can take minutes and truncate the
    // batch. One reference-only call also covers bibliographic coupling.
    if !candidates.is_empty() {
        let rows = SemanticScholarApi
            .batch_papers(&candidates, REFERENCE_FIELDS)
            .await
            .map_err(|e| AppError::message(e.to_string()))?;
        for (id, row) in candidates.iter().zip(rows) {
            let Some(row) = row else { continue };
            let mut candidate = Neighborhood::from_s2(&row);
            candidate.sampled = true;
            if let Some((old, _)) = read(vault, id) {
                if old.s2 == candidate.s2 {
                    candidate.citers = old.citers;
                    candidate.sampled = old.sampled;
                    if candidate.refs.is_empty() {
                        candidate.refs = old.refs;
                    }
                }
            }
            if let Some(citers) = candidate.s2.as_ref().and_then(|s| witnesses.get(s)) {
                candidate.citers.extend(citers.iter().cloned());
                candidate.citers.sort_unstable();
                candidate.citers.dedup();
            }
            save(vault, id, &candidate).await?;
        }
    }
    Ok(candidates)
}

#[derive(Default)]
struct Evidence {
    refs: HashSet<String>,
    citers: HashSet<String>,
}

pub fn snapshot(
    vault: &Path,
    paths: &[String],
    extra: &[String],
) -> Result<SimilarityGraph, AppError> {
    if paths.len() > 120 || extra.len() > 40 {
        return Err(AppError::message("Graph scope too large"));
    }
    let mut records: HashMap<_, _> = papers::list_all(vault)?
        .into_iter()
        .map(|r| (r.path.clone(), r))
        .collect();
    let library_keys: HashSet<_> = records
        .values()
        .flat_map(|r| {
            [
                key(r.doi.as_deref(), None),
                key(None, r.arxiv_id.as_deref()),
            ]
        })
        .flatten()
        .collect();
    let mut cached = citing::graph_citers(vault);
    let mut nodes = Vec::new();
    let mut evidence = Vec::new();
    let mut aliases = HashMap::new();

    for (id, external) in paths
        .iter()
        .map(|s| (s, false))
        .chain(extra.iter().map(|s| (s, true)))
    {
        if external && (aliases.contains_key(id) || library_keys.contains(id)) {
            continue;
        }
        let local = if external {
            None
        } else {
            let Some(r) = records.remove(id) else {
                continue;
            };
            crate::fs::sanitize_vault_rel(id).map_err(AppError::message)?;
            Some(r)
        };
        let scan = if external { None } else { cached.remove(id) };
        let query = match &local {
            Some(r) => key(r.doi.as_deref(), r.arxiv_id.as_deref())
                .or_else(|| scan.as_ref().map(|(s, _)| s.clone())),
            None => Some(id.clone()),
        };
        let (mut n, stale) = query
            .as_ref()
            .and_then(|q| read(vault, q))
            .unwrap_or_else(|| (Neighborhood::default(), true));
        let mut work = Evidence::default();
        if let Some(r) = local {
            n.title = r.title;
            n.authors = r.authors;
            n.year = r.year.or(n.year);
            n.count = r.citation_count.or(n.count);
            n.doi = r.doi.or(n.doi);
            n.arxiv = r.arxiv_id.or(n.arxiv);
            if let Some(side) = read_sidecar(&vault.join(id).join("source").join(SIDECAR_FILE)) {
                for c in side.citations {
                    let m = c.metadata;
                    let k = key(m.doi.as_deref(), m.arxiv_id.as_deref())
                        .or_else(|| c.local_match.map(|l| l.paper_path))
                        .or_else(|| {
                            m.title.filter(|t| t.trim().len() >= 12).map(|t| {
                                format!(
                                    "title:{}",
                                    t.split_whitespace()
                                        .collect::<Vec<_>>()
                                        .join(" ")
                                        .to_lowercase()
                                )
                            })
                        });
                    if let Some(k) = k {
                        work.refs.insert(k);
                    }
                }
            }
            if let Some((s, citers)) = scan {
                if n.s2.is_none() || n.s2.as_ref() == Some(&s) {
                    n.s2 = Some(s);
                    work.citers.extend(citers);
                }
            }
        }
        let keys = [
            key(n.doi.as_deref(), None),
            key(None, n.arxiv.as_deref()),
            n.s2.clone(),
        ];
        if external && keys.iter().flatten().any(|k| library_keys.contains(k)) {
            continue;
        }
        if keys.iter().flatten().any(|k| aliases.contains_key(k)) {
            continue;
        }
        let canonical =
            n.s2.clone()
                .or_else(|| query.clone())
                .unwrap_or_else(|| id.clone());
        for k in keys.into_iter().flatten() {
            aliases.insert(k, canonical.clone());
        }
        aliases.insert(id.clone(), canonical);
        work.refs.extend(n.refs);
        work.citers.extend(n.citers);
        nodes.push(SimilarityPaper {
            id: id.clone(),
            query,
            identifier: n.doi.or_else(|| n.arxiv.map(|a| format!("arXiv:{a}"))),
            title: n.title,
            authors: n.authors,
            year: n.year,
            citation_count: n.count,
            references: 0,
            citers: 0,
            external,
            stale: stale || (!external && n.sampled),
            partial: n.sampled
                || n.reference_count.is_none_or(|v| v > work.refs.len())
                || n.count.is_none_or(|v| v > work.citers.len() as i64),
        });
        evidence.push(work);
    }
    let indices: HashMap<_, _> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| (aliases[&n.id].clone(), i))
        .collect();
    for i in 0..nodes.len() {
        let own = &aliases[&nodes[i].id];
        let refs = std::mem::take(&mut evidence[i].refs);
        for k in refs {
            let k = aliases.get(&k).cloned().unwrap_or(k);
            if k == *own {
                continue;
            }
            if let Some(&j) = indices.get(&k) {
                evidence[j].citers.insert(own.clone());
            }
            evidence[i].refs.insert(k);
        }
    }
    for (node, e) in nodes.iter_mut().zip(&evidence) {
        node.references = e.refs.len();
        node.citers = e.citers.len();
    }
    let edges = links(&nodes, &evidence);
    Ok(SimilarityGraph { nodes, edges })
}

fn links(nodes: &[SimilarityPaper], evidence: &[Evidence]) -> Vec<SimilarityLink> {
    let mut counts = BTreeMap::<(usize, usize), [usize; 2]>::new();
    for channel in 0..2 {
        let mut postings = HashMap::<&str, Vec<usize>>::new();
        for (i, e) in evidence.iter().enumerate() {
            for id in if channel == 0 { &e.refs } else { &e.citers } {
                let others = postings.entry(id).or_default();
                for &j in others.iter() {
                    counts.entry((j, i)).or_default()[channel] += 1;
                }
                others.push(i);
            }
        }
    }
    counts
        .into_iter()
        .map(|((a, b), [r, c])| {
            let x = &nodes[a];
            let y = &nodes[b];
            let mut sum = 0.;
            let mut channels = 0;
            for (overlap, left, right) in [(r, x.references, y.references), (c, x.citers, y.citers)]
            {
                if left > 0 && right > 0 {
                    sum += overlap as f64 / ((left as f64) * (right as f64)).sqrt();
                    channels += 1;
                }
            }
            SimilarityLink {
                source: x.id.clone(),
                target: y.id.clone(),
                shared_references: r,
                shared_citers: c,
                score: sum / f64::from(channels),
            }
        })
        .collect()
}
