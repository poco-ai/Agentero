//! Versioned research sources shared by the CLI and MCP adapters.
mod access;
mod metadata;
pub use metadata::{paper_brief, paper_detail};
mod read;
mod relations;
mod search;

pub use access::{execute_scoped, scoped_operation, SCOPED_OPERATIONS};
pub use read::{page_revision, read};
pub use relations::{relations, relations_page};
pub use search::{search, source_kind};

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
    access::check_resolved(&root, rel, &path)?;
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
pub fn make_citation(
    vault: &Path,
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
        "agentero://cite/{}/{}",
        vault_key(vault)?,
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cite)?)
    ))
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
fn current_revision(vault: &Path, rel: &str, kind: &str, locator: &Value) -> Result<String> {
    let path = existing(vault, rel)?;
    Ok(if path.is_file() {
        file_revision(&path)?
    } else if kind == "body" && (locator.get("page").is_some() || locator.get("region").is_some()) {
        read::page_revision(vault, rel)?
    } else if kind == "body" {
        if let Some(tex) = crate::features::paper::source::read_tex(&path) {
            content_revision(tex.text.as_bytes())
        } else {
            page_revision(vault, rel)?
        }
    } else if let Some(p) = paper(vault, rel)? {
        content_revision(&serde_json::to_vec(&p)?)
    } else {
        read::directory_revision(vault, rel)?
    })
}

pub(crate) fn current_citation(
    vault: &Path,
    path: &str,
    kind: &str,
    locator: &Value,
) -> Result<String> {
    make_citation(
        vault,
        path,
        &current_revision(vault, path, kind, locator)?,
        kind,
        locator,
    )
}

