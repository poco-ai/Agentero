//! Versioned research sources shared by the CLI and MCP adapters.
mod metadata;
mod sources;
pub use metadata::{paper_brief, paper_detail};
mod read;
mod relations;
mod search;

pub use read::read;
pub use relations::{relations, relations_page};
pub use search::{search, source_kind};
pub use sources::returned_sources;

use crate::error::AppError;
use crate::features::paper::catalog::papers::{self, PaperRecord, PaperRefLookup};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, AppError>;

#[derive(Debug, Default, Clone, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SearchInput {
    pub query: String,
    #[serde(default, rename = "in")]
    pub scope: Vec<String>,
    #[serde(default)]
    pub kind: Vec<String>,
    #[serde(default)]
    pub tag: Vec<String>,
    #[serde(rename = "match")]
    pub matching: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, Default, Clone, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReadInput {
    pub source: String,
    pub part: Option<String>,
    pub pages: Option<Vec<u32>>,
    pub section: Option<String>,
    pub sections: Option<Vec<String>>,
    pub region: Option<String>,
    pub quote: Option<String>,
    pub lines: Option<String>,
    pub max_chars: Option<usize>,
    pub cursor: Option<String>,
}

pub fn parse_pages(raw: &str) -> Result<Vec<u32>> {
    let mut pages = BTreeSet::new();
    for token in raw.split(',') {
        let (from, to) = positive_range(token)?;
        if to - from >= 200 {
            return Err(usage("select at most 200 pages"));
        }
        pages.extend(from..=to);
        if pages.len() > 200 {
            return Err(usage("select at most 200 pages"));
        }
    }
    Ok(pages.into_iter().collect())
}

fn positive_range(raw: &str) -> Result<(u32, u32)> {
    let (a, b) = raw.split_once('-').unwrap_or((raw, raw));
    let number = |s: &str| {
        s.trim()
            .parse::<u32>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| usage("expected a positive page or line number"))
    };
    let (a, b) = (number(a)?, number(b)?);
    if a > b {
        return Err(usage("range end precedes its start"));
    }
    Ok((a, b))
}

fn usage(msg: &str) -> AppError {
    AppError::domain("usage", msg)
}
fn missing(msg: &str) -> AppError {
    AppError::domain("source_not_found", msg)
}
fn denied() -> AppError {
    AppError::domain(
        "scope_denied",
        "source is outside the allowed research scope",
    )
}
pub fn content_revision(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn vault_key(vault: &Path) -> Result<String> {
    let path = std::fs::canonicalize(vault)?;
    Ok(content_revision(path.to_string_lossy().as_bytes())[..16].to_owned())
}
fn validate_rel(rel: &str) -> Result<()> {
    if rel.is_empty()
        || rel.starts_with(['/', '\\'])
        || rel.as_bytes().get(1) == Some(&b':')
        || rel
            .split(['/', '\\'])
            .any(|s| s.is_empty() || s.starts_with('.') || s.eq_ignore_ascii_case("node_modules"))
    {
        return Err(denied());
    }
    Ok(())
}
fn existing(vault: &Path, rel: &str) -> Result<PathBuf> {
    validate_rel(rel)?;
    let root = std::fs::canonicalize(vault)?;
    let path = std::fs::canonicalize(root.join(rel.replace('\\', "/"))).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            missing(rel)
        } else {
            e.into()
        }
    })?;
    let target = path.strip_prefix(root).map_err(|_| denied())?;
    validate_rel(&target.to_string_lossy())?;
    Ok(path)
}
fn relative(vault: &Path, path: &Path) -> Result<String> {
    Ok(path
        .strip_prefix(std::fs::canonicalize(vault)?)
        .map_err(|_| denied())?
        .to_string_lossy()
        .replace('\\', "/"))
}
fn paper(vault: &Path, id: &str) -> Result<Option<Box<PaperRecord>>> {
    match papers::lookup_paper_ref(vault, id)? {
        PaperRefLookup::Found(p) => {
            existing(vault, &p.path)?;
            Ok(Some(p))
        }
        PaperRefLookup::NotFound => Ok(None),
        PaperRefLookup::Ambiguous(paths) => Err(AppError::domain(
            "paper_ambiguous",
            format!("select one of {}", paths.join(", ")),
        )),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Citation {
    path: String,
    revision: String,
    kind: String,
    locator: Value,
}
fn encode_citation(
    vault_key: &str,
    path: &str,
    revision: &str,
    kind: &str,
    locator: &Value,
) -> Result<String> {
    let cite = Citation {
        path: path.into(),
        revision: revision.into(),
        kind: kind.into(),
        locator: locator.clone(),
    };
    Ok(format!(
        "agentero://cite/{vault_key}/{}",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cite)?)
    ))
}
pub fn make_citation(
    vault: &Path,
    path: &str,
    revision: &str,
    kind: &str,
    locator: &Value,
) -> Result<String> {
    encode_citation(&vault_key(vault)?, path, revision, kind, locator)
}
fn decode_citation(vault: &Path, uri: &str) -> Result<Citation> {
    // The protocol layer verifies excerpt proofs. The underlying locator is portable.
    let uri = uri
        .split_once("#excerpt=")
        .map_or(uri, |(source, _)| source);
    let (key, payload) = uri
        .strip_prefix("agentero://cite/")
        .and_then(|s| s.split_once('/'))
        .ok_or_else(|| usage("invalid citation URI"))?;
    if key != vault_key(vault)? {
        return Err(denied());
    }
    if payload.len() > 65536 {
        return Err(usage("citation too long"));
    }
    let cite: Citation = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(payload)
            .map_err(|_| usage("invalid citation"))?,
    )
    .map_err(|_| usage("invalid citation"))?;
    validate_rel(&cite.path)?;
    Ok(cite)
}
pub(super) enum BodySource {
    /// Layout-indexed region or layout-derived section (`source/layout.json`).
    Layout,
    /// Physical page text (`*.pdf` text layer, with `source/layout.json` fallback).
    PhysicalPage,
    /// Whole-paper body (TeX when present, otherwise physical pages).
    WholeBody,
}

