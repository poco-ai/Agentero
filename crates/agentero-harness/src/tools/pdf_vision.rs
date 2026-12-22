//! Multimodal PDF page and region rendering tool (`pdf_render_page`).
//!
//! Renders a full page or a normalized `[x, y, w, h]` figure/table/formula
//! region (or a `region` id from `paper_regions` / an `agentero://cite/…` URI)
//! to a high-DPI PNG via the bundled PDFium engine and returns it as a
//! `ContentPart::Image` so vision-capable models can inspect visual evidence.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput};
use crate::llm::ContentPart;
use agentero_core::features::{
    evidence,
    paper::{
        capabilities::find_local_pdf,
        catalog::papers::{self, PaperRefLookup},
    },
    pdf::{layout_index, render::render_page_png},
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const MAX_PDF_BYTES: u64 = 150 * 1024 * 1024;

pub struct PdfRenderPageTool;

struct ResolvedPdf {
    pdf_path: PathBuf,
    display: String,
    paper_rel: Option<String>,
    default_page: Option<u32>,
    default_region: Option<String>,
}

fn resolve_pdf_source(ctx: &ToolContext, raw_source: &str) -> Result<ResolvedPdf, String> {
    let source = raw_source.trim();
    if source.is_empty() {
        return Err("missing required argument `source`".into());
    }

    if source.starts_with("agentero://cite/") {
        let vault = ctx
            .vault
            .as_deref()
            .ok_or("citation URIs require a Vault-bound session")?;
        let (rel, locator) =
            evidence::resolve_citation(vault, source).map_err(|e| e.to_string())?;
        let default_page = locator["page"].as_u64().and_then(|p| u32::try_from(p).ok());
        let default_region = locator["region"].as_str().map(str::to_string);
        let mut resolved = resolve_in_vault_or_cwd(ctx, &rel)?;
        resolved.default_page = default_page;
        resolved.default_region = default_region;
        return Ok(resolved);
    }

    resolve_in_vault_or_cwd(ctx, source)
}

fn resolve_in_vault_or_cwd(ctx: &ToolContext, source: &str) -> Result<ResolvedPdf, String> {
    if let Some(vault) = ctx.vault.as_deref() {
        // 1. Catalog paper reference (paper id, citekey or paper folder path).
        if let Ok(lookup) = papers::lookup_paper_ref(vault, source) {
            match lookup {
                PaperRefLookup::Found(record) => {
                    let folder = vault.join(&record.path);
                    let pdf_path = find_local_pdf(&folder)
                        .ok_or_else(|| format!("paper `{}` has no local PDF", record.path))?;
                    return Ok(ResolvedPdf {
                        display: record.path.clone(),
                        pdf_path,
                        paper_rel: Some(record.path),
                        default_page: None,
                        default_region: None,
                    });
                }
                PaperRefLookup::Ambiguous(paths) => {
                    return Err(format!(
                        "ambiguous paper `{source}`; choose one of: {}",
                        paths.join(", ")
                    ));
                }
                PaperRefLookup::NotFound => {}
            }
        }

        // 2. Direct Vault-relative `.pdf` file or paper directory.
        let candidate = super::normalize(&vault.join(source.replace('\\', "/")));
        if candidate.is_dir() {
            if let Some(pdf_path) = find_local_pdf(&candidate) {
                let rel = candidate
                    .strip_prefix(vault)
                    .ok()
                    .map(|p| p.to_string_lossy().replace('\\', "/"));
                return Ok(ResolvedPdf {
                    display: rel.clone().unwrap_or_else(|| ctx.display(&pdf_path)),
                    pdf_path,
                    paper_rel: rel,
                    default_page: None,
                    default_region: None,
                });
            }
        } else if candidate.is_file() {
            let rel = candidate
                .strip_prefix(vault)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"));
            return Ok(ResolvedPdf {
                display: rel.unwrap_or_else(|| ctx.display(&candidate)),
                pdf_path: candidate,
                paper_rel: None,
                default_page: None,
                default_region: None,
            });
        }
    }

    // 3. Path relative to cwd (or absolute path).
    let candidate = ctx.resolve(source);
    if candidate.is_dir() {
        if let Some(pdf_path) = find_local_pdf(&candidate) {
            return Ok(ResolvedPdf {
                display: ctx.display(&pdf_path),
                pdf_path,
                paper_rel: None,
                default_page: None,
                default_region: None,
            });
        }
    }
    if candidate.is_file() {
        return Ok(ResolvedPdf {
            display: ctx.display(&candidate),
            pdf_path: candidate,
            paper_rel: None,
            default_page: None,
            default_region: None,
        });
    }

    Err(format!("PDF source `{source}` not found"))
}

fn parse_box(value: &Value) -> Result<Option<[f32; 4]>, String> {
    if value.is_null() {
        return Ok(None);
    }
    if let Some(arr) = value.as_array() {
        if arr.len() != 4 {
            return Err(
                "`box` must be a 4-number array `[x, y, w, h]` in normalized 0..1 coordinates"
                    .into(),
            );
        }
        let mut out = [0.0f32; 4];
        for (i, v) in arr.iter().enumerate() {
            let n = v
                .as_f64()
                .ok_or("`box` entries must be numbers in `[x, y, w, h]`")?;
            out[i] = n as f32;
        }
        return Ok(Some(out));
    }
    if let Some(obj) = value.as_object() {
        let get = |k: &str| {
            obj.get(k)
                .and_then(Value::as_f64)
                .map(|v| v as f32)
                .ok_or_else(|| format!("`box.{k}` must be a number"))
        };
        return Ok(Some([get("x")?, get("y")?, get("w")?, get("h")?]));
    }
    Err("`box` must be `[x, y, w, h]`".into())
}

fn build_cite_uri(
    vault: &Path,
    paper_rel: Option<&str>,
    pdf_path: &Path,
    pdf_bytes: &[u8],
    page: u32,
    region: Option<&str>,
) -> Option<String> {
    let locator = match region {
        Some(r) => json!({ "page": page, "region": r }),
        None => json!({ "page": page }),
    };
    if let Some(paper) = paper_rel {
        let rev = evidence::page_revision(vault, paper).ok()?;
        return evidence::make_citation(vault, paper, &rev, "body", &locator).ok();
    }
    let vault_canon = std::fs::canonicalize(vault).ok()?;
    let pdf_canon = std::fs::canonicalize(pdf_path).ok()?;
    let rel = pdf_canon
        .strip_prefix(&vault_canon)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    let rev = evidence::content_revision(pdf_bytes);
    evidence::make_citation(vault, &rel, &rev, "body", &json!({ "page": page })).ok()
}

#[async_trait]
impl Tool for PdfRenderPageTool {
    fn name(&self) -> &str {
        "pdf_render_page"
    }

    fn description(&self) -> String {
        "Render a PDF page or a figure/table/chart/formula sub-region to a high-DPI PNG image \
         so you can inspect it visually. `source` accepts a paper ID / folder, a Vault-relative \
         or workspace `.pdf` path, or an `agentero://cite/…` URI. Pass `region` (from \
         `paper_regions`) or `box` (`[x, y, w, h]` in normalized 0..1 page coordinates) to zoom \
         into a specific figure or equation."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "description": "Paper ID / folder, `.pdf` file path, or `agentero://cite/…` URI."
                },
                "page": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "1-based page number to render (inferred automatically when `source` is a page/region citation or `region` is given)."
                },
                "region": {
                    "type": "string",
                    "description": "Optional layout region ID from `paper_regions` (automatically selects its page and crop box)."
                },
                "box": {
                    "type": "array",
                    "items": { "type": "number" },
                    "minItems": 4,
                    "maxItems": 4,
                    "description": "Optional normalized `[x, y, w, h]` crop rectangle (0..1 top-left origin, matching `paper_regions`)."
                },
                "max_px": {
                    "type": "integer",
                    "minimum": 256,
                    "maximum": 2400,
                    "description": "Maximum pixel length of the longest output side (default 1568)."
                }
            },
            "required": ["source"],
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }

    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let src = args
            .get("source")
            .and_then(Value::as_str)
            .map(|s| {
                if s.starts_with("agentero://cite/") {
                    "cited page".to_string()
                } else {
                    s.chars().take(48).collect()
                }
            })
            .unwrap_or_else(|| "PDF".into());
        match (
            args.get("page").and_then(Value::as_u64),
            args.get("region").and_then(Value::as_str),
        ) {
            (Some(p), Some(r)) => format!("Render {src} p.{p} ({r})"),
            (Some(p), None) => format!("Render {src} p.{p}"),
            (None, Some(r)) => format!("Render {src} ({r})"),
            (None, None) => format!("Render {src}"),
        }
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(raw_source) = args.get("source").and_then(Value::as_str) else {
            return ToolOutput::error("missing required argument `source`");
        };
        let resolved = match resolve_pdf_source(ctx, raw_source) {
            Ok(r) => r,
            Err(e) => return ToolOutput::error(e),
        };
        let explicit_page = match args.get("page") {
            Some(v) if !v.is_null() => match v.as_u64().and_then(|n| u32::try_from(n).ok()) {
                Some(p) if p >= 1 => Some(p),
                _ => return ToolOutput::error("`page` must be an integer >= 1"),
            },
            _ => None,
        };
        let explicit_box = match args.get("box") {
            Some(v) => match parse_box(v) {
                Ok(b) => b,
                Err(e) => return ToolOutput::error(e),
            },
            None => None,
        };
        let region_id = args
            .get("region")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| resolved.default_region.clone());
        let max_px = args
            .get("max_px")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());

        let mut page = explicit_page.or(resolved.default_page);
        let mut crop_box = explicit_box;
        let mut matched_region: Option<String> = None;

        if let (Some(reg_id), Some(vault), Some(paper_rel)) = (
            region_id.as_deref(),
            ctx.vault.as_deref(),
            resolved.paper_rel.as_deref(),
        ) {
            match layout_index::list_regions(vault, paper_rel, &[], Some(0.0)) {
                Ok(list) => {
                    if let Some(found) = list.items.iter().find(|r| r.id == reg_id) {
                        if page.is_none() {
                            page = Some(found.page);
                        }
                        if crop_box.is_none() {
                            crop_box = Some([
                                found.bbox.x as f32,
                                found.bbox.y as f32,
                                found.bbox.w as f32,
                                found.bbox.h as f32,
                            ]);
                        }
                        matched_region = Some(found.id.clone());
                    } else if explicit_page.is_none() && explicit_box.is_none() {
                        return ToolOutput::error(format!(
                            "region `{reg_id}` not found in `{paper_rel}`; run `paper_regions` to list available region IDs"
                        ));
                    }
                }
                Err(e) if explicit_page.is_none() && explicit_box.is_none() => {
                    return ToolOutput::error(format!("cannot load layout regions: {e}"));
                }
                Err(_) => {}
            }
        }

        let Some(page_no) = page else {
            return ToolOutput::error(
                "specify `page` (1-based) or pass a `region` / page citation URI",
            );
        };

        let meta = match std::fs::metadata(&resolved.pdf_path) {
            Ok(m) => m,
            Err(e) => return ToolOutput::error(format!("cannot stat PDF: {e}")),
        };
        if meta.len() > MAX_PDF_BYTES {
            return ToolOutput::error("PDF exceeds the 150 MiB rendering limit");
        }

        let pdf_path = resolved.pdf_path.clone();
        let display = resolved.display.clone();
        let paper_rel = resolved.paper_rel.clone();
        let vault = ctx.vault.clone();

        let render_task = tokio::task::spawn_blocking(move || {
            let bytes = std::fs::read(&pdf_path)
                .map_err(|e| format!("cannot read `{}`: {e}", pdf_path.display()))?;
            let rendered =
                render_page_png(&bytes, page_no, crop_box, max_px).map_err(|e| e.to_string())?;
            let cite = vault.as_deref().and_then(|v| {
                build_cite_uri(
                    v,
                    paper_rel.as_deref(),
                    &pdf_path,
                    &bytes,
                    rendered.page,
                    matched_region.as_deref(),
                )
            });
            Ok::<_, String>((rendered, cite, matched_region))
        });

        let outcome = tokio::select! {
            res = render_task => match res {
                Ok(inner) => inner,
                Err(e) => Err(format!("PDF render worker failed: {e}")),
            },
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        };

        match outcome {
            Ok((rendered, cite, region_used)) => {
                ctx.mark_read(&resolved.pdf_path);
                let b64 = rendered.to_base64();
                let summary = json!({
                    "source": display,
                    "page": rendered.page,
                    "page_count": rendered.page_count,
                    "width": rendered.width,
                    "height": rendered.height,
                    "cropped": crop_box.is_some(),
                    "region": region_used,
                    "cite": cite,
                });
                ToolOutput {
                    content: serde_json::to_string_pretty(&summary).unwrap_or_default(),
                    is_error: false,
                    diffs: Vec::new(),
                    plan: None,
                    images: vec![ContentPart::Image {
                        media_type: "image/png".into(),
                        data: b64,
                    }],
                }
            }
            Err(e) => ToolOutput::error(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_pdf() -> Vec<u8> {
        let content = "BT /F1 12 Tf 20 60 Td (Visual Figure Test) Tj ET\n";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R \
              /Resources << /Font << /F1 5 0 R >> >> >>"
                .to_string(),
            format!(
                "<< /Length {} >>\nstream\n{content}endstream",
                content.len()
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
        }
        let xref_at = out.len();
        out.push_str(&format!(
            "xref\n0 {}\n0000000000 65535 f \n",
            objects.len() + 1
        ));
        for offset in &offsets {
            out.push_str(&format!("{offset:010} 00000 n \n"));
        }
        out.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n",
            objects.len() + 1
        ));
        out.into_bytes()
    }

    #[tokio::test]
    async fn renders_vault_pdf_with_image_and_citation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".agentero")).unwrap();
        let pdf_file = dir.path().join("paper.pdf");
        std::fs::write(&pdf_file, sample_pdf()).unwrap();

        let ctx = ToolContext::new(dir.path().to_path_buf(), Some(dir.path().to_path_buf()));
        let out = PdfRenderPageTool
            .call(
                &ctx,
                json!({
                    "source": "paper.pdf",
                    "page": 1,
                    "box": [0.1, 0.1, 0.8, 0.8],
                    "max_px": 512
                }),
            )
            .await;
        assert!(!out.is_error, "error: {}", out.content);
        assert_eq!(out.images.len(), 1);
        assert!(matches!(
            &out.images[0],
            ContentPart::Image { media_type, data } if media_type == "image/png" && data.starts_with("iVBORw0KGgo")
        ));
        let meta: Value = serde_json::from_str(&out.content).unwrap();
        assert_eq!(meta["page"], 1);
        assert_eq!(meta["cropped"], true);
        assert!(meta["cite"]
            .as_str()
            .unwrap()
            .starts_with("agentero://cite/"));
    }
}
