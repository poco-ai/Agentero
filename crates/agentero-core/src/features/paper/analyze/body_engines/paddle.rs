//! Paddle body-parse engine: run the shared AI Studio OCR job, join the
//! per-page markdown carried in the JSONL result, and save returned images
//! under `images/{figures,tables,algorithms,formulas}/` (falling back to
//! `images/` when unclassified).

use super::super::parse::scan::{Hints, Region};
use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::llamaparse::{
    allocate_unique_image_path_in_subdir, bbox_contains_ratio, bbox_iou, download_capped_image,
    is_referenced_inside_html_table, rewrite_markdown_image_refs, text_references_image,
    ImageRewrite, MAX_BODY_IMAGE_BYTES, MAX_BODY_IMAGE_ENTRY_BYTES,
};
use crate::features::paper::analyze::layout::hosted::paddle::{
    run_paddle_ocr_job, PaddleJobPurpose,
};
use crate::features::paper::analyze::parse::engines::{
    BodyParseCtx, BodyParseEngine, BodyParseOutcome,
};
use crate::features::paper::analyze::parse::{BodyParseAsset, CANCELLED_MESSAGE};
use crate::features::pdf::layout_images::{
    body_image_subdir_for_label, body_image_subdir_for_name,
};
use crate::http;
use async_trait::async_trait;
use base64::Engine;
use serde_json::Value;
use std::collections::HashSet;
use std::time::{Duration, Instant};

/// Markdown-producing model. `PP-StructureV3` is the layout-analysis model
/// (it returns `layout_det_res` boxes for the figures panel); the VL models
/// are the ones that emit `markdown.text`.
pub(crate) const DEFAULT_PADDLE_BODY_MODEL: &str = "PaddleOCR-VL-1.8";

const IMAGE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Stop fetching figures after this long so a stalled CDN cannot hold up the text.
const IMAGES_DEADLINE: Duration = Duration::from_secs(300);

pub(crate) struct PaddleBodyEngine;

#[async_trait]
impl BodyParseEngine for PaddleBodyEngine {
    fn id(&self) -> &'static str {
        "paddle"
    }

    async fn parse(&self, ctx: &BodyParseCtx<'_>) -> Result<BodyParseOutcome, AppError> {
        let pdf_bytes =
            std::fs::read(ctx.pdf_path).map_err(|e| AppError::message(format!("read pdf: {e}")))?;
        let file_name = ctx
            .pdf_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("paper.pdf")
            .to_string();
        let model = ctx
            .credentials
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or(DEFAULT_PADDLE_BODY_MODEL);
        let (jsonl, data_info) = run_paddle_ocr_job(
            ctx.credentials.api_key.as_deref(),
            pdf_bytes,
            file_name,
            "application/pdf",
            model,
            PaddleJobPurpose::BodyParse,
            &|_, _, _| {},
            &|| ctx.is_cancelled(),
        )
        .await?;
        let (pages, hints) = parse_body(&jsonl, data_info.as_ref());
        let (markdown, assets) = save_page_images(pages, &|| ctx.is_cancelled()).await?;
        if markdown.trim().is_empty() {
            return Err(AppError::message(format!(
                "Paddle model `{model}` returned no markdown content"
            )));
        }
        Ok(BodyParseOutcome {
            reader_hints: Some(hints),
            markdown,
            assets,
            body_source: "paddle".to_string(),
            body_quality: "high".to_string(),
        })
    }
}

#[cfg(test)]
fn markdown_from_jsonl(jsonl: &str) -> String {
    let pages = parse_body(jsonl, None).0;
    let texts: Vec<_> = pages.into_iter().map(|page| page.text).collect();
    texts.join("\n\n")
}

/// One semantic visual block from a page's `prunedResult` used to classify
/// images returned in `markdown.images`.
struct PageVisualBlock {
    subdir: &'static str,
    bbox: Option<[f64; 4]>,
    content: String,
}

/// One page of markdown and the images it links to: `(link target, URL or
/// base64 data)`. Targets are named after the block's box, so two pages can
/// use the same name for different images.
struct PageBody {
    text: String,
    images: Vec<(String, String)>,
    blocks: Vec<PageVisualBlock>,
}

