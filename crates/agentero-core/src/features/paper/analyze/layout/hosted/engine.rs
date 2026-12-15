//! Provider-agnostic remote layout engine abstraction. Adding a provider:
//! an engine file implementing [`HostedLayoutAnalyzer`], an entry in
//! [`engine_for`], the settings whitelists (`layout_provider_settings_key`
//! and normalize lists in `features/settings`), and the TS registry
//! (`src/lib/pdf/layout/{settings,providers}.ts`). Providers that also (or
//! only) parse PAPER.md bodies register a second engine in
//! `paper::analyze::parse::engines` (`PARSER_PROVIDERS` on the TS side).
//! The body-parse counterparts live in [`crate::features::paper::analyze::body_engines`];
//! they reuse this module's cloud job runners and share the `layout.providerConfigs` credential pool.

use std::sync::Arc;

use crate::app_handle::AppHandle;
use async_trait::async_trait;

use crate::error::AppError;
use crate::features::paper::analyze::layout::hosted::{
    LayoutRemoteAnalyzePdfArgs, LayoutRemoteAnalyzePdfResult, LayoutRemoteProbeArgs,
    LayoutRemoteProbeResult,
};

/// Provider credentials resolved by the command layer (Host-held key; the
/// WebView only ever sends a `*` mask).
#[derive(Debug, Clone, Default)]
pub struct HostedProviderCredentials {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    /// Model or tier id (e.g. LlamaParse v2 `tier`); `None` → engine default.
    pub model: Option<String>,
    /// MinerU document language (OCR language pack); `None` → engine default.
    pub language: Option<String>,
    /// MinerU force-OCR: OCR every page regardless of the PDF text layer.
    pub is_ocr: bool,
    /// MinerU: treat `base_url` as a self-hosted deployment (dialect detected
    /// from its health endpoint) instead of the official cloud API.
    pub self_hosted: bool,
}

/// Everything one whole-document analyze run needs: the base64 PDF (in
/// `args`), resolved credentials, and the app handle for emitting
/// `layout-remote:progress` (correlated by `args.request_id`).
pub struct LayoutAnalyzeContext {
    pub app: AppHandle,
    pub credentials: HostedProviderCredentials,
    pub args: LayoutRemoteAnalyzePdfArgs,
}

#[async_trait]
pub trait HostedLayoutAnalyzer: Send + Sync {
    fn id(&self) -> &'static str;

    async fn analyze_pdf(
        &self,
        ctx: LayoutAnalyzeContext,
    ) -> Result<LayoutRemoteAnalyzePdfResult, AppError>;

    async fn probe(
        &self,
        credentials: &HostedProviderCredentials,
        args: LayoutRemoteProbeArgs,
    ) -> Result<LayoutRemoteProbeResult, AppError>;
}

/// Registry: provider id (any case) → engine.
pub fn engine_for(provider: &str) -> Option<Arc<dyn HostedLayoutAnalyzer>> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "paddle" => Some(Arc::new(super::paddle::PaddleEngine)),
        "mineru" => Some(Arc::new(super::mineru::MineruEngine)),
        "llamaparse" => Some(Arc::new(super::llamaparse::LlamaParseEngine)),
        "openaicompatible" => Some(Arc::new(super::openai_compatible::OpenAiCompatibleEngine)),
        _ => None,
    }
}
