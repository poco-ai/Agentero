use super::*;
use crate::features::paper::catalog::papers as paper;
use crate::features::paper::{
    catalog::papers::{self, PaperMetaPatch, PaperRecord},
    discovery::{discover, embeddings::EmbeddingConfig},
    import::{self, LookupImportArgs, NoteShellMode},
};
use crate::features::pdf::layout_index;
use crate::features::scholar_api::search::SourceScope;
use crate::features::zotero;
use std::collections::HashSet;

use evidence::{paper_brief as brief, paper_detail as detail};
pub(super) fn execute(vault: &Path, name: &str, a: &Value) -> Result<Value> {
    let internal = flag(a, "include_internal");
    if name == "paper_list" {
        let mut rows = papers::list_all(vault)?;
        let q = a["query"].as_str().unwrap_or("").to_lowercase();
        let tags = strings(a, "tag");
        rows.retain(|r| {
            let matches_q = q.is_empty()
                || [&r.id, &r.path, &r.title]
                    .into_iter()
                    .chain(r.authors.iter())
                    .chain(
                        r.tags
                            .iter()
                            .filter(|t| internal || !papers::is_internal_tag_name(&t.name))
                            .map(|t| &t.name),
                    )
                    .any(|s| s.to_lowercase().contains(&q));
            matches_q
                && papers::paper_has_all_tags(r, &tags)
                && a["state"]
                    .as_str()
                    .is_none_or(|s| (s == "read") == r.is_read)
                && a["status"].as_str().is_none_or(|s| r.status == s)
        });
        rows.sort_by(|a1, b| {
            match a["sort"].as_str().unwrap_or("updated") {
                "title" => a1.title.cmp(&b.title),
                "date" => b.date.cmp(&a1.date),
                _ => b.updated_at.cmp(&a1.updated_at),
            }
            .then(a1.id.cmp(&b.id))
            .then(a1.path.cmp(&b.path))
        });
        return paginate(
            vault,
            a,
            rows.iter()
                .map(|r| brief(r, internal))
                .collect::<Result<Vec<_>>>()?,
        );
    }
    if name == "paper_tag_list" {
        let mut tags = papers::list_tags(vault, internal)?;
        tags.sort_by(|a, b| b.count.cmp(&a.count).then(a.name.cmp(&b.name)));
        return paginate(
            vault,
            a,
            tags.into_iter()
                .map(|t| json!({"name":t.name,"color":t.color,"count":t.count}))
                .collect(),
        );
    }
    let r = paper::resolve_paper(vault, text(a, "paper")?)?;
    let root = vault.canonicalize()?;
    if !root.join(&r.path).canonicalize()?.starts_with(&root) {
        return Err(AppError::domain(
            "permission_denied",
            "Paper path outside vault",
        ));
    }
    let check = |r: &PaperRecord| match_revision(&hash(&serde_json::to_vec(r)?), a);
    match name {
        "paper_get" => detail(vault, &r, internal),
        "paper_update" => {
            let mut fields = a.clone();
            for field in strings(a, "clear") {
                let key = match field.as_str() {
                    "authors" => "author",
                    other => other,
                };
                if a.get(key).is_some() {
                    return Err(usage(format!("Cannot set and clear {key} together")));
                }
                fields[key] = if key == "author" {
                    json!([])
                } else {
                    json!("")
                };
            }
            let patch = PaperMetaPatch {
                title: fields["title"].as_str().map(str::to_owned),
                authors: fields.get("author").map(|_| strings(&fields, "author")),
                publication: fields["venue"].as_str().map(str::to_owned),
                doi: fields["doi"].as_str().map(str::to_owned),
                arxiv_id: fields["arxiv"].as_str().map(str::to_owned),
                date: fields["date"].as_str().map(str::to_owned),
                ..Default::default()
            };
            if flag(a, "dry_run") {
                let row = papers::preview_meta_checked(
                    vault,
                    &r.path,
                    &patch,
                    fields["state"].as_str().map(|s| s == "read"),
                    fields["status"].as_str(),
                    check,
                )?;
                let mut out = detail(vault, &row, internal)?;
                out["preview"] = json!(true);
                return Ok(out);
            }
            let row = papers::update_meta_checked(
                vault,
                &r.path,
                &patch,
                fields["state"].as_str().map(|s| s == "read"),
                fields["status"].as_str(),
                check,
            )?;
            detail(vault, &row, internal)
        }
        "paper_tag_add" | "paper_tag_remove" | "paper_tag_set" => {
            let tags = strings(a, "tags");
            let parsed = tags
                .iter()
                .map(|s| papers::parse_tag_spec(s))
                .collect::<Result<Vec<_>>>()?;
            if parsed.iter().any(|t| papers::is_internal_tag_name(&t.name)) {
                return Err(usage("Internal tags cannot be edited"));
            }
            let row = match name {
                "paper_tag_add" => papers::add_tags(vault, &r.path, &parsed)?,
                "paper_tag_remove" => papers::remove_tags(vault, &r.path, &tags)?,
                _ => papers::set_user_tags_checked(vault, &r.path, &parsed, check)?,
            };
            detail(vault, &row, internal)
        }
        "paper_regions" => regions(vault, &r.path, a),
        _ => Err(usage("Unknown paper operation")),
    }
}
pub(crate) fn regions(vault: &Path, path: &str, a: &Value) -> Result<Value> {
    let root = vault.canonicalize()?;

    for suffix in ["source/layout.json", "source/layout-index.json"] {
        let asset = vault.join(path).join(suffix);
        if asset.exists() && !asset.canonicalize()?.starts_with(&root) {
            return Err(AppError::domain(
                "permission_denied",
                "Layout outside vault",
            ));
        }
    }
    let out = layout_index::list_regions(
        vault,
        path,
        &strings(a, "kind"),
        Some(a["min_score"].as_f64().unwrap_or(0.3)),
    )?;
    let rev = evidence::page_revision(vault, path)?;
    let mut items = Vec::new();
    for region in out.items {
        if a["page"].as_u64().is_some_and(|p| p != region.page as u64) {
            continue;
        }
        let locator = json!({"page":region.page,"region":region.id});
        let cite = evidence::make_citation(vault, path, &rev, "body", &locator)?;
        let round4 = |v: f64| (v * 10_000.0).round() / 10_000.0;
        let mut item = json!({
            "region": region.id,
            "kind": region.kind,
            "page": region.page,
            "box": [
                round4(region.bbox.x),
                round4(region.bbox.y),
                round4(region.bbox.w),
                round4(region.bbox.h)
            ],
            "score": round4(region.score),
            "cite": cite
        });
        let title = region.title.or(if region.kind == "section" {
            region.text
        } else {
            None
        });
        if let Some(title) = title {
            item["title"] = json!(title.chars().take(96).collect::<String>());
        }
        if let Some(anchor) = region.anchor {
            item["anchor"] = json!(anchor);
        }
        items.push(item);
    }
    paginate(vault, a, items)
}

