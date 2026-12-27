//! LlamaParse body-parse engine: run the shared LlamaCloud v2 extraction,
//! join per-page markdown, download presigned figure assets under strict caps,
//! place categorized assets under `images/{figures,tables,algorithms,formulas}/`
//! (falling back to `images/`), and rewrite image references accordingly.

use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::engine::HostedProviderCredentials;
use crate::features::paper::analyze::layout::hosted::llamaparse::{
    read_llamaparse_markdown_bundle, run_llamaparse_extract,
};
use crate::features::paper::analyze::parse::engines::{
    BodyParseCtx, BodyParseEngine, BodyParseOutcome,
};
use crate::features::paper::analyze::parse::BodyParseAsset;
use async_trait::async_trait;

pub(crate) struct LlamaParseBodyEngine;

#[async_trait]
impl BodyParseEngine for LlamaParseBodyEngine {
    fn id(&self) -> &'static str {
        "llamaparse"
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
        let expanded =
            run_llamaparse_extract(&credentials, pdf_bytes, &file_name, &|_, _, _| {}, &|| {
                ctx.is_cancelled()
            })
            .await?;
        let bundle = read_llamaparse_markdown_bundle(&expanded, &|| ctx.is_cancelled()).await?;
        if bundle.markdown.trim().is_empty() {
            return Err(AppError::message("LlamaParse returned no markdown content"));
        }
        Ok(BodyParseOutcome {
            reader_hints: None,
            markdown: bundle.markdown,
            assets: bundle
                .assets
                .into_iter()
                .map(|asset| BodyParseAsset {
                    relative_path: asset.relative_path,
                    bytes: asset.bytes,
                })
                .collect(),
            body_source: "llamaparse".to_string(),
            body_quality: "high".to_string(),
        })
    }
}