/// Fetch every image, place it under `images/{subdir}/<name>` (or
/// `images/<name>` when unclassified), and rewrite the page's links. The text
/// matters more than its images: one that cannot be saved keeps its original
/// link instead of failing the parse.
async fn save_page_images(
    pages: Vec<PageBody>,
    cancel: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(String, Vec<BodyParseAsset>), AppError> {
    let client = http::client(IMAGE_REQUEST_TIMEOUT)?;
    let started = Instant::now();
    let mut texts = Vec::with_capacity(pages.len());
    let mut assets = Vec::new();
    let mut used = HashSet::new();
    let mut total_bytes = 0u64;
    let mut skipped = 0usize;
    for page in pages {
        let mut rewrites = Vec::new();
        for (name, source) in &page.images {
            if cancel() {
                return Err(AppError::message(CANCELLED_MESSAGE));
            }
            if started.elapsed() > IMAGES_DEADLINE {
                skipped += 1;
                continue;
            }
            let subdir = classify_paddle_image(&page, name);
            match fetch_image(&client, name, source, subdir, &mut used, &mut total_bytes).await {
                Ok(Some(asset)) => {
                    rewrites.push(ImageRewrite {
                        raw_name: name.clone(),
                        presigned_url: String::new(),
                        relative_path: asset.relative_path.clone(),
                    });
                    assets.push(asset);
                }
                Ok(None) => skipped += 1,
                Err(error) => {
                    log::warn!(target: "agentero::layout::hosted", "paddle image `{name}`: {error}");
                    skipped += 1;
                }
            }
        }
        texts.push(rewrite_markdown_image_refs(&page.text, &rewrites));
    }
    if skipped > 0 {
        log::warn!(
            target: "agentero::layout::hosted",
            "paddle body parse: {skipped} image(s) not saved"
        );
    }
    Ok((texts.join("\n\n"), assets))
}

async fn fetch_image(
    client: &reqwest::Client,
    name: &str,
    source: &str,
    subdir: Option<&str>,
    used: &mut HashSet<String>,
    total_bytes: &mut u64,
) -> Result<Option<BodyParseAsset>, AppError> {
    let file_name = name
        .strip_prefix("imgs/")
        .or_else(|| name.strip_prefix("/imgs/"))
        .unwrap_or(name);
    let relative_path = allocate_unique_image_path_in_subdir(file_name, subdir, used)?;
    let bytes = if source.starts_with("https://") || source.starts_with("http://") {
        download_capped_image(
            client,
            source,
            &relative_path,
            None,
            total_bytes,
            MAX_BODY_IMAGE_ENTRY_BYTES,
            MAX_BODY_IMAGE_BYTES,
        )
        .await?
    } else {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(source.trim())
            .map_err(|e| AppError::message(format!("invalid base64: {e}")))?;
        let size = bytes.len() as u64;
        if size > MAX_BODY_IMAGE_ENTRY_BYTES || *total_bytes + size > MAX_BODY_IMAGE_BYTES {
            return Err(AppError::message("image is too large"));
        }
        *total_bytes += size;
        Some(bytes)
    };
    Ok(bytes
        .filter(|bytes| !bytes.is_empty())
        .map(|bytes| BodyParseAsset {
            relative_path,
            bytes,
        }))
}

fn page_images(page: &Value) -> Vec<(String, String)> {
    page["markdown"]["images"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, source)| Some((name.clone(), source.as_str()?.to_owned())))
        .collect()
}

fn parse_box_array(value: &Value) -> Option<[f64; 4]> {
    let [l, t, r, b] = serde_json::from_value::<[f64; 4]>(value.clone()).ok()?;
    if l.is_finite() && t.is_finite() && r.is_finite() && b.is_finite() && r > l && b > t {
        Some([l, t, r, b])
    } else {
        None
    }
}

fn page_visual_blocks(pruned: &Value) -> Vec<PageVisualBlock> {
    let mut blocks = Vec::new();
    for block in pruned["parsing_res_list"].as_array().into_iter().flatten() {
        let Some(subdir) = block["block_label"]
            .as_str()
            .and_then(body_image_subdir_for_label)
        else {
            continue;
        };
        blocks.push(PageVisualBlock {
            subdir,
            bbox: parse_box_array(&block["block_bbox"]),
            content: block["block_content"].as_str().unwrap_or("").to_string(),
        });
    }
    for det in pruned["layout_det_res"]["boxes"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let Some(subdir) = det["label"].as_str().and_then(body_image_subdir_for_label) else {
            continue;
        };
        blocks.push(PageVisualBlock {
            subdir,
            bbox: parse_box_array(&det["coordinate"]),
            content: String::new(),
        });
    }
    blocks
}