pub(super) fn classify_body_locator(locator: &Value) -> BodySource {
    if locator.get("region").is_some()
        || (locator.get("page").is_some() && locator.get("section").is_some())
    {
        BodySource::Layout
    } else if locator.get("page").is_some() {
        BodySource::PhysicalPage
    } else {
        BodySource::WholeBody
    }
}

enum AcceptedRevision {
    Exact(String),
    PhysicalPage(read::PhysicalPageRevisions),
}

impl AcceptedRevision {
    fn primary(&self) -> &str {
        match self {
            Self::Exact(rev) => rev,
            Self::PhysicalPage(revs) => &revs.primary,
        }
    }

    fn matches(&self, revision: &str) -> bool {
        match self {
            Self::Exact(rev) => rev == revision,
            Self::PhysicalPage(revs) => revs.matches(revision),
        }
    }
}

fn accepted_revision(
    vault: &Path,
    rel: &str,
    kind: &str,
    locator: &Value,
) -> Result<AcceptedRevision> {
    let path = existing(vault, rel)?;
    if path.is_file() {
        return Ok(AcceptedRevision::Exact(file_revision(&path)?));
    }
    if kind == "body" {
        return match classify_body_locator(locator) {
            BodySource::Layout => Ok(AcceptedRevision::Exact(read::layout_revision(vault, rel)?)),
            BodySource::PhysicalPage => Ok(AcceptedRevision::PhysicalPage(
                read::physical_page_revisions(vault, rel)?,
            )),
            BodySource::WholeBody => {
                if let Some(tex) = crate::features::paper::source::read_tex(&path) {
                    Ok(AcceptedRevision::Exact(content_revision(
                        tex.text.as_bytes(),
                    )))
                } else {
                    Ok(AcceptedRevision::PhysicalPage(
                        read::physical_page_revisions(vault, rel)?,
                    ))
                }
            }
        };
    }
    if let Some(p) = paper(vault, rel)? {
        Ok(AcceptedRevision::Exact(content_revision(
            &serde_json::to_vec(&p)?,
        )))
    } else {
        Ok(AcceptedRevision::Exact(read::directory_revision(
            vault, rel,
        )?))
    }
}

pub(crate) fn current_citation(
    vault: &Path,
    path: &str,
    kind: &str,
    locator: &Value,
) -> Result<String> {
    let accepted = accepted_revision(vault, path, kind, locator)?;
    make_citation(vault, path, accepted.primary(), kind, locator)
}

/// Issues citations for one paper while computing each underlying revision and
/// the vault key at most once across a batch of items.
pub(crate) struct PaperCitations<'a> {
    vault: &'a Path,
    paper: &'a str,
    vault_key: String,
    layout_rev: Option<String>,
    page_rev: Option<Option<String>>,
    metadata_rev: Option<String>,
}

