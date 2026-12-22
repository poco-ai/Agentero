//! Opt-out product analytics via PostHog (desktop only).
//!
//! The project API key is baked in at build time via the
//! `AGENTERO_POSTHOG_KEY` environment variable; when unset (or in debug
//! builds) product analytics is a no-op, so local and OSS builds report
//! nothing. Users can additionally opt out via
//! `AppSettings::telemetry_enabled` (applies from the next launch).
//!
//! In-app feedback ([`feedback`]) is a separate, explicit send. It uses the
//! same key but ignores the debug gate and the telemetry opt-out.
//!
//! Payloads are limited to app-version and device-level facts (see [`device`]).
//! Vault paths, file names, and document content are never sent. The
//! `distinct_id` is a random UUID persisted in the config directory.

pub mod commands;
mod device;
mod feedback;

use crate::core::usage::{record_events, usage_db_path, ActivityProjection, UsageRecord};
use device::{collect_device_info, install_id, timezone_offset};
use serde_json::json;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Startup inputs for [`Telemetry::start`], assembled by the app layer.
///
/// Dependency injection keeps `core::telemetry` free of upward edges into
/// `features::system::settings` / `features::agent`: the app layer reads the
/// settings snapshot and the anonymous agent registry summary, then hands
/// over only these plain values.
pub struct TelemetryStartContext {
    /// User opt-out from app settings (`telemetry_enabled`; next-launch
    /// semantics). Gates only the PostHog leg, never local usage records.
    pub telemetry_enabled: bool,
    /// UI locale from app settings.
    pub locale: String,
    /// Anonymous kebab-case template ids of installed agents.
    pub installed_agents: Vec<String>,
    /// Count of registered custom agents (no names/commands).
    pub custom_agent_count: usize,
}

/// Build-time PostHog project API key; `None` disables telemetry entirely.
fn posthog_key() -> Option<&'static str> {
    option_env!("AGENTERO_POSTHOG_KEY")
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

