//! MinerU body-parse engine: run the shared cloud extract, organize its
//! `images/` assets under `images/{figures,tables,algorithms,formulas}/`
//! (keeping unclassified files under `images/`), and rewrite `full.md` links.

use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::engine::HostedProviderCredentials;
use crate::features::paper::analyze::layout::hosted::mineru::{
    read_mineru_markdown_bundle, run_mineru_extract,
};
use crate::features::paper::analyze::parse::engines::{
    BodyParseCtx, BodyParseEngine, BodyParseOutcome,
};
use crate::features::paper::analyze::parse::BodyParseAsset;
use async_trait::async_trait;

pub(crate) struct MineruBodyEngine;

#[async_trait]
impl BodyParseEngine for MineruBodyEngine {
    fn id(&self) -> &'static str {
        "mineru"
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
        let credentials = HostedProviderCredentials {
            api_key: ctx.credentials.api_key.clone(),
            base_url: ctx.credentials.base_url.clone(),
            model: ctx.credentials.model.clone(),
            language: ctx.credentials.language.clone(),
            is_ocr: ctx.credentials.is_ocr,
            self_hosted: ctx.credentials.self_hosted,
        };
        let zip_bytes =
            run_mineru_extract(&credentials, pdf_bytes, &file_name, &|_, _, _| {}, &|| {
                ctx.is_cancelled()
            })
            .await?;
        let bundle = read_mineru_markdown_bundle(&zip_bytes)?;
        Ok(BodyParseOutcome {
            reader_hints: Some(reader_hints(&zip_bytes)),
            markdown: bundle.markdown,
            assets: bundle
                .assets
                .into_iter()
                .map(|asset| BodyParseAsset {
                    relative_path: asset.relative_path,
                    bytes: asset.bytes,
                })
                .collect(),
            body_source: "mineru".to_string(),
            body_quality: "high".to_string(),
        })
    }
}

// Keep MinerU's reading order and Unicode intact. Cloud VLM and
// DocVortex often only provide paragraphs, not physical lines.
fn reader_hints(zip: &[u8]) -> super::super::parse::scan::Hints {
    use super::super::layout::hosted::mineru::{parse_result_zip, read_zip_entry_by_candidates};
    use super::super::parse::scan::Hints;
    let mut hints = Hints {
        has_regions: true,
        ..Default::default()
    };
    // content_list can merge a paragraph across columns but retain only
    // the first rectangle. Prefer the original per-page span groups.
    if let Ok(raw) = read_zip_entry_by_candidates(zip, &["middle.json", "layout.json"]) {
        if let Ok(middle) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(pages) = middle["pdf_info"].as_array() {
                read_regions(pages, &mut hints);
                if !pages.is_empty() && hints.lines.len() == pages.len() {
                    return hints;
                }
            }
        }
    }
    if let Ok(result) = parse_result_zip(zip) {
        for (i, page) in result.pages.into_iter().enumerate() {
            if hints.lines.contains_key(&i) {
                continue;
            }
            let (Some(w), Some(h)) = (page.width_px, page.height_px) else {
                continue;
            };
            let (w, h) = (w as f32, h as f32);
            if w <= 0. || h <= 0. {
                continue;
            }
            for item in page.boxes {
                if !matches!(item.label.as_str(), "text" | "paragraph_title") {
                    continue;
                }
                let Some(text) = item.text.filter(|t| !t.trim().is_empty()) else {
                    continue;
                };
                let [l, t, r, b] = item.coordinate.map(|v| v as f32);
                hints
                    .lines
                    .entry(i)
                    .or_default()
                    .push(super::super::parse::scan::Region::new(
                        text,
                        [l / w, t / h, r / w, b / h],
                    ));
            }
        }
    }
    hints
}

fn read_regions(pages: &[serde_json::Value], hints: &mut super::super::parse::scan::Hints) {
    for (i, page) in pages.iter().enumerate() {
        let i = page["page_idx"].as_u64().map(|v| v as usize).unwrap_or(i);
        let Ok([w, h]) = serde_json::from_value::<[f32; 2]>(page["page_size"].clone()) else {
            continue;
        };
        if w <= 0. || h <= 0. {
            continue;
        }
        let blocks = page["preproc_blocks"]
            .as_array()
            .or_else(|| page["para_blocks"].as_array());
        for block in blocks.into_iter().flatten() {
            if !matches!(block["type"].as_str(), Some("text" | "title" | "list")) {
                continue;
            }
            for line in block["lines"].as_array().into_iter().flatten() {
                let Ok([l, t, r, b]) = serde_json::from_value::<[f32; 4]>(line["bbox"].clone())
                else {
                    continue;
                };
                let text: String = line["spans"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["content"].as_str())
                    .collect();
                if !text.trim().is_empty() {
                    hints
                        .lines
                        .entry(i)
                        .or_default()
                        .push(super::super::parse::scan::Region::new(
                            text,
                            [l / w, t / h, r / w, b / h],
                        ));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Live end-to-end MinerU extract; prints the result-zip entry names and
    /// extracted asset count so a schema change remains visible.
    ///
    /// ```sh
    /// AGENTERO_MINERU_LIVE_PDF=/tmp/x.pdf AGENTERO_MINERU_API_KEY=sk-… \
    ///   cargo test -p agentero --lib -- live_mineru --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "live network + billed API key"]
    async fn live_mineru_body_parse() {
        let pdf = std::env::var("AGENTERO_MINERU_LIVE_PDF").expect("set AGENTERO_MINERU_LIVE_PDF");
        let api_key =
            std::env::var("AGENTERO_MINERU_API_KEY").expect("set AGENTERO_MINERU_API_KEY");
        let base_url = std::env::var("AGENTERO_MINERU_BASE_URL").unwrap_or_default();

        let credentials = HostedProviderCredentials {
            api_key: Some(api_key),
            // An override points at a self-hosted deployment; without one the
            // official cloud runs the same extract.
            self_hosted: !base_url.is_empty(),
            base_url: (!base_url.is_empty()).then_some(base_url),
            ..Default::default()
        };
        let pdf_bytes = std::fs::read(&pdf).expect("read pdf");
        let zip = run_mineru_extract(
            &credentials,
            pdf_bytes,
            "live-test.pdf",
            &|phase, extracted, total| println!("progress: {phase} {extracted:?}/{total:?}"),
            &|| false,
        )
        .await
        .expect("mineru extract");
        println!("result zip: {} bytes", zip.len());

        let cursor = std::io::Cursor::new(zip.as_slice());
        let mut archive = zip::ZipArchive::new(cursor).expect("open zip");
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().unwrap().to_string())
            .collect();
        println!("zip entries: {names:?}");

        let bundle = read_mineru_markdown_bundle(&zip).expect("MinerU markdown bundle");
        println!(
            "--- markdown ({} chars), assets={} ---\n{}",
            bundle.markdown.len(),
            bundle.assets.len(),
            bundle.markdown
        );
        assert!(!bundle.markdown.trim().is_empty());
    }
}
