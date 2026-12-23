//! Admit only leaders of shared extractions. Resizing never cancels running jobs.
use super::{AppError, CancelFn};
use crate::features::paper::import::CANCELLED_MESSAGE;
use crate::features::settings::MAX_REMOTE_LAYOUT_CONCURRENCY;
use std::future::Future;
use std::sync::{LazyLock, Mutex};
use tokio::sync::{watch, Semaphore, SemaphorePermit};
use tokio::time::{sleep, Duration, Instant};

const MAX: usize = MAX_REMOTE_LAYOUT_CONCURRENCY as usize;
static SLOTS: Semaphore = Semaphore::const_new(MAX);
static LIMIT: LazyLock<watch::Sender<usize>> = LazyLock::new(|| watch::channel(MAX).0);

pub(crate) fn configure(limit: usize) {
    let limit = limit.clamp(1, MAX);
    LIMIT.send_if_modified(|cap| std::mem::replace(cap, limit) != limit);
}

async fn cancellable<T>(
    cancel: CancelFn<'_>,
    work: impl Future<Output = T>,
) -> Result<T, AppError> {
    tokio::pin!(work);
    while !cancel() {
        tokio::select! {
            result = &mut work => return Ok(result),
            _ = sleep(Duration::from_millis(200)) => {}
        }
    }
    Err(AppError::message(CANCELLED_MESSAGE))
}

// Wait for enough free slots that admitting one job respects the live cap.
// Return all but one immediately, preserving FIFO order and running jobs.
pub(super) async fn enter(cancel: CancelFn<'_>) -> Result<SemaphorePermit<'static>, AppError> {
    let mut limit = LIMIT.subscribe();
    cancellable(cancel, async {
        loop {
            let needed = MAX + 1 - *limit.borrow_and_update();
            tokio::select! {
                biased;
                _ = limit.changed() => continue,
                permits = SLOTS.acquire_many(needed as u32) => {
                    return permits.expect("static semaphore").split(1).expect("at least one slot");
                }
            }
        }
    })
    .await
}

fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    let value = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?;
    if let Ok(seconds) = value.parse() {
        return Some(Duration::from_secs(seconds));
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(
        (date.to_utc() - chrono::Utc::now())
            .to_std()
            .unwrap_or_default(),
    )
}

// Throttle new submissions to this provider after a rejection. Waiting jobs
// release their slots so other providers can continue.
pub(super) struct Backoff {
    until: Mutex<Option<Instant>>,
    gate: tokio::sync::Mutex<()>,
}

impl Backoff {
    pub(super) const fn new() -> Self {
        Self {
            until: Mutex::new(None),
            gate: tokio::sync::Mutex::const_new(()),
        }
    }

    pub(super) fn observe(&self, response: &reqwest::Response) {
        if matches!(response.status().as_u16(), 429 | 503) {
            let delay = retry_after(response).unwrap_or(Duration::from_secs(2));
            let until =
                Instant::now() + delay.clamp(Duration::from_secs(1), Duration::from_secs(60));
            let mut next = self.until.lock().unwrap();
            *next = (*next).max(Some(until));
        }
    }

    // Keep the gate only for the first submission after a cooldown. Dropping
    // the callback on error or cancellation lets the next waiter try alone.
    pub(super) async fn enter(
        &self,
        cancel: CancelFn<'_>,
    ) -> Result<(SemaphorePermit<'static>, impl FnOnce() + '_), AppError> {
        let gate = cancellable(cancel, self.gate.lock()).await?;
        loop {
            let slot = enter(cancel).await?;
            let deadline = *self.until.lock().unwrap();
            if let Some(until) = deadline.filter(|t| *t > Instant::now()) {
                drop(slot);
                cancellable(cancel, tokio::time::sleep_until(until)).await?;
                continue;
            }
            let probe = deadline.map(|_| gate);
            return Ok((slot, move || {
                if probe.is_some() {
                    let mut current = self.until.lock().unwrap();
                    if *current == deadline {
                        *current = None;
                    }
                }
            }));
        }
    }
}

// Only replay idempotent reads. Never resubmit a potentially billable upload.
pub(super) async fn get(
    request: impl Fn() -> reqwest::RequestBuilder,
    cancel: CancelFn<'_>,
    context: &str,
) -> Result<reqwest::Response, AppError> {
    for attempt in 0..=2 {
        if cancel() {
            return Err(AppError::message(CANCELLED_MESSAGE));
        }
        let fallback = Duration::from_secs(1 << attempt);
        let delay = match request().send().await {
            Ok(response) => {
                let delay = retry_after(&response).unwrap_or(fallback);
                if attempt == 2
                    || !matches!(response.status().as_u16(), 429 | 500 | 502 | 503 | 504)
                    || delay > Duration::from_secs(30)
                {
                    return Ok(response);
                }
                delay.max(fallback)
            }
            Err(e) if attempt < 2 && (e.is_timeout() || e.is_connect()) => fallback,
            Err(e) => return Err(super::reqwest_error(context, e)),
        };
        cancellable(cancel, sleep(delay)).await?;
    }
    unreachable!()
}