pub(super) async fn export(host: &dyn OperationHost, vault: &Path, a: &Value) -> Result<Value> {
    let selected = a
        .get("paper")
        .map(|_| {
            strings(a, "paper")
                .iter()
                .map(|source| paper::resolve_paper(vault, source))
                .collect::<Result<Vec<_>>>()
        })
        .transpose()?;
    export_selection(
        vault,
        selected,
        a["folder"].as_str().map(str::to_owned),
        flag(a, "flat"),
        &strings(a, "tag"),
        a["format"].as_str().unwrap_or("bibtex"),
        a["style"].as_str(),
        host.translator_url().as_deref(),
    )
    .await
}

/// Export already resolved records, a folder scope, or the full catalog.
/// Paper refs, folder and tags intersect; the folder scope applies
/// recursively unless `flat`. The caller must check the Vault scope before
/// resolving records. Returns the full export result (content + preflight
/// report) as JSON for CLI `--json` and MCP.
#[allow(clippy::too_many_arguments)]
pub async fn export_selection(
    vault: &Path,
    selected: Option<Vec<PaperRecord>>,
    folder: Option<String>,
    flat: bool,
    tags: &[String],
    format: &str,
    style: Option<&str>,
    translator_url: Option<&str>,
) -> Result<Value> {
    use crate::features::paper::export::{self, ExportSelection};
    let selection = match (&selected, &folder) {
        (Some(rows), _) => ExportSelection::Paths {
            paths: rows.iter().map(|r| r.path.clone()).collect(),
        },
        (None, Some(folder)) => ExportSelection::Folder {
            path: folder.clone(),
            recursive: !flat,
        },
        (None, None) => ExportSelection::All,
    };
    let mut rows = export::resolve_selection(vault, &selection)?;
    if let (Some(_), Some(folder)) = (&selected, &folder) {
        // Explicit paper refs and the folder scope intersect.
        rows.retain(|r| export::path_in_folder_scope(&r.path, folder, !flat));
    }
    let mut seen = HashSet::new();
    rows.retain(|row| {
        seen.insert(row.path.clone())
            && tags
                .iter()
                .all(|tag| row.tags.iter().any(|t| t.name.eq_ignore_ascii_case(tag)))
    });
    let result = zotero::io::export_rows(&rows, &selection, format, style, translator_url).await?;
    serde_json::to_value(result).map_err(|e| AppError::message(format!("export result: {e}")))
}

