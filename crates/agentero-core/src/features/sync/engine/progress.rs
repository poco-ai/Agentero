//! Progress samples and throttling shared by every sync backend.
//!
//! A sample carries the phase plus counters. `bytes` is `None` for phases
//! that do not transfer blob bytes (scan hits, pull, finalize) and for
//! backends without byte progress (git, WebDAV journal). Consumers fall back
//! to the file counters in that case.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Byte progress within one phase, in original (uncompressed) file bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteTotals {
    pub done: u64,
    pub total: u64,
}

/// One progress sample: `current`/`total` are file counters; `bytes` is
/// present only when the phase can report byte progress.
#[derive(Debug, Clone, Copy)]
pub struct ProgressSample<'a> {
    pub phase: &'a str,
    pub current: usize,
    pub total: usize,
    pub bytes: Option<ByteTotals>,
}

impl<'a> ProgressSample<'a> {
    /// Phase-only sample (scan start, pull, finalize).
    pub fn phase(phase: &'a str, current: usize, total: usize) -> Self {
        Self {
            phase,
            current,
            total,
            bytes: None,
        }
    }

    /// Sample with byte progress in original file bytes.
    pub fn bytes(
        phase: &'a str,
        current: usize,
        total: usize,
        done: u64,
        total_bytes: u64,
    ) -> Self {
        Self {
            phase,
            current,
            total,
            bytes: Some(ByteTotals {
                done,
                total: total_bytes,
            }),
        }
    }
}

pub type Progress<'a> = &'a (dyn Fn(ProgressSample<'_>) + Send + Sync);

/// Minimum spacing between byte-level samples. A 100MB blob arrives in
/// thousands of 8–16KB chunks; emitting each one would flood the webview
/// event loop and the CLI's stderr.
pub(crate) const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(200);

/// Time/percent throttle shared by the concurrent download and upload lanes.
pub(crate) struct ProgressThrottle {
    min_interval: Duration,
    last_emit: Option<Instant>,
    last_percent: Option<u8>,
}

impl ProgressThrottle {
    pub(crate) fn new(min_interval: Duration) -> Self {
        Self {
            min_interval,
            last_emit: None,
            last_percent: None,
        }
    }

    /// True when this sample should be forwarded: the first one, after the
    /// interval, or when the integer percentage moved.
    fn should_emit(&mut self, now: Instant, percent: Option<u8>) -> bool {
        let elapsed_ok = match self.last_emit {
            None => true,
            Some(last) => now.duration_since(last) >= self.min_interval,
        };
        let percent_moved = match (self.last_percent, percent) {
            (Some(prev), Some(cur)) => cur != prev,
            (None, Some(_)) => true,
            _ => false,
        };
        if !elapsed_ok && !percent_moved {
            return false;
        }
        self.last_emit = Some(now);
        if percent.is_some() {
            self.last_percent = percent;
        }
        true
    }
}

/// Forward `sample` unless the shared throttle swallowed it. `force` is for
/// phase transitions, file completion and the final sample: the bar must
/// never stop one chunk short.
pub(crate) fn emit_throttled(
    progress: Progress<'_>,
    throttle: &Mutex<ProgressThrottle>,
    sample: ProgressSample<'_>,
    force: bool,
) {
    let percent = sample.bytes.map(|bytes| {
        bytes
            .done
            .saturating_mul(100)
            .checked_div(bytes.total)
            .map_or(0, |value| value.min(100) as u8)
    });
    let mut throttle = throttle.lock().unwrap_or_else(|error| error.into_inner());
    if force || throttle.should_emit(Instant::now(), percent) {
        progress(sample);
    }
}
/// Map encoded network bytes onto the file's original size. A missing
/// `Content-Length` leaves the file at 0 until completion adds the remainder.
pub(crate) fn map_file_bytes(file_size: u64, net_done: u64, net_total: Option<u64>) -> u64 {
    match net_total.filter(|total| *total > 0) {
        Some(total) => {
            ((file_size as u128 * net_done as u128) / total as u128).min(file_size as u128) as u64
        }
        None => 0,
    }
}
