//! Paddle body-parse engine: run the shared AI Studio OCR job, join the
//! per-page markdown carried in the JSONL result, and save the figures it
//! links to under `images/`.

use super::super::parse::scan::{Hints, Region};
use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::llamaparse::{
    allocate_unique_image_path, download_capped_image, rewrite_markdown_image_refs, ImageRewrite,
    MAX_BODY_IMAGE_BYTES, MAX_BODY_IMAGE_ENTRY_BYTES,
};
use crate::features::paper::analyze::layout::hosted::paddle::{
    run_paddle_ocr_job, PaddleJobPurpose,
};
use crate::features::paper::analyze::parse::engines::{
    BodyParseCtx, BodyParseEngine, BodyParseOutcome,
};
use crate::features::paper::analyze::parse::{BodyParseAsset, CANCELLED_MESSAGE};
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

/// One page of markdown and the figures it links to: `(link target, URL or
/// base64 data)`. Targets are named after the figure's box, so two pages can
/// use the same name for different figures.
struct PageBody {
    text: String,
    images: Vec<(String, String)>,
}

/// Fetch every figure and point the page's links at `images/<name>`. The text
/// matters more than its figures: one that cannot be saved keeps its original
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
        for (name, source) in page.images {
            if cancel() {
                return Err(AppError::message(CANCELLED_MESSAGE));
            }
            if started.elapsed() > IMAGES_DEADLINE {
                skipped += 1;
                continue;
            }
            match fetch_image(&client, &name, &source, &mut used, &mut total_bytes).await {
                Ok(Some(asset)) => {
                    rewrites.push(ImageRewrite {
                        raw_name: name,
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
    used: &mut HashSet<String>,
    total_bytes: &mut u64,
) -> Result<Option<BodyParseAsset>, AppError> {
    let file_name = name.strip_prefix("imgs/").unwrap_or(name);
    let relative_path = allocate_unique_image_path(file_name, used)?;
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
            if let Some(text) = page_markdown(page).filter(|t| !t.trim().is_empty()) {
                pages.push(PageBody {
                    text: text.trim().to_owned(),
                    images: page_images(page),
                });
            }
            let pruned = &page["prunedResult"];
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
