use std::time::Duration;
use thiserror::Error;

/// Engine error. Provider errors keep the HTTP status (and optional
/// `Retry-After` hint) so hosts can tell authentication / quota problems apart
/// from transient rate-limit failures.
#[derive(Debug, Error)]
pub enum AgentError {
    #[error("model provider error ({status}): {message}")]
    Provider {
        status: u16,
        message: String,
        retry_after: Option<Duration>,
    },
    #[error("network error: {0}")]
    Network(String),
    #[error("stream error: {0}")]
    Stream(String),
    #[error("configuration error: {0}")]
    Config(String),
    #[error("session error: {0}")]
    Session(String),
    #[error("cancelled")]
    Cancelled,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Other(String),
}

impl AgentError {
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other(message.into())
    }

    pub fn provider(status: u16, message: impl Into<String>) -> Self {
        Self::Provider {
            status,
            message: message.into(),
            retry_after: None,
        }
    }

    pub fn with_retry_after(mut self, retry_after: Option<Duration>) -> Self {
        if let Self::Provider {
            retry_after: slot, ..
        } = &mut self
        {
            *slot = retry_after;
        }
        self
    }

    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::Provider { retry_after, .. } => *retry_after,
            _ => None,
        }
    }

    /// True for failures worth retrying with backoff (rate limits, overload,
    /// gateway hiccups, dropped connections).
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Provider { status, .. } => matches!(status, 408 | 409 | 425 | 429 | 500..=599),
            Self::Network(_) => true,
            _ => false,
        }
    }
}

impl From<reqwest::Error> for AgentError {
    fn from(error: reqwest::Error) -> Self {
        // reqwest errors can embed the request URL; never the API key, which
        // only travels in headers.
        Self::Network(error.to_string())
    }
}

pub type Result<T> = std::result::Result<T, AgentError>;