pub(super) async fn network(
    host: &dyn OperationHost,
    vault: &Path,
    name: &str,
    a: &Value,
) -> Result<Value> {
    if name == "paper_import" {
        let parent =
            import::normalize_parent_dir(a["into"].as_str().unwrap_or(&host.parent_dir()))?;
        files::reject_segments(&parent)?;
        let root = vault.canonicalize()?;
        let probe = format!("{parent}/import-target");
        files::require_canonical(
            &root,
            &probe,
            &files::contained_write_target(&root, &probe)?,
        )?;
        let args = LookupImportArgs {
            vault_path: vault.to_string_lossy().into_owned(),
            parent_dir: parent,
            text: text(a, "identifier")?.into(),
            translator_base_url: host.translator_url(),
            task_id: None,
        };
        let ctx = host.import_context();
        let r = import::import_by_identifier_with_progress(
            args,
            ctx.app.as_ref(),
            ctx.caps.as_ref(),
            NoteShellMode::parse(&host.paper_note_mode()),
        )
        .await?;
        host.after_import(vault, &r.preparation);
        let outcome = match r.status {
            Some(
                import::paper_import::CommitStatus::Deduped
                | import::paper_import::CommitStatus::Skipped,
            ) => "existing",
            _ => "created",
        };
        return Ok(
            json!({"items":[{"id":r.id,"path":r.path,"outcome":outcome,"message":r.asset_messages.join("\n")}]}),
        );
    }
    if name == "paper_search" {
        let query = text(a, "query")?;
        if query.trim().is_empty() {
            return Err(usage("query must not be empty"));
        }
        let scope = search_scope(a["scope"].as_str().unwrap_or("all"))?;
        let limit = a["limit"].as_u64().unwrap_or(10).clamp(1, 50) as usize;
        let candidates = import::search_papers(query, scope, limit).await?;
        let items = candidates
            .into_iter()
            .map(|c| serde_json::to_value(c).unwrap_or_default())
            .collect::<Vec<_>>();
        return Ok(json!({"items":items}));
    }
    let query = discover::DiscoverQuery {
        keywords: strings(a, "keyword"),
        keyword_match: serde_json::from_value(a.get("match").cloned().unwrap_or(json!("all")))?,
        categories: strings(a, "category"),
        since: a["since"].as_str().map(str::to_owned),
        until: a["until"].as_str().map(str::to_owned),
        top: Some(a["limit"].as_u64().unwrap_or(20) as usize),
        max_candidates: Some(a["candidates"].as_u64().unwrap_or(100) as usize),
        semantic_weight: a["semantic_weight"].as_f64().map(|w| w as f32),
    };
    if query.top > query.max_candidates
        || query
            .since
            .as_ref()
            .zip(query.until.as_ref())
            .is_some_and(|(s, u)| s > u)
    {
        return Err(usage("Check the date range and candidate limits"));
    }
    let embeddings = if a["rank"] == "hybrid" {
        let profiles: Value = serde_json::from_reader(
            fs::File::open(crate::paths::agentero_config_dir().join("embedding-profiles.json"))
                .map_err(|_| {
                    AppError::domain(
                        "profile_not_found",
                        "Configure embedding-profiles.json in the Agentero config directory",
                    )
                })?,
        )?;
        let profile = &profiles[text(a, "embedding_profile")?];
        Some(EmbeddingConfig {
            base_url: text(profile, "base_url")?.into(),
            model: text(profile, "model")?.into(),
            api_key: profile["api_key"].as_str().map(str::to_owned),
        })
    } else {
        None
    };
    let excluded = if flag(a, "include_known") || vault.as_os_str().is_empty() {
        Default::default()
    } else {
        discover::known_arxiv_ids(vault)?
    };
    let result = discover::discover_arxiv(&query, &excluded, embeddings.as_ref()).await?;
    Ok(
        json!({"items":result.items.into_iter().map(|i|json!({"identifier":i.arxiv_id,"title":i.title,"authors":i.authors,"abstract":i.abstract_text,"url":i.url,"score":i.score})).collect::<Vec<_>>()}),
    )
}

