//! Provider-neutral model layer.
//!
//! Every provider is reduced to one streaming call over
//! [`types::ModelRequest`] that yields [`types::StreamEvent`]s; the
//! [`assemble::Assembler`] folds those events back into an assistant
//! [`types::Message`]. Two wire protocols cover practically every vendor:
//! OpenAI Chat Completions (OpenAI, the Agentero gateway, DeepSeek, Kimi,
//! Qwen, GLM, OpenRouter, Ollama, …) and Anthropic Messages.

pub mod anthropic;
pub mod assemble;
pub mod catalog;
pub mod gemini;
#[doc(hidden)]
pub mod mock;
pub mod openai_chat;
pub mod openai_responses;
pub mod retry;
pub mod sse;
pub mod types;

use crate::error::Result;
use async_trait::async_trait;
use futures_util::stream::BoxStream;

pub use catalog::ModelInfo;
pub use types::*;

/// A streaming model client. Implementations must be cheap to clone behind
/// an `Arc` and safe to call concurrently.
#[async_trait]
pub trait ModelClient: Send + Sync {
    /// Static facts about the configured model (context window, limits).
    fn info(&self) -> &ModelInfo;

    /// Start one streaming completion. The returned stream ends after a
    /// [`StreamEvent::Done`] or the first error.
    async fn stream(
        &self,
        request: ModelRequest,
    ) -> Result<BoxStream<'static, Result<StreamEvent>>>;
}