fn parse_trailing_bbox(name: &str) -> Option<[f64; 4]> {
    let normalized = name.replace('\\', "/");
    let file = normalized.rsplit('/').next().unwrap_or(&normalized);
    let stem = match file.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => file,
    };
    let parts: Vec<&str> = stem.split('_').collect();
    if parts.len() < 4 {
        return None;
    }
    let tail = &parts[parts.len() - 4..];
    let nums: Option<Vec<f64>> = tail.iter().map(|p| p.parse::<f64>().ok()).collect();
    let nums = nums?;
    let [x1, y1, x2, y2] = [nums[0], nums[1], nums[2], nums[3]];
    if x1 >= 0.0 && y1 >= 0.0 && x2 > x1 && y2 > y1 {
        Some([x1, y1, x2, y2])
    } else {
        None
    }
}

fn box_area(bbox: [f64; 4]) -> f64 {
    (bbox[2] - bbox[0]).max(0.0) * (bbox[3] - bbox[1]).max(0.0)
}

fn classify_paddle_image(page: &PageBody, name: &str) -> Option<&'static str> {
    let file_name = name
        .strip_prefix("imgs/")
        .or_else(|| name.strip_prefix("/imgs/"))
        .unwrap_or(name);
    let base = file_name.rsplit('/').next().unwrap_or(file_name);

    // 1. Direct reference inside a labeled block's content.
    for block in &page.blocks {
        if !block.content.is_empty()
            && (text_references_image(&block.content, name)
                || text_references_image(&block.content, file_name)
                || text_references_image(&block.content, base))
        {
            return Some(block.subdir);
        }
    }

    // 2. Coordinate match against `parsing_res_list` / `layout_det_res` blocks.
    // Prefer a tight IoU match; fall back to the smallest containing visual
    // block so cropped subpanels inherit their parent float's folder.
    if let Some(img_bbox) = parse_trailing_bbox(name) {
        let best_iou = page
            .blocks
            .iter()
            .filter_map(|block| {
                let bbox = block.bbox?;
                let iou = bbox_iou(bbox, img_bbox);
                (iou >= 0.7).then_some((iou, box_area(bbox), block.subdir))
            })
            .max_by(|a, b| a.0.total_cmp(&b.0).then_with(|| b.1.total_cmp(&a.1)));
        if let Some((_, _, subdir)) = best_iou {
            return Some(subdir);
        }
        let smallest_container = page
            .blocks
            .iter()
            .filter_map(|block| {
                let bbox = block.bbox?;
                let ratio = bbox_contains_ratio(bbox, img_bbox);
                (ratio >= 0.85).then_some((box_area(bbox), block.subdir))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, subdir)) = smallest_container {
            return Some(subdir);
        }
    }

    // 3. Paddle's `img_in_<label>_box_<coords>` (or other structured) naming.
    if let Some(subdir) = body_image_subdir_for_name(name) {
        return Some(subdir);
    }

    // 4. HTML table containment in this page's markdown.
    if is_referenced_inside_html_table(&page.text, &[name, file_name]) {
        return Some("tables");
    }

    None
}

// A JSONL record can contain several pages. The rendered sizes in its
// dataInfo are record-local, while the index must span the entire PDF.
fn parse_body(jsonl: &str, info: Option<&Value>) -> (Vec<PageBody>, Hints) {
    use super::super::layout::hosted::paddle::{page_rendered_size, parse_rendered_pages};
    let mut pages = Vec::new();
    let mut hints = Hints::default();
    let sizes = parse_rendered_pages(info);
    let mut index = 0;
    for line in jsonl.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let result = value.get("result").unwrap_or(&value);
        let Some(results) = result["layoutParsingResults"].as_array() else {
            continue;
        };
        let local = result.get("dataInfo");
        let local_sizes = parse_rendered_pages(local);
        for (i, page) in results.iter().enumerate() {
            let pruned = &page["prunedResult"];
            if let Some(text) = page_markdown(page).filter(|t| !t.trim().is_empty()) {
                pages.push(PageBody {
                    text: text.trim().to_owned(),
                    images: page_images(page),
                    blocks: page_visual_blocks(pruned),
                });
            }
            let size = pruned["width"]
                .as_u64()
                .zip(pruned["height"].as_u64())
                .filter(|&(w, h)| w > 0 && h > 0)
                .map(|(w, h)| (w as u32, h as u32))
                .or_else(|| {
                    let (w, h, _) = if local_sizes.get(i).is_some() {
                        page_rendered_size(page, local, &local_sizes, i)
                    } else {
                        page_rendered_size(page, info, &sizes, index)
                    };
                    w.zip(h)
                });
            if let Some((w, h)) = size.filter(|&(w, h)| w > 0 && h > 0) {
                let regions = body_regions(pruned, w as f32, h as f32);
                if !regions.is_empty() {
                    hints.lines.insert(index, regions);
                }
            }
            index += 1;
        }
    }
    hints.has_regions = true;
    (pages, hints)
}