impl<'a> PaperCitations<'a> {
    pub(crate) fn new(vault: &'a Path, paper: &'a str) -> Result<Self> {
        Ok(Self {
            vault,
            paper,
            vault_key: vault_key(vault)?,
            layout_rev: None,
            page_rev: None,
            metadata_rev: None,
        })
    }

    /// Issue a body citation whose revision matches [`resolve_citation`] for
    /// `locator` (layout revision for regions/sections, physical page revision
    /// for page locators).
    pub(crate) fn cite_body(&mut self, locator: &Value) -> Result<String> {
        let revision = match classify_body_locator(locator) {
            BodySource::Layout => {
                if self.layout_rev.is_none() {
                    self.layout_rev = Some(read::layout_revision(self.vault, self.paper)?);
                }
                self.layout_rev.as_deref().unwrap().to_owned()
            }
            BodySource::PhysicalPage => {
                if self.page_rev.is_none() {
                    let rev = match read::physical_page_revisions(self.vault, self.paper) {
                        Ok(revs) => Some(revs.primary),
                        Err(e) if e.code() == "source_not_found" => None,
                        Err(e) => return Err(e),
                    };
                    self.page_rev = Some(rev);
                }
                self.page_rev
                    .as_ref()
                    .and_then(Option::as_deref)
                    .ok_or_else(|| missing("paper has no physical body"))?
                    .to_owned()
            }
            BodySource::WholeBody => accepted_revision(self.vault, self.paper, "body", locator)?
                .primary()
                .to_owned(),
        };
        encode_citation(&self.vault_key, self.paper, &revision, "body", locator)
    }

    pub(crate) fn cite_metadata(&mut self, record: &PaperRecord) -> Result<String> {
        if self.metadata_rev.is_none() {
            self.metadata_rev = Some(content_revision(&serde_json::to_vec(record)?));
        }
        let revision = self.metadata_rev.as_deref().unwrap();
        encode_citation(
            &self.vault_key,
            self.paper,
            revision,
            "metadata",
            &json!({}),
        )
    }
}