/// Map the `paper search --scope` value onto the source set. Pure so the
/// accepted vocabulary is unit-testable; unknown scopes are usage errors
/// (the input schema also enumerates them).
fn search_scope(raw: &str) -> Result<SourceScope> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "all" => Ok(SourceScope::All),
        "scholarly" => Ok(SourceScope::Scholarly),
        "open-access" | "open_access" | "openaccess" => Ok(SourceScope::OpenAccess),
        "biomedical" => Ok(SourceScope::Biomedical),
        other => Err(usage(format!("unknown scope: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::paper::catalog::papers::PaperRecord;

    #[test]
    fn paper_search_scope_maps_the_documented_vocabulary() {
        assert_eq!(search_scope("all").unwrap(), SourceScope::All);
        assert_eq!(search_scope("").unwrap(), SourceScope::All);
        assert_eq!(search_scope("scholarly").unwrap(), SourceScope::Scholarly);
        assert_eq!(
            search_scope("Open-Access").unwrap(),
            SourceScope::OpenAccess
        );
        assert_eq!(search_scope("biomedical").unwrap(), SourceScope::Biomedical);
        assert!(search_scope("preprint").is_err());
        // The cli.json / mcp.json vocabulary and the pure mapper agree.
        let cli = serde_json::from_str::<serde_json::Value>(crate::ops::CLI_INTERFACE_JSON)
            .expect("valid CLI descriptor");
        let args = cli
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["path"] == "paper search")
            .expect("paper search entry")["args"]
            .as_array()
            .unwrap();
        let scope_arg = args.iter().find(|arg| arg["name"] == "scope").unwrap();
        for choice in scope_arg["choices"].as_array().unwrap() {
            assert!(
                search_scope(choice.as_str().unwrap()).is_ok(),
                "cli.json scope choice {choice} must map"
            );
        }
    }

    /// End-to-end through the shared op pipeline (input validation,
    /// execution, output-schema check) with the offline local formats —
    /// this is the contract GUI / CLI / MCP share.
    #[tokio::test]
    async fn paper_export_op_folder_text_and_report_match_contract() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        std::fs::create_dir_all(vault.join("papers/nlp/one")).unwrap();
        std::fs::create_dir_all(vault.join("papers/other/two")).unwrap();
        let mut one = PaperRecord::local_pdf("one".into(), "Attention Is All You Need".into())
            .at_path("papers/nlp/one");
        one.authors = vec!["Ashish Vaswani".into()];
        one.year = Some(2017);
        papers::upsert_paper(vault, &one).unwrap();
        let mut two =
            PaperRecord::local_pdf("two".into(), "GPT".into()).at_path("papers/other/two");
        two.authors = vec!["Alec Radford".into()];
        two.year = Some(2019);
        papers::upsert_paper(vault, &two).unwrap();

        let out = run_local(
            vault,
            "paper_export",
            serde_json::json!({ "folder": "papers/nlp", "format": "bibtex" }),
            None,
        )
        .await
        .unwrap();
        assert_eq!(out["count"], 1);
        assert!(out["content"]
            .as_str()
            .unwrap()
            .contains("vaswani2017attention"));
        assert_eq!(out["report"]["exportable"], 1);
        assert!(out["filename"]
            .as_str()
            .unwrap()
            .starts_with("papers-nlp-2"));

        let out = run_local(
            vault,
            "paper_export",
            serde_json::json!({
                "folder": "papers/nlp",
                "format": "text",
                "style": "gbt7714"
            }),
            None,
        )
        .await
        .unwrap();
        assert!(out["content"].as_str().unwrap().contains("VASWANI A"));
        assert_eq!(out["format"], "text");

        // Unknown style is rejected by the input schema (enum) before the
        // handler runs — the CLI's raw path covers the handler message.
        let err = run_local(
            vault,
            "paper_export",
            serde_json::json!({ "format": "text", "style": "ieee" }),
            None,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("style"));
    }
}