// VL sometimes puts a group's entire text in the first block, leaving
// continuation rectangles empty (notably around illustrations).
fn body_regions(pruned: &Value, w: f32, h: f32) -> Vec<Region> {
    let mut groups = std::collections::HashMap::<u64, usize>::new();
    let mut regions = Vec::<Region>::new();
    for block in pruned["parsing_res_list"].as_array().into_iter().flatten() {
        if !matches!(
            block["block_label"].as_str(),
            Some(
                "text"
                    | "paragraph_title"
                    | "doc_title"
                    | "abstract"
                    | "reference"
                    | "vertical_text"
                    | "list"
            )
        ) {
            continue;
        }
        let Ok([l, t, r, b]) = serde_json::from_value::<[f32; 4]>(block["block_bbox"].clone())
        else {
            continue;
        };
        let rect = [l / w, t / h, r / w, b / h].map(|v| v.clamp(0., 1.));
        if rect[0] >= rect[2] || rect[1] >= rect[3] {
            continue;
        }
        let text = block["block_content"].as_str().unwrap_or("").trim();
        let group = block["group_id"].as_u64();
        if text.is_empty() {
            if let Some(&i) = group.and_then(|g| groups.get(&g)) {
                regions[i].boxes.push(rect);
            }
        } else {
            if let Some(g) = group {
                groups.insert(g, regions.len());
            }
            regions.push(Region::new(text.to_owned(), rect));
        }
    }
    regions
}

