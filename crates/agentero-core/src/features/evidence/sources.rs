use super::*;

/// Collect only locators returned to the caller. Answer citations remain separate.
pub fn returned_sources(vault: &Path, name: &str, out: &Value) -> Result<Vec<String>> {
    // Rendered pages and individual annotations carry their citation directly.
    let mut uris = Vec::new();
    if let Some(cite) = out["cite"].as_str() {
        uris.push(cite.to_owned());
    }
    let lists: &[&str] = match name {
        "evidence_search" | "paper_regions" | "annotation_list" => &["items"],
        "evidence_read" => &["evidence", "regions"],
        _ => &[],
    };
    for &list in lists {
        for row in out[list].as_array().into_iter().flatten() {
            if let Some(uri) = row["cite"].as_str() {
                uris.push(uri.to_owned());
            }
        }
    }
    if let Some(cite) = out["section_start"]["cite"].as_str() {
        uris.push(cite.to_owned());
    }
    if name == "paper_relations" {
        for item in out["items"].as_array().into_iter().flatten() {
            let uri = if let Some(path) = item["paper"].as_str() {
                let Some(record) = paper(vault, path)? else {
                    continue;
                };
                let revision = content_revision(&serde_json::to_vec(&record)?);
                Some(make_citation(
                    vault,
                    path,
                    &revision,
                    "metadata",
                    &json!({}),
                )?)
            } else {
                item["identifier"].as_str().and_then(|id| {
                    use crate::features::refs::latex::{extract_arxiv_id, extract_doi};
                    extract_doi(id)
                        .map(|doi| format!("https://doi.org/{doi}"))
                        .or_else(|| {
                            extract_arxiv_id(&format!("arXiv:{id}"))
                                .map(|arxiv| format!("https://arxiv.org/abs/{arxiv}"))
                        })
                })
            };
            if let Some(uri) = uri {
                uris.push(uri);
            }
        }
    }
    Ok(uris)
}