pub fn resolve_citation(vault: &Path, uri: &str) -> Result<(String, Value)> {
    let c = decode_citation(vault, uri)?;
    let rev = current_revision(vault, &c.path, &c.kind, &c.locator)?;
    if c.revision != rev {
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

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn scoped_paper_render_enforces_grant_records_citation_and_blocks_symlinks() {
        use crate::features::context::{
            AllowedSource, AllowedSourceKind, ContextBudget, ContextGrant, ContextMode,
            GRANT_SCHEMA_VERSION,
        };
        use crate::features::pdf::tiny_pdf;

        let dir = tempdir().unwrap();
        let vault = dir.path();

        let p1 = vault.join("papers/p1");
        fs::create_dir_all(p1.join("source")).unwrap();
        fs::write(p1.join("p1.pdf"), tiny_pdf("Figure 1: Pipeline")).unwrap();
        fs::write(
            p1.join("source/layout.json"),
            r#"{
              "schemaVersion": 3,
              "source": {"mode": "embedpdf-layout", "generatedAt": "t"},
              "regions": [
                {"id":"fig-1","pageIndex":0,"readingOrder":0,"kind":"image","score":0.95,"bbox":{"x":0.1,"y":0.15,"w":0.8,"h":0.45},"title":"Figure 1: Pipeline"}
              ]
            }"#,
        )
        .unwrap();
        fs::write(
            p1.join("source/layout-index.json"),
            r#"{
              "schemaVersion": 1,
              "source": {"mode": "sidebar", "from": "layout.json", "generatedAt": "t", "minScore": 0.3},
              "items": [
                {"id":"fig-1","stableKey":"a","kind":"image","section":"figure","page":1,"pageIndex":0,"bbox":{"x":0.1,"y":0.15,"w":0.8,"h":0.45},"score":0.95,"title":"Figure 1: Pipeline","layoutRegionId":"fig-1"}
              ]
            }"#,
        )
        .unwrap();
        papers::upsert_paper(
            vault,
            &PaperRecord::local_pdf("p1".into(), "Paper One".into()).at_path("papers/p1"),
        )
        .unwrap();

        let p2 = vault.join("papers/p2");
        fs::create_dir_all(&p2).unwrap();
        fs::write(p2.join("p2.pdf"), tiny_pdf("No layout paper")).unwrap();
        papers::upsert_paper(
            vault,
            &PaperRecord::local_pdf("p2".into(), "Paper Two".into()).at_path("papers/p2"),
        )
        .unwrap();

        let p3 = vault.join("papers/secret");
        fs::create_dir_all(&p3).unwrap();
        fs::write(p3.join("secret.pdf"), tiny_pdf("Secret paper")).unwrap();
        papers::upsert_paper(
            vault,
            &PaperRecord::local_pdf("secret".into(), "Secret".into()).at_path("papers/secret"),
        )
        .unwrap();

        #[cfg(unix)]
        {
            let p_link = vault.join("papers/linked");
            fs::create_dir_all(&p_link).unwrap();
            std::os::unix::fs::symlink(p3.join("secret.pdf"), p_link.join("linked.pdf")).unwrap();
            papers::upsert_paper(
                vault,
                &PaperRecord::local_pdf("linked".into(), "Linked".into()).at_path("papers/linked"),
            )
            .unwrap();
        }

        let mut allowed = vec![
            AllowedSource {
                kind: AllowedSourceKind::Paper,
                path: "papers/p1".into(),
                paper_id: Some("p1".into()),
                title: Some("Paper One".into()),
            },
            AllowedSource {
                kind: AllowedSourceKind::Paper,
                path: "papers/p2".into(),
                paper_id: Some("p2".into()),
                title: Some("Paper Two".into()),
            },
        ];
        #[cfg(unix)]
        allowed.push(AllowedSource {
            kind: AllowedSourceKind::Paper,
            path: "papers/linked".into(),
            paper_id: Some("linked".into()),
            title: Some("Linked".into()),
        });

        let grant = ContextGrant {
            schema_version: GRANT_SCHEMA_VERSION,
            session_id: "test-session".into(),
            vault_path: vault.to_string_lossy().into_owned(),
            allowed,
            budget: ContextBudget::default(),
            fingerprint: "test".into(),
            mode: ContextMode::ReadOnly,
        };

        // Region render on authorized paper succeeds and records cite URI in turn receipt.
        let (out, uris) = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/p1", "region": "fig-1", "padding": 0.01}),
        )
        .expect("render region");
        assert_eq!(out["page"], 1);
        assert_eq!(out["region"], "fig-1");
        assert_eq!(out["kind"], "image");
        assert_eq!(out["title"], "Figure 1: Pipeline");
        assert_eq!(out["pdf_link"], "papers/p1/p1.pdf#page=1");
        assert!(out["box"].as_array().is_some_and(|b| b.len() == 4));
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(out["data_base64"].as_str().unwrap())
            .unwrap();
        assert!(png_bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
        assert_eq!(uris.len(), 1);
        assert_eq!(uris[0], out["cite"].as_str().unwrap());

        // Page + box render works on authorized paper even without layout.json.
        let (page_out, page_uris) = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/p2", "page": 1, "box": [0.1, 0.2, 0.5, 0.4]}),
        )
        .expect("render page without layout");
        assert_eq!(page_out["page"], 1);
        assert_eq!(page_uris.len(), 1);
        assert_eq!(page_uris[0], page_out["cite"].as_str().unwrap());

        // Requesting region without layout fails cleanly with missing_layout.
        let no_layout = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/p2", "region": "fig-1"}),
        )
        .unwrap_err();
        assert_eq!(no_layout.code(), "missing_layout");

        // Unauthorized paper is rejected with scope_denied.
        let denied = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/secret", "page": 1}),
        )
        .unwrap_err();
        assert_eq!(denied.code(), "scope_denied");

        // Symlinked PDF inside an authorized paper pointing to an unauthorized paper is blocked.
        #[cfg(unix)]
        {
            let symlink_err = execute_scoped(
                &grant,
                "paper_render",
                json!({"paper": "papers/linked", "page": 1}),
            )
            .unwrap_err();
            assert_eq!(symlink_err.code(), "permission_denied");
        }

        // Conflicting region + page and out-of-range box fail validation.
        let conflict = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/p1", "region": "fig-1", "page": 1}),
        )
        .unwrap_err();
        assert_eq!(conflict.code(), "usage");

        let bad_box = execute_scoped(
            &grant,
            "paper_render",
            json!({"paper": "papers/p2", "page": 1, "box": [1.5, 0.1, 0.2, 0.2]}),
        )
        .unwrap_err();
        assert_eq!(bad_box.code(), "usage");
    }
}