/// True when a key is compiled in, this is a release build, and the user
/// has not opted out.
fn enabled(telemetry_enabled: bool) -> bool {
    posthog_key().is_some() && !cfg!(debug_assertions) && telemetry_enabled
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct Inner {
    client: Option<posthog::Client>,
    distinct_id: String,
    session_id: String,
    started_at_ms: u64,
}

/// Managed app state. `inner` is `None` until [`Telemetry::start`] decides
/// reporting is enabled; all methods are no-ops in that case.
#[derive(Default)]
pub struct Telemetry {
    inner: Mutex<Option<Inner>>,
}

impl Telemetry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record local `app.started` and capture PostHog `app started` when
    /// product analytics is enabled. Local activity recording is always on;
    /// only the PostHog leg is gated by [`enabled`].
    /// Never fails the launch: every error is only logged.
    pub fn start(&self, ctx: TelemetryStartContext) {
        let posthog_enabled = enabled(ctx.telemetry_enabled);

        let distinct_id = install_id();
        let session_id = uuid::Uuid::new_v4().to_string();
        let device = collect_device_info();
        let installed_agents = ctx.installed_agents;
        let custom_agent_count = ctx.custom_agent_count;
        let extra = json!({
            "app_version": APP_VERSION,
            "os_name": device.os_name,
            "os_version": device.os_version,
            "arch": device.arch,
            "device_model": device.device_model,
            "locale": ctx.locale,
            "timezone": timezone_offset(),
            "tauri_version": tauri::VERSION,
            "session_id": session_id,
            "installed_agents": installed_agents.clone(),
            "custom_agent_count": custom_agent_count,
        });

        record_usage("app.started", None, extra.clone());

        let client = if posthog_enabled {
            posthog_key().map(posthog::client)
        } else {
            None
        };
        if let Some(ref client) = client {
            let mut event = posthog::Event::new("app started", distinct_id.as_str());
            let mut props = extra;
            if let Some(obj) = props.as_object_mut() {
                if let Some(sid) = obj.remove("session_id") {
                    obj.insert("$session_id".into(), sid);
                }
                obj.insert(
                    "$set".into(),
                    json!({
                        "app_version": APP_VERSION,
                        "os_name": device.os_name,
                        "os_version": device.os_version,
                        "arch": device.arch,
                        "device_model": device.device_model,
                        "installed_agents": installed_agents,
                        "custom_agent_count": custom_agent_count,
                    }),
                );
                obj.insert(
                    "$set_once".into(),
                    json!({ "first_app_version": APP_VERSION }),
                );
            }
            for (key, value) in props.as_object().expect("literal is an object") {
                if let Err(e) = event.insert_prop(key.clone(), value.clone()) {
                    log::warn!(target: "agentero::op", "telemetry prop {key} failed: {e}");
                }
            }
            client.capture(event);
            log::info!(target: "agentero::op", "op start telemetry enabled=true");
        }

        *self.inner.lock().unwrap_or_else(|e| e.into_inner()) = Some(Inner {
            client,
            distinct_id,
            session_id,
            started_at_ms: now_ms(),
        });
    }

    /// Forward sanitized activity events to PostHog. No-op unless product
    /// analytics is enabled (i.e. the inner client is present). Each projection
    /// carries only bucketed/whitelisted fields — never paths, vault, or raw
    /// query/skill content.
    pub fn capture_activity(&self, projections: &[ActivityProjection]) {
        if projections.is_empty() {
            return;
        }
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(inner) = guard.as_ref() else {
            return;
        };
        let Some(client) = inner.client.as_ref() else {
            return;
        };
        for proj in projections {
            let mut event = posthog::Event::new(proj.name, inner.distinct_id.as_str());
            let _ = event.insert_prop("$session_id", inner.session_id.clone());
            let _ = event.insert_prop("app_version", APP_VERSION);
            if let Some(facet) = &proj.facet {
                let _ = event.insert_prop("facet", facet.clone());
            }
            if let Some(status) = &proj.status {
                let _ = event.insert_prop("status", status.clone());
            }
            if let Some(qty) = proj.qty {
                let _ = event.insert_prop("qty", qty);
            }
            if let Some(bucket) = proj.token_bucket {
                let _ = event.insert_prop("token_bucket", bucket);
            }
            if let Some(bucket) = proj.dur_bucket {
                let _ = event.insert_prop("dur_bucket", bucket);
            }
            client.capture(event);
        }
    }

    /// Record local `app.exited`, then capture PostHog `app exited` and flush.
    /// Called from the synchronous `RunEvent::Exit` callback.
    pub fn shutdown(&self) {
        let Some(inner) = self.inner.lock().unwrap_or_else(|e| e.into_inner()).take() else {
            return;
        };
        let duration_ms = now_ms().saturating_sub(inner.started_at_ms);
        record_usage(
            "app.exited",
            Some(duration_ms as i64),
            json!({
                "app_version": APP_VERSION,
                "session_id": inner.session_id,
            }),
        );
        let Some(client) = inner.client else {
            return;
        };
        let mut event = posthog::Event::new("app exited", inner.distinct_id.as_str());
        let _ = event.insert_prop("$session_id", inner.session_id.clone());
        let _ = event.insert_prop("session_duration_ms", duration_ms);
        let _ = event.insert_prop("app_version", APP_VERSION);
        client.capture(event);
        client.flush();
    }
}

fn record_usage(kind: &str, dur_ms: Option<i64>, extra: serde_json::Value) {
    if let Err(e) = record_events(
        &usage_db_path(),
        &[UsageRecord {
            ts: None,
            vault: None,
            kind: kind.to_string(),
            path: None,
            mode: None,
            dur_ms,
            extra: Some(extra),
        }],
    ) {
        log::warn!(target: "agentero::usage", "record {kind} failed: {e}");
    }
}