pub fn resolve_citation(vault: &Path, uri: &str) -> Result<(String, Value)> {
    let c = decode_citation(vault, uri)?;
    let accepted = accepted_revision(vault, &c.path, &c.kind, &c.locator)?;
    if !accepted.matches(&c.revision) {
        return Err(AppError::domain(
            "stale_citation",
            "source changed; search again to find the current passage",
        ));
    }
    Ok((c.path, c.locator))
}
pub(crate) fn file_revision(path: &Path) -> Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 32768];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex::encode(hash.finalize()))
}
fn card(
    vault: &Path,
    source: &str,
    kind: &str,
    locator: Value,
    revision: &str,
    excerpt: &str,
) -> Result<Value> {
    Ok(
        json!({"source":source,"kind":kind,"revision":revision,"excerpt":excerpt,"locator":locator,
        "cite":make_citation(vault,source,revision,kind,&locator)?}),
    )
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    query: String,
    revision: String,
    offset: usize,
}
fn query_key(vault: &Path, args: &impl Serialize) -> Result<String> {
    Ok(content_revision(&serde_json::to_vec(&(
        vault_key(vault)?,
        args,
    ))?))
}
fn offset(cursor: Option<&str>, key: &str, rev: &str) -> Result<usize> {
    let Some(raw) = cursor else { return Ok(0) };
    let parsed: Cursor = URL_SAFE_NO_PAD
        .decode(raw)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| AppError::domain("invalid_cursor", "invalid cursor"))?;
    if parsed.query != key {
        return Err(AppError::domain(
            "invalid_cursor",
            "repeat the original query and selectors",
        ));
    }
    if parsed.revision != rev {
        return Err(AppError::domain(
            "stale_cursor",
            "source changed; restart the query",
        ));
    }
    Ok(parsed.offset)
}
fn next(key: &str, rev: &str, end: usize, len: usize) -> Result<Option<String>> {
    if end >= len {
        return Ok(None);
    }
    Ok(Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&Cursor {
        query: key.into(),
        revision: rev.into(),
        offset: end,
    })?)))
}
fn list_page(items: Vec<Value>, cursor: Option<&str>, key: &str, limit: usize) -> Result<Value> {
    let revision = content_revision(&serde_json::to_vec(&items)?);
    let start = offset(cursor, key, &revision)?;
    if start > items.len() {
        return Err(usage("cursor offset is out of bounds"));
    }
    let end = start.saturating_add(limit).min(items.len());
    Ok(json!({"items":&items[start..end],"next_cursor":next(key,&revision,end,items.len())?}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::{
        paper::catalog::papers::{self, PaperRecord},
        pdf::citation::resolve_citation,
    };
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn layout_read_section_and_search_dedupe_overlapping_regions() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        let paper_dir = vault.join("papers/p1");
        fs::create_dir_all(paper_dir.join("source")).unwrap();
        fs::write(paper_dir.join("p1.pdf"), b"%PDF").unwrap();
        fs::write(paper_dir.join("NOTES.md"), "# Notes\n").unwrap();
        fs::write(
            paper_dir.join("source/layout.json"),
            r#"{
              "schemaVersion": 3,
              "source": {"mode": "embedpdf-layout", "generatedAt": "t"},
              "regions": [
                {"id":"h1-low","pageIndex":0,"readingOrder":0,"kind":"header","score":0.09,"bbox":{"x":0.1,"y":0.05,"w":0.8,"h":0.04},"title":"1 Introduction","text":"1 Introduction"},
                {"id":"h1-hi","pageIndex":0,"readingOrder":1,"kind":"header","score":0.94,"bbox":{"x":0.1,"y":0.05,"w":0.8,"h":0.04},"title":"1 Introduction"},
                {"id":"h1-mid","pageIndex":0,"readingOrder":2,"kind":"paragraph_title","score":0.60,"bbox":{"x":0.1,"y":0.05,"w":0.8,"h":0.04},"text":"1 Introduction"},
                {"id":"p1-hi","pageIndex":0,"readingOrder":3,"kind":"text","score":0.89,"bbox":{"x":0.1,"y":0.12,"w":0.8,"h":0.12},"text":"Magic checksum guards block deep fuzzing."},
                {"id":"p1-dup","pageIndex":0,"readingOrder":4,"kind":"abstract","score":0.55,"bbox":{"x":0.1,"y":0.12,"w":0.8,"h":0.12},"text":"Magic checksum guards block deep fuzzing."},
                {"id":"p1-low","pageIndex":0,"readingOrder":5,"kind":"formula","score":0.05,"bbox":{"x":0.1,"y":0.12,"w":0.8,"h":0.12},"text":"Magic checksum guards block deep fuzzing."},
                {"id":"fig-cap","pageIndex":0,"readingOrder":6,"kind":"figure_title","score":0.85,"bbox":{"x":0.1,"y":0.26,"w":0.8,"h":0.04},"text":"Figure 1: Transformation pipeline."},
                {"id":"p2","pageIndex":0,"readingOrder":7,"kind":"text","score":0.87,"bbox":{"x":0.1,"y":0.32,"w":0.8,"h":0.10},"text":"Second paragraph after figure caption."},
                {"id":"h2","pageIndex":0,"readingOrder":8,"kind":"header","score":0.93,"bbox":{"x":0.1,"y":0.45,"w":0.8,"h":0.04},"title":"2 Method"},
                {"id":"p3","pageIndex":0,"readingOrder":9,"kind":"text","score":0.88,"bbox":{"x":0.1,"y":0.52,"w":0.8,"h":0.10},"text":"Method details belong to section 2."}
              ]
            }"#,
        )
        .unwrap();

        let record = PaperRecord::local_pdf("p1".into(), "Demo Paper".into()).at_path("papers/p1");
        papers::upsert_paper(vault, &record).unwrap();

        // Papers without attachment PDFs omit attachment_pdfs from assets.
        let overview = read(
            vault,
            ReadInput {
                source: "papers/p1".into(),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert!(overview["metadata"]["assets"]
            .get("attachment_pdfs")
            .is_none());

        let page_read = read(
            vault,
            ReadInput {
                source: "papers/p1".into(),
                part: Some("layout".into()),
                pages: Some(vec![1]),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        let page_text = page_read["text"].as_str().unwrap();
        assert_eq!(page_text.matches("1 Introduction").count(), 1);
        assert_eq!(
            page_text
                .matches("Magic checksum guards block deep fuzzing.")
                .count(),
            1
        );
        assert_eq!(page_read["regions"].as_array().unwrap().len(), 6);

        let sec_read = read(
            vault,
            ReadInput {
                source: "papers/p1".into(),
                section: Some("1 Introduction".into()),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        let sec_text = sec_read["text"].as_str().unwrap();
        assert!(sec_text.contains("Figure 1: Transformation pipeline."));
        assert!(sec_text.contains("Second paragraph after figure caption."));
        assert!(!sec_text.contains("Method details belong to section 2."));

        let anchor_read = read(
            vault,
            ReadInput {
                source: "papers/p1".into(),
                region: Some("#1".into()),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert_eq!(anchor_read["text"].as_str().unwrap(), "1 Introduction");

        let cited = resolve_citation(vault, "papers/p1/p1.pdf#section=Introduction").unwrap();
        assert_eq!(cited.region_id, "h1-hi");

        let searched = search(
            vault,
            SearchInput {
                query: "magic checksum".into(),
                scope: vec!["papers/p1".into()],
                kind: vec!["body".into()],
                ..Default::default()
            },
        )
        .unwrap();
        let items = searched["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["locator"]["region"], "p1-hi");
    }

    #[test]
    fn attachment_pdf_supports_page_read_and_explicit_file_search() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        let paper_dir = vault.join("papers/p1");
        fs::create_dir_all(paper_dir.join("attachments")).unwrap();
        fs::write(
            paper_dir.join("p1.pdf"),
            crate::features::pdf::tiny_pdf("Main paper body text"),
        )
        .unwrap();
        fs::write(paper_dir.join("PAPER.md"), "# Main\nMain paper body text\n").unwrap();
        let appendix_rel = "papers/p1/attachments/Online Appendix.pdf";
        fs::write(
            vault.join(appendix_rel),
            crate::features::pdf::tiny_pdf("Robustness table in online appendix"),
        )
        .unwrap();
        let record = PaperRecord::local_pdf("p1".into(), "Demo Paper".into()).at_path("papers/p1");
        papers::upsert_paper(vault, &record).unwrap();

        // Paper overview exposes attachment_pdfs in metadata.assets.
        let overview = read(
            vault,
            ReadInput {
                source: "papers/p1".into(),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert_eq!(
            overview["metadata"]["assets"]["attachment_pdfs"],
            json!([appendix_rel])
        );

        // Reading a PDF without --page explains how to read it.
        let no_page_err = read(
            vault,
            ReadInput {
                source: appendix_rel.into(),
                ..Default::default()
            },
            true,
        )
        .unwrap_err();
        assert_eq!(no_page_err.code(), "usage");
        assert!(no_page_err.to_string().contains("--page"));

        // Out-of-range page reports source_not_found.
        let oob_err = read(
            vault,
            ReadInput {
                source: appendix_rel.into(),
                pages: Some(vec![99]),
                ..Default::default()
            },
            true,
        )
        .unwrap_err();
        assert_eq!(oob_err.code(), "source_not_found");
        assert!(oob_err.to_string().contains("page outside PDF"));

        // Reading page 1 extracts the attachment PDF's native text and issues a valid citation.
        let page_read = read(
            vault,
            ReadInput {
                source: appendix_rel.into(),
                pages: Some(vec![1]),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert_eq!(page_read["source"], appendix_rel);
        assert!(page_read["text"]
            .as_str()
            .unwrap()
            .contains("Robustness table in online appendix"));
        let page_cite = page_read["evidence"][0]["cite"].as_str().unwrap();
        let reread = read(
            vault,
            ReadInput {
                source: page_cite.into(),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert_eq!(reread["source"], appendix_rel);
        assert!(reread["text"]
            .as_str()
            .unwrap()
            .contains("Robustness table in online appendix"));

        // Unscoped and folder-scoped searches do not scan attachment PDFs.
        let folder_search = search(
            vault,
            SearchInput {
                query: "Robustness table".into(),
                scope: vec!["papers/p1".into()],
                ..Default::default()
            },
        )
        .unwrap();
        assert!(folder_search["items"].as_array().unwrap().is_empty());

        // Explicit file-scoped search scans the attachment PDF and its citation reads back.
        let pdf_search = search(
            vault,
            SearchInput {
                query: "Robustness table".into(),
                scope: vec![appendix_rel.into()],
                ..Default::default()
            },
        )
        .unwrap();
        let hits = pdf_search["items"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["source"], appendix_rel);
        assert_eq!(hits[0]["kind"], "body");
        assert_eq!(hits[0]["locator"]["page"], 1);
        let hit_cite = hits[0]["cite"].as_str().unwrap();
        let hit_read = read(
            vault,
            ReadInput {
                source: hit_cite.into(),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert_eq!(hit_read["source"], appendix_rel);
        assert!(hit_read["text"]
            .as_str()
            .unwrap()
            .contains("Robustness table in online appendix"));
    }
}
