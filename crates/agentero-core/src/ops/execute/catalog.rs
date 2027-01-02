use super::*;
use crate::features::paper::catalog::papers as paper;
use crate::features::paper::{
    catalog::{
        papers::{self, PaperMetaPatch, PaperRecord},
        properties::{self, PropertyOption},
    },
    import::{self, LookupImportArgs, NoteShellMode},
};
use crate::features::pdf::layout_index;
use crate::features::scholar_api::search::SourceScope;
use crate::features::scholar_api::{SearchQuery, SearchSort, YearRange};
use crate::features::zotero;
use std::collections::HashSet;

use evidence::{paper_brief as brief, paper_detail as detail};
pub(super) fn execute(
    vault: &Path,
    name: &str,
    a: &Value,
    changed_fields: &mut Option<Vec<&'static str>>,
) -> Result<Value> {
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
    if name == "paper_property_list" {
        let paper_record = match a["paper"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(paper::resolve_paper(vault, raw)?),
            None => None,
        };
        let props = properties::list_properties(vault)?;
        let items: Vec<Value> = props
            .into_iter()
            .map(|prop| {
                let value = paper_record
                    .as_ref()
                    .and_then(|r| r.custom_props.get(&prop.id).cloned());
                let options: Vec<Value> = prop
                    .options
                    .into_iter()
                    .map(|opt| {
                        json!({
                            "id": opt.id,
                            "name": opt.name,
                            "color": opt.color,
                        })
                    })
                    .collect();
                json!({
                    "id": prop.id,
                    "name": prop.name,
                    "type": prop.property_type,
                    "order_index": prop.order_index,
                    "options": options,
                    "value": value,
                })
            })
            .collect();
        return Ok(json!({ "items": items }));
    }
    if name == "paper_property_create" {
        let prop_name = text(a, "name")?;
        let prop_type = a["type"]
            .as_str()
            .unwrap_or(properties::PROPERTY_TYPE_SELECT);
        let options = strings(a, "options")
            .into_iter()
            .map(|opt_name| PropertyOption {
                id: String::new(),
                name: opt_name,
                color: None,
            })
            .collect();
        let created = properties::create_property(vault, prop_name, prop_type, options)
            .map_err(|e| usage(e.to_string()))?;
        let out_options: Vec<Value> = created
            .options
            .into_iter()
            .map(|opt| {
                json!({
                    "id": opt.id,
                    "name": opt.name,
                    "color": opt.color,
                })
            })
            .collect();
        return Ok(json!({
            "id": created.id,
            "name": created.name,
            "type": created.property_type,
            "order_index": created.order_index,
            "options": out_options,
        }));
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
            let preview = flag(a, "dry_run");
            let state = fields["state"].as_str().map(|s| s == "read");
            let status = fields["status"].as_str();
            // Compare the record used for the revision check. A successful save
            // stamps updated_at even when the requested fields already match.
            let mut before = None;
            let check_update = |current: &PaperRecord| {
                check(current)?;
                before = Some(current.clone());
                Ok(())
            };
            let row = if preview {
                papers::preview_meta_checked(vault, &r.path, &patch, state, status, check_update)?
            } else {
                papers::update_meta_checked(vault, &r.path, &patch, state, status, check_update)?
            };
            if let Some(old) = before {
                let changes = [
                    ("state", old.is_read != row.is_read),
                    ("title", old.title != row.title),
                    ("authors", old.authors != row.authors),
                    ("venue", old.publication != row.publication),
                    ("date", old.date != row.date),
                    ("doi", old.doi != row.doi),
                    ("arxiv", old.arxiv_id != row.arxiv_id),
                    ("status", old.status != row.status),
                ];
                *changed_fields = Some(
                    changes
                        .into_iter()
                        .filter_map(|(k, changed)| changed.then_some(k))
                        .collect(),
                );
            }
            let mut out = detail(vault, &row, internal)?;
            if preview {
                out["preview"] = json!(true);
            }
            Ok(out)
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
        "paper_property_set" => {
            check(&r)?;
            let prop_ref = text(a, "property")?.trim();
            let props = properties::list_properties(vault)?;
            let prop = props
                .into_iter()
                .find(|p| p.id == prop_ref || p.name.eq_ignore_ascii_case(prop_ref))
                .ok_or_else(|| usage(format!("Property not found: {prop_ref}")))?;
            let clear = flag(a, "clear");
            let raw_val = a["value"].as_str().map(str::trim).filter(|s| !s.is_empty());
            if clear && raw_val.is_some() {
                return Err(usage("Cannot pass value and clear together"));
            }
            let (updated_prop, updated_paper, next_val, next_label) = match raw_val {
                None => {
                    let row = properties::set_paper_property(vault, &r.path, &prop.id, None)
                        .map_err(|e| usage(e.to_string()))?;
                    (prop, row, None, None)
                }
                Some(v) if prop.property_type == properties::PROPERTY_TYPE_TEXT => {
                    let row = properties::set_paper_property(vault, &r.path, &prop.id, Some(v))
                        .map_err(|e| usage(e.to_string()))?;
                    (prop, row, Some(v.to_string()), Some(v.to_string()))
                }
                Some(v) => {
                    if let Some(opt) = prop
                        .options
                        .iter()
                        .find(|o| o.id == v || o.name.eq_ignore_ascii_case(v))
                    {
                        let row =
                            properties::set_paper_property(vault, &r.path, &prop.id, Some(&opt.id))
                                .map_err(|e| usage(e.to_string()))?;
                        (
                            prop.clone(),
                            row,
                            Some(opt.id.clone()),
                            Some(opt.name.clone()),
                        )
                    } else if flag(a, "create_option") {
                        let (next_prop, row) =
                            properties::create_option_and_set(vault, &r.path, &prop.id, v, None)
                                .map_err(|e| usage(e.to_string()))?;
                        let (opt_id, opt_name) = next_prop
                            .options
                            .iter()
                            .find(|o| o.name.eq_ignore_ascii_case(v))
                            .map(|o| (Some(o.id.clone()), Some(o.name.clone())))
                            .unwrap_or((None, None));
                        (next_prop, row, opt_id, opt_name)
                    } else {
                        let available = prop
                            .options
                            .iter()
                            .map(|o| o.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(usage(format!(
                            "Option \"{v}\" does not exist in property \"{}\". Available: [{available}]. Pass create_option: true to create it.",
                            prop.name
                        )));
                    }
                }
            };
            let next_rev = hash(&serde_json::to_vec(&updated_paper)?);
            Ok(json!({
                "paper": updated_paper.path,
                "property_id": updated_prop.id,
                "property_name": updated_prop.name,
                "type": updated_prop.property_type,
                "value": next_val,
                "value_label": next_label,
                "revision": next_rev,
            }))
        }
        "paper_regions" => regions(vault, &r.path, a),
        "paper_render" => render(vault, &r.path, a),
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
    let paper_abs = vault.join(path);
    if paper_abs.join("source/layout-index.json").is_file() {
        // Automatically backfill missing region PNGs (e.g. legacy papers or devices
        // that excluded region images from sync). Degrades gracefully on warning.
        match crate::features::pdf::layout_images::sync_layout_index_images(&paper_abs, false) {
            Ok(report) => {
                for warning in report.warnings {
                    log::warn!(target: "agentero::layout", "{warning}");
                }
            }
            Err(err) => {
                log::warn!(target: "agentero::layout", "layout image backfill failed: {err}");
            }
        }
    }
    let out = layout_index::list_regions(
        vault,
        path,
        &strings(a, "kind"),
        Some(a["min_score"].as_f64().unwrap_or(0.3)),
    )?;
    let mut citations = evidence::PaperCitations::new(vault, path)?;
    let mut items = Vec::new();
    for region in out.items {
        if a["page"].as_u64().is_some_and(|p| p != region.page as u64) {
            continue;
        }
        let locator = json!({"page":region.page,"region":region.id});
        let cite = citations.cite_body(&locator)?;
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
        let is_section = region.kind == "section";
        let full_title = region.title.or(if is_section { region.text } else { None });
        if let Some(title) = full_title {
            item["title"] = json!(title.chars().take(96).collect::<String>());
            if !is_section {
                item["caption"] = json!(title.chars().take(1000).collect::<String>());
            }
        }
        if let Some(anchor) = region.anchor {
            item["anchor"] = json!(anchor);
        }
        if let Some(img_rel) = region.image.as_deref() {
            if crate::features::pdf::layout_images::existing_region_image_file(&paper_abs, img_rel)
            {
                item["image"] = json!(format!("{path}/{img_rel}"));
            }
        }
        items.push(item);
    }
    paginate(vault, a, items)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) fn render(vault: &Path, path: &str, a: &Value) -> Result<Value> {
    let root = vault.canonicalize()?;
    let paper_abs = vault.join(path);
    let caps = crate::features::paper::capabilities::probe_paper_caps(&paper_abs);
    let Some(pdf_abs) = caps.pdf_path else {
        return Err(AppError::domain(
            "asset_missing",
            format!("no local PDF found for {path}"),
        ));
    };
    let canonical_pdf = pdf_abs.canonicalize()?;
    if !canonical_pdf.starts_with(&root) {
        return Err(AppError::domain("permission_denied", "PDF outside vault"));
    }
    let pdf_rel = canonical_pdf
        .strip_prefix(&root)
        .map_err(|_| AppError::domain("permission_denied", "PDF outside vault"))?
        .to_string_lossy()
        .replace('\\', "/");

    let padding = a["padding"].as_f64().unwrap_or(0.0) as f32;
    let max_px = a["max_px"].as_u64().map(|v| v as u32);

    let (page, crop, meta_region, meta_kind, meta_title) = if let Some(region_id) =
        a["region"].as_str()
    {
        for suffix in ["source/layout.json", "source/layout-index.json"] {
            let asset = paper_abs.join(suffix);
            if asset.exists() && !asset.canonicalize()?.starts_with(&root) {
                return Err(AppError::domain(
                    "permission_denied",
                    "Layout outside vault",
                ));
            }
        }
        let found = layout_index::get_region(vault, path, region_id)?.item;
        let raw_box = [
            found.bbox.x as f32,
            found.bbox.y as f32,
            found.bbox.w as f32,
            found.bbox.h as f32,
        ];
        let padded = crate::features::pdf::render::validate_and_pad_crop(raw_box, padding)?;
        (
            found.page,
            Some(padded),
            Some(found.id),
            Some(found.kind),
            found.title,
        )
    } else {
        let page = a["page"]
            .as_u64()
            .ok_or_else(|| usage("Provide either region or page"))? as u32;
        let crop = if let Some(arr) = a["box"].as_array() {
            if arr.len() != 4 {
                return Err(usage("box must be [x, y, w, h]"));
            }
            let coords = [
                arr[0].as_f64().ok_or_else(|| usage("invalid box x"))? as f32,
                arr[1].as_f64().ok_or_else(|| usage("invalid box y"))? as f32,
                arr[2].as_f64().ok_or_else(|| usage("invalid box w"))? as f32,
                arr[3].as_f64().ok_or_else(|| usage("invalid box h"))? as f32,
            ];
            Some(crate::features::pdf::render::validate_and_pad_crop(
                coords, padding,
            )?)
        } else {
            None
        };
        (page, crop, None, None, None)
    };

    let pdf_bytes = std::fs::read(&canonical_pdf)?;
    let rendered = crate::features::pdf::render::render_page_png(&pdf_bytes, page, crop, max_px)?;
    let locator = match &meta_region {
        Some(region_id) => json!({"page": rendered.page, "region": region_id}),
        None => json!({"page": rendered.page}),
    };
    let cite = evidence::current_citation(vault, path, "body", &locator)?;
    let round4 = |v: f32| ((v as f64) * 10_000.0).round() / 10_000.0;
    let mut out = json!({
        "paper": path,
        "pdf": pdf_rel,
        "page": rendered.page,
        "page_count": rendered.page_count,
        "width": rendered.width,
        "height": rendered.height,
        "bytes": rendered.png.len(),
        "mime_type": "image/png",
        "cite": cite,
        "pdf_link": format!("{pdf_rel}#page={}", rendered.page),
        "data_base64": rendered.to_base64(),
    });
    if let Some([x, y, w, h]) = crop {
        out["box"] = json!([round4(x), round4(y), round4(w), round4(h)]);
    }
    if let Some(region_id) = meta_region {
        out["region"] = json!(region_id);
    }
    if let Some(kind) = meta_kind {
        out["kind"] = json!(kind);
    }
    if let Some(title) = meta_title {
        out["title"] = json!(title);
    }
    Ok(out)
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn render(_vault: &Path, _path: &str, _a: &Value) -> Result<Value> {
    Err(AppError::domain(
        "host_unavailable",
        "PDF rendering requires a desktop host",
    ))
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
        let layout_status =
            crate::features::pdf::layout_region::inspect_layout_status(vault, &r.path).status;
        let outcome = match r.status {
            Some(
                import::paper_import::CommitStatus::Deduped
                | import::paper_import::CommitStatus::Skipped,
            ) => "existing",
            _ => "created",
        };
        return Ok(
            json!({"items":[{"id":r.id,"path":r.path,"outcome":outcome,"message":r.asset_messages.join("\n"),"layout_status":layout_status}]}),
        );
    }
    if name == "paper_search" {
        let query = text(a, "query")?;
        if query.trim().is_empty() {
            return Err(usage("query must not be empty"));
        }
        let scope = search_scope(a["scope"].as_str().unwrap_or("all"))?;
        let limit = a["limit"].as_u64().unwrap_or(10).clamp(1, 50) as usize;
        let year = match a["year"].as_str() {
            Some(raw) => YearRange::parse(raw).map_err(usage)?,
            None => YearRange::default(),
        };
        let sort = SearchSort::parse(a["sort"].as_str().unwrap_or("relevance")).map_err(usage)?;
        let open_access = flag(a, "open_access");
        let min_citations = a["min_citations"].as_u64();
        let venue = a["venue"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let author = a["author"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let request = SearchQuery {
            query: query.to_string(),
            limit,
            year,
            sort,
            open_access,
            min_citations,
            venue,
            author,
        };
        let candidates = import::search_papers_with_options(&request, scope).await?;
        let items = candidates
            .into_iter()
            .map(|c| serde_json::to_value(c).unwrap_or_default())
            .collect::<Vec<_>>();
        return Ok(json!({"items":items}));
    }
    Err(AppError::domain("unknown_tool", "Unknown network tool"))
}

/// Shared `paper_analyze` executor for CLI and MCP.
///
/// Mirrors desktop `settings.json` for both body parsing (`layout.parserBackend`)
/// and layout analysis (`layout.backend`). When `target` is `all`, one side
/// failing still returns the other side's result with `partial: true`; when
/// every requested target fails, returns an `Err`.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) async fn analyze(host: &dyn OperationHost, vault: &Path, a: &Value) -> Result<Value> {
    use crate::features::paper::analyze::{body_engines, parse as pdf_parse};
    use crate::features::pdf::layout_analyze::AnalyzeLayoutArgs;
    let r = paper::resolve_paper(vault, text(a, "paper")?)?;
    let root = vault.canonicalize()?;
    let dir = root.join(&r.path);
    if !dir.canonicalize()?.starts_with(&root) {
        return Err(AppError::domain(
            "permission_denied",
            "Paper path outside vault",
        ));
    }
    let target = a["target"].as_str().unwrap_or("all");
    let wants_body = matches!(target, "all" | "body");
    let wants_layout = matches!(target, "all" | "layout");
    let refresh = flag(a, "refresh");

    // Sync body-parse engine configuration from the desktop settings.json
    // so CLI/MCP pick the exact same backend and credentials as the app.
    if wants_body {
        let store = crate::features::settings::AppSettingsStore::load();
        body_engines::refresh_parser_config(&store);
    }

    let mut assets = Vec::new();
    let mut body_ok = false;
    let mut body_failed = false;
    let mut body_err: Option<AppError> = None;

    if wants_body {
        if crate::features::paper::capabilities::has_local_tex(&dir) {
            if target == "body" {
                return Err(AppError::message(
                    "paper has TeX source; PAPER.md is optional — not forcing liteparse",
                ));
            }
            assets.push(json!({
                "id": "body",
                "outcome": "skipped",
                "message": "paper has TeX source; PAPER.md is optional"
            }));
        } else if !crate::features::paper::capabilities::has_local_pdf(&dir) {
            let err = AppError::domain(
                "asset_missing",
                "no local PDF to parse; run paper download first",
            );
            body_failed = true;
            assets.push(json!({
                "id": "body",
                "outcome": "failed",
                "message": err.to_string(),
            }));
            body_err = Some(err);
        } else if refresh && dir.join("PAPER.md").is_file() {
            let generated = fs::read_to_string(dir.join("source/.paper-md-revision")).ok();
            let current = evidence::content_revision(&fs::read(dir.join("PAPER.md"))?);
            if generated.as_deref() != Some(current.as_str()) {
                let err = AppError::domain(
                    "revision_conflict",
                    "PAPER.md contains untracked edits; preserve it before extracting a new body",
                );
                body_failed = true;
                assets.push(json!({
                    "id": "body",
                    "outcome": "failed",
                    "message": err.to_string(),
                }));
                body_err = Some(err);
            }
        }
        if !body_failed && !crate::features::paper::capabilities::has_local_tex(&dir) {
            let result = pdf_parse::parse_paper_body(
                pdf_parse::PaperParseBodyArgs {
                    vault_path: vault.to_string_lossy().into_owned(),
                    path: r.path.clone(),
                    force: refresh,
                    task_id: None,
                },
                None,
            )
            .await;
            match result {
                Ok(parsed) => {
                    if let Some(message) = parsed.error {
                        body_failed = true;
                        assets.push(json!({
                            "id": "body",
                            "outcome": "failed",
                            "message": message,
                        }));
                        body_err = Some(AppError::message(message));
                    } else if !dir.join("PAPER.md").is_file() {
                        let msg = parsed.messages.join("\n");
                        body_failed = true;
                        assets.push(json!({
                            "id": "body",
                            "outcome": "failed",
                            "message": msg,
                        }));
                        body_err = Some(AppError::message(msg));
                    } else {
                        body_ok = true;
                        assets.push(json!({
                            "id": "body",
                            "path": format!("{}/PAPER.md", r.path),
                            "outcome": "available",
                        }));
                    }
                }
                Err(err) => {
                    body_failed = true;
                    assets.push(json!({
                        "id": "body",
                        "outcome": "failed",
                        "message": err.to_string(),
                    }));
                    body_err = Some(err);
                }
            }
        }
    }

    let mut layout_ok = false;
    let mut layout_failed = false;
    let mut layout_err: Option<AppError> = None;

    if wants_layout {
        let mut options = AnalyzeLayoutArgs::new(vault.to_path_buf(), r.path.clone());
        options.provider = a["provider"].as_str().map(str::to_owned);
        options.force = refresh;
        options.pages = a["pages"].as_array().map(|items| {
            items
                .iter()
                .filter_map(Value::as_u64)
                .map(|n| n.saturating_sub(1) as u32)
                .collect()
        });
        match host.analyze_layout(options).await {
            Ok(outcome) => {
                layout_ok = true;
                assets.push(json!({
                    "id": "layout",
                    "path": outcome.sidecar_path,
                    "outcome": "available",
                }));
                assets.push(json!({
                    "id": "regions",
                    "path": outcome.index_path,
                    "outcome": "available",
                }));
            }
            Err(err) => {
                layout_failed = true;
                assets.push(json!({
                    "id": "layout",
                    "outcome": "failed",
                    "message": err.to_string(),
                }));
                layout_err = Some(err);
            }
        }
    }

    let any_ok = body_ok || layout_ok;
    let any_failed = body_failed || layout_failed;
    if !any_ok && any_failed {
        return Err(layout_err
            .or(body_err)
            .unwrap_or_else(|| AppError::message("analysis failed")));
    }
    let layout_status = crate::features::pdf::layout_region::inspect_layout_status(vault, &r.path);
    let mut out = json!({
        "paper": r.path,
        "assets": assets,
        "layout": layout_status,
    });
    if any_failed {
        out["partial"] = json!(true);
    }
    Ok(out)
}

/// Map the `paper search --scope` value onto the source set. Pure so the
/// accepted vocabulary is unit-testable; unknown scopes are usage errors
/// (the input schema also enumerates them).
fn search_scope(raw: &str) -> Result<SourceScope> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "all" => Ok(SourceScope::All),
        "openalex" => Ok(SourceScope::OpenAlex),
        "scholarly" => Ok(SourceScope::Scholarly),
        "open-access" | "open_access" | "openaccess" => Ok(SourceScope::OpenAccess),
        "preprint" | "arxiv" => Ok(SourceScope::Preprint),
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
        assert_eq!(search_scope("openalex").unwrap(), SourceScope::OpenAlex);
        assert_eq!(search_scope("scholarly").unwrap(), SourceScope::Scholarly);
        assert_eq!(
            search_scope("Open-Access").unwrap(),
            SourceScope::OpenAccess
        );
        assert_eq!(search_scope("preprint").unwrap(), SourceScope::Preprint);
        assert_eq!(search_scope("arxiv").unwrap(), SourceScope::Preprint);
        assert_eq!(search_scope("biomedical").unwrap(), SourceScope::Biomedical);
        assert!(search_scope("unknown-db").is_err());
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
        let sort_arg = args.iter().find(|arg| arg["name"] == "sort").unwrap();
        for choice in sort_arg["choices"].as_array().unwrap() {
            assert!(
                SearchSort::parse(choice.as_str().unwrap()).is_ok(),
                "cli.json sort choice {choice} must map"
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
