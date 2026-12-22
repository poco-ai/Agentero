//! Retry with exponential backoff for retryable provider failures.

use crate::error::{AgentError, Result};
use std::future::Future;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
    /// Stop retrying once elapsed time plus the next backoff exceeds this budget,
    /// so slow upstream 429/5xx failures do not hang interactive turns for >1m.
    pub max_elapsed: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::from_millis(800),
            max_delay: Duration::from_secs(15),
            max_elapsed: Duration::from_secs(20),
        }
    }
}

impl RetryPolicy {
    fn delay(&self, attempt: u32) -> Duration {
        let factor = 2u32.saturating_pow(attempt.saturating_sub(1));
        self.base_delay.saturating_mul(factor).min(self.max_delay)
    }
}

/// Run `op` until it succeeds, fails with a non-retryable error, runs out of
/// attempts, or `cancel` fires. `on_retry(attempt, error)` lets callers
/// surface a notice to the user.
pub async fn with_retry<T, F, Fut>(
    policy: RetryPolicy,
    cancel: &CancellationToken,
    mut on_retry: impl FnMut(u32, &AgentError),
    mut op: F,
) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let started = tokio::time::Instant::now();
    let mut attempt = 0;
    loop {
        attempt += 1;
        let result = tokio::select! {
            r = op() => r,
            () = cancel.cancelled() => return Err(AgentError::Cancelled),
        };
        match result {
            Ok(value) => return Ok(value),
            Err(error) if error.is_retryable() && attempt < policy.max_attempts => {
                let delay = error
                    .retry_after()
                    .map(|d| d.min(Duration::from_secs(60)))
                    .unwrap_or_else(|| policy.delay(attempt));
                if started.elapsed().saturating_add(delay) > policy.max_elapsed {
                    return Err(error);
                }
                on_retry(attempt, &error);
                tokio::select! {
                    () = tokio::time::sleep(delay) => {}
                    () = cancel.cancelled() => return Err(AgentError::Cancelled),
                }
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[tokio::test(start_paused = true)]
    async fn retries_retryable_errors_then_succeeds() {
        let calls = AtomicU32::new(0);
        let cancel = CancellationToken::new();
        let value = with_retry(
            RetryPolicy::default(),
            &cancel,
            |_, _| {},
            || async {
                if calls.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err(AgentError::provider(529, "overloaded"))
                } else {
                    Ok(7)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(value, 7);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn honors_server_retry_after_window_capped_at_60s() {
        let calls = AtomicU32::new(0);
        let cancel = CancellationToken::new();
        let start = tokio::time::Instant::now();
        let value = with_retry(
            RetryPolicy::default(),
            &cancel,
            |_, _| {},
            || async {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(AgentError::provider(429, "rate limited")
                        .with_retry_after(Some(Duration::from_secs(15))))
                } else {
                    Ok(42)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(value, 42);
        assert_eq!(start.elapsed(), Duration::from_secs(15));
    }

    #[tokio::test(start_paused = true)]
    async fn stops_retrying_when_elapsed_budget_is_exhausted() {
        let calls = AtomicU32::new(0);
        let cancel = CancellationToken::new();
        let err = with_retry(
            RetryPolicy::default(),
            &cancel,
            |_, _| {},
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_secs(14)).await;
                Err::<(), _>(AgentError::provider(429, "upstream busy"))
            },
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AgentError::Provider { status: 429, .. }));
        // First 14s failure gets 1 quick retry (14.8s <= 20s), then stops at ~28.8s
        // instead of burning 3+ retries (>60s).
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn does_not_retry_auth_errors() {
        let cancel = CancellationToken::new();
        let err = with_retry(
            RetryPolicy::default(),
            &cancel,
            |_, _| {},
            || async { Err::<(), _>(AgentError::provider(401, "bad key")) },
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AgentError::Provider { status: 401, .. }));
    }
}