fn page_markdown(page: &Value) -> Option<String> {
    if let Some(text) = page
        .get("markdown")
        .and_then(|m| m.get("text"))
        .and_then(Value::as_str)
    {
        return Some(text.to_string());
    }
    if let Some(text) = page.get("markdown").and_then(Value::as_str) {
        return Some(text.to_string());
    }
    let blocks = page
        .get("prunedResult")
        .and_then(|p| p.get("parsing_res_list"))
        .and_then(Value::as_array)?;
    let joined = blocks
        .iter()
        .filter_map(|b| b.get("block_content").and_then(Value::as_str))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    (!joined.is_empty()).then_some(joined)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_markdown_text_pages() {
        let jsonl = concat!(
            r##"{"result":{"layoutParsingResults":[{"markdown":{"text":"# Page 1"}},{"markdown":{"text":"Page 2 body"}}]}}"##,
            "\n",
            r##"{"result":{"layoutParsingResults":[{"markdown":{"text":"  "}}]}}"##,
        );
        assert_eq!(markdown_from_jsonl(jsonl), "# Page 1\n\nPage 2 body");
    }

    #[test]
    fn falls_back_to_plain_markdown_string_and_blocks() {
        let plain = r#"{"result":{"layoutParsingResults":[{"markdown":"plain md"}]}}"#;
        assert_eq!(markdown_from_jsonl(plain), "plain md");

        let blocks = r#"{"result":{"layoutParsingResults":[{"prunedResult":{"parsing_res_list":[{"block_label":"text","block_content":"Alpha"},{"block_label":"text","block_content":"Beta"}]}}]}}"#;
        assert_eq!(markdown_from_jsonl(blocks), "Alpha\n\nBeta");
    }

    #[test]
    fn ignores_invalid_lines_and_missing_fields() {
        let jsonl = "not-json\n{\"result\":{}}\n{\"result\":{\"layoutParsingResults\":[{}]}}";
        assert_eq!(markdown_from_jsonl(jsonl), "");
    }

    #[tokio::test]
    async fn saves_paddle_images_into_category_subfolders_and_dedupes_across_pages() {
        let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let jsonl = serde_json::json!({
            "result": {
                "layoutParsingResults": [
                    {
                        "markdown": {
                            "text": "![](imgs/img_in_image_box_10_20_200_180.jpg)\n\n<table><tr><td><img src=\"imgs/crop_20_300_220_420.png\" /></td></tr></table>\n\n![](imgs/img_in_formula_box_30_450_180_490.png)\n\n![](imgs/img_in_algorithm_box_40_520_240_650.png)\n\n![](imgs/panel_25_310_90_360.png)\n\n![](imgs/misc_asset.png)",
                            "images": {
                                "imgs/img_in_image_box_10_20_200_180.jpg": b64(b"fig1"),
                                "imgs/crop_20_300_220_420.png": b64(b"tab1"),
                                "imgs/img_in_formula_box_30_450_180_490.png": b64(b"eq1"),
                                "imgs/img_in_algorithm_box_40_520_240_650.png": b64(b"alg1"),
                                "imgs/panel_25_310_90_360.png": b64(b"tab1-panel"),
                                "imgs/misc_asset.png": b64(b"misc"),
                                "imgs/../escape.png": b64(b"bad")
                            }
                        },
                        "prunedResult": {
                            "parsing_res_list": [
                                { "block_label": "table", "block_bbox": [20, 300, 220, 420], "block_content": "" }
                            ]
                        }
                    },
                    {
                        "markdown": {
                            "text": "![](/imgs/img_in_image_box_10_20_200_180.jpg)",
                            "images": {
                                "imgs/img_in_image_box_10_20_200_180.jpg": b64(b"fig2")
                            }
                        },
                        "prunedResult": {}
                    }
                ]
            }
        })
        .to_string();

        let (pages, _) = parse_body(&jsonl, None);
        let (markdown, assets) = save_page_images(pages, &|| false).await.unwrap();
        let saved: HashSet<String> = assets.iter().map(|a| a.relative_path.clone()).collect();
        for expected in [
            "images/figures/img_in_image_box_10_20_200_180.jpg",
            "images/figures/img_in_image_box_10_20_200_180-2.jpg",
            "images/tables/crop_20_300_220_420.png",
            "images/tables/panel_25_310_90_360.png",
            "images/formulas/img_in_formula_box_30_450_180_490.png",
            "images/algorithms/img_in_algorithm_box_40_520_240_650.png",
            "images/misc_asset.png",
        ] {
            assert!(
                saved.contains(expected),
                "missing `{expected}` in {saved:?}"
            );
        }
        assert_eq!(assets.len(), 7);
        assert!(markdown.contains("![](images/figures/img_in_image_box_10_20_200_180.jpg)"));
        assert!(markdown.contains("![](images/figures/img_in_image_box_10_20_200_180-2.jpg)"));
        assert!(markdown.contains("<img src=\"images/tables/crop_20_300_220_420.png\" />"));
        assert!(markdown.contains("![](images/tables/panel_25_310_90_360.png)"));
        assert!(markdown.contains("![](images/formulas/img_in_formula_box_30_450_180_490.png)"));
        assert!(markdown.contains("![](images/algorithms/img_in_algorithm_box_40_520_240_650.png)"));
        assert!(markdown.contains("![](images/misc_asset.png)"));
        assert!(!markdown.contains("imgs/"));
    }

    /// Live end-to-end AI Studio OCR job; dumps the raw JSONL so the markdown
    /// field path can be re-checked when the service schema moves.
    ///
    /// ```sh
    /// AGENTERO_PADDLE_LIVE_PDF=/tmp/x.pdf AGENTERO_PADDLE_API_KEY=… \
    ///   cargo test -p agentero --lib -- live_paddle --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "live network + billed API key"]
    async fn live_paddle_body_parse() {
        let pdf = std::env::var("AGENTERO_PADDLE_LIVE_PDF").expect("set AGENTERO_PADDLE_LIVE_PDF");
        let api_key =
            std::env::var("AGENTERO_PADDLE_API_KEY").expect("set AGENTERO_PADDLE_API_KEY");
        let model = std::env::var("AGENTERO_PADDLE_MODEL")
            .unwrap_or_else(|_| DEFAULT_PADDLE_BODY_MODEL.to_string());
        println!("model={model}");

        let pdf_bytes = std::fs::read(&pdf).expect("read pdf");
        let (jsonl, data_info) = run_paddle_ocr_job(
            Some(&api_key),
            pdf_bytes,
            "live-test.pdf".to_string(),
            "application/pdf",
            &model,
            PaddleJobPurpose::BodyParse,
            &|phase, extracted, total| println!("progress: {phase} {extracted:?}/{total:?}"),
            &|| false,
        )
        .await
        .expect("paddle job");
        println!("jsonl {} bytes; dataInfo={data_info:?}", jsonl.len());

        // Surface the actual per-page keys: `markdown.text` is the primary
        // path this engine reads, and a drift here is silent otherwise.
        for line in jsonl.lines().filter(|l| !l.trim().is_empty()).take(1) {
            let value: Value = serde_json::from_str(line).expect("jsonl line");
            let result = value.get("result").cloned().unwrap_or(value);
            if let Some(items) = result.get("layoutParsingResults").and_then(Value::as_array) {
                if let Some(first) = items.first() {
                    let keys: Vec<&String> = first
                        .as_object()
                        .map(|o| o.keys().collect())
                        .unwrap_or_default();
                    println!("page keys: {keys:?}");
                }
            }
        }

        let markdown = markdown_from_jsonl(&jsonl);
        println!("--- markdown ({} chars) ---\n{markdown}", markdown.len());
        assert!(!markdown.trim().is_empty(), "markdown must not be empty");
    }
}
