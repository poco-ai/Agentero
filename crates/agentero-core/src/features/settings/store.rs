use super::normalize::*;
use super::schema::*;
use crate::decision::SystemOneCredentials;
use crate::error::AppError;
use crate::features::builtin;
use crate::paths::{self, settings_path};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Domain reaction fired after settings are persisted. Receives the same
/// redacted snapshot that `settings_set` returns and broadcasts.
pub type SettingsListener = Arc<dyn Fn(&AppSettings) + Send + Sync>;

/// In-memory + file-backed settings store.
pub struct AppSettingsStore {
    pub(super) inner: Mutex<AppSettings>,
    pub(super) path: PathBuf,
    /// Domain reactions registered by the app assembly; fired after every
    /// successful [`set`](Self::set). Registering from the assembly (instead
    /// of calling domains from here) keeps settings schema-agnostic.
    pub(super) listeners: Mutex<Vec<SettingsListener>>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsGetResult {
    pub settings: AppSettings,
    /// Absolute path to the settings file.
    pub path: String,
    /// Whether the file already existed before this read (false → first run / defaults).
    pub existed: bool,
}

impl AppSettingsStore {
    pub fn load() -> Self {
        let path = settings_path();
        paths::migrate_legacy_file("settings.json", &path);
        let (settings, _existed) = read_file(&path);
        Self {
            inner: Mutex::new(settings),
            path,
            listeners: Mutex::new(Vec::new()),
        }
    }

    /// In-memory store over `settings` for tests. The path is a scratch name
    /// under the temp dir and is only written if the test calls [`set`](Self::set).
    #[cfg(test)]
    pub fn for_tests(settings: AppSettings) -> Self {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        Self {
            inner: Mutex::new(settings),
            path: std::env::temp_dir().join(format!("agentero-settings-for-tests-{nanos}.json")),
            listeners: Mutex::new(Vec::new()),
        }
    }

    /// Register a domain reaction fired after every successful `set`.
    /// Called by the app assembly on behalf of domains (connector port,
    /// agent proxy, import parser, jobs layout cap), so settings keeps no
    /// edges into domain features.
    pub fn subscribe(&self, listener: impl Fn(&AppSettings) + Send + Sync + 'static) {
        if let Ok(mut guard) = self.listeners.lock() {
            guard.push(Arc::new(listener));
        }
    }

    fn notify(&self, settings: &AppSettings) {
        let Ok(listeners) = self.listeners.lock().map(|guard| guard.clone()) else {
            return;
        };
        for listener in listeners.iter() {
            listener(settings);
        }
    }

    pub fn path(&self) -> &PathBuf {
        &self.path
    }

    pub fn mcp_permissions(&self) -> crate::ops::execute::Permissions {
        self.inner
            .lock()
            .map(|settings| crate::ops::execute::Permissions {
                write: settings.mcp_allow_write,
                online: settings.mcp_allow_online,
                full_text: settings.mcp_expose_paper_text,
            })
            .unwrap_or_default()
    }

    pub fn get(&self) -> Result<SettingsGetResult, AppError> {
        let settings = self
            .inner
            .lock()
            .map_err(|_| AppError::message("settings lock poisoned"))?
            .clone();
        let existed = self.path.is_file();
        Ok(SettingsGetResult {
            settings: redact_secrets(settings),
            path: self.path.to_string_lossy().into_owned(),
            existed,
        })
    }

    pub fn set(&self, settings: AppSettings) -> Result<AppSettings, AppError> {
        self.commit(settings, None)
    }

    // A field mask is relative to the sending window's base revision. Stale
    // clients replace only the fields they edited. Arrays and settings groups
    // are whole values, with last committed edit winning for the same key.
    pub fn patch(&self, settings: AppSettings, fields: &[String]) -> Result<AppSettings, AppError> {
        self.commit(settings, Some(fields))
    }

    fn commit(
        &self,
        mut settings: AppSettings,
        fields: Option<&[String]>,
    ) -> Result<AppSettings, AppError> {
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            if let Some(fields) = fields {
                if settings.revision > guard.revision {
                    return Err(AppError::message("Invalid settings base revision"));
                }
                let mut latest = serde_json::to_value(&*guard)?;
                let incoming = serde_json::to_value(settings)?;
                for field in fields {
                    if field == "revision" || latest.get(field).is_none() {
                        return Err(AppError::message(format!(
                            "Unknown settings field: {field}"
                        )));
                    }
                    latest[field] = incoming[field].clone();
                }
                settings = serde_json::from_value(latest)?;
                crate::http::validate_proxy(
                    settings.network_proxy_enabled,
                    &settings.network_proxy_url,
                )?;
            }
            merge_secrets(&mut settings, &guard);
            normalize(&mut settings);
            settings.revision = guard.revision.saturating_add(1);
            persist(&self.path, &settings)?;
            // Never echo raw credentials back to the WebView / settings:changed.
            *guard = settings.clone();
            redact_secrets(settings)
        };
        // Fire domain reactions with the store lock released: listeners read
        // back into the store (e.g. import::refresh_parser_config).
        self.notify(&redacted);
        Ok(redacted)
    }

    /// Resolve a commercial MT API key by provider id (case-insensitive).
    /// Used by `translate_text` so the WebView never needs the plaintext key.
    pub fn translate_api_key(&self, provider: &str) -> Option<String> {
        let key = commercial_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.translate.provider_configs.get(key)?;
        let api_key = cfg.api_key.trim();
        if api_key.is_empty() || is_translate_api_key_mask(api_key) {
            None
        } else {
            Some(api_key.to_string())
        }
    }

    /// Custom translate templates (legacy prompt, system, user). Injected by
    /// `translate_text` for the OpenAI-compatible path. The Agent path reads
    /// the same fields on the frontend.
    pub fn translate_custom_templates(&self) -> (String, String, String) {
        self.inner
            .lock()
            .ok()
            .map(|guard| {
                (
                    guard.translate.custom_prompt.trim().to_string(),
                    guard.translate.custom_system.trim().to_string(),
                    guard.translate.custom_user.trim().to_string(),
                )
            })
            .unwrap_or_default()
    }

    pub fn layout_backend(&self) -> String {
        self.inner
            .lock()
            .ok()
            .map(|guard| guard.layout.backend.clone())
            .filter(|backend| !backend.trim().is_empty())
            .unwrap_or_else(default_layout_backend)
    }

    /// Shared remote parsing parallelism (1–5; out-of-range values clamp).
    pub fn layout_remote_concurrency(&self) -> usize {
        self.inner
            .lock()
            .ok()
            .map(|guard| {
                guard
                    .layout
                    .remote_concurrency
                    .clamp(1, MAX_REMOTE_LAYOUT_CONCURRENCY) as usize
            })
            .unwrap_or_else(|| default_remote_layout_concurrency() as usize)
    }

    /// Magic-wand / import parallelism, seeded into the JobCenter `Import` cap.
    pub fn batch_import_concurrency(&self) -> usize {
        self.inner
            .lock()
            .ok()
            .map(|guard| guard.batch_import_concurrency.max(1) as usize)
            .unwrap_or_else(|| default_batch_import_concurrency() as usize)
    }

    /// Whether imported papers get a background full-text translation job.
    pub fn auto_translate_import(&self) -> bool {
        self.inner
            .lock()
            .ok()
            .map(|guard| guard.translate.auto_translate_import)
            .unwrap_or(false)
    }

    /// Background import-translation parallelism, seeded into the JobCenter
    /// `LayoutTranslate` cap (1–5; out-of-range values fall back to 1).
    pub fn auto_translate_import_concurrency(&self) -> usize {
        self.inner
            .lock()
            .ok()
            .map(|guard| {
                guard
                    .translate
                    .auto_translate_import_concurrency
                    .clamp(1, MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY) as usize
            })
            .unwrap_or_else(|| default_auto_translate_import_concurrency() as usize)
    }

    pub fn body_auto_failover(&self) -> bool {
        self.inner.lock().is_ok_and(|s| s.layout.body_auto_failover)
    }

    /// PAPER.md body-parse engine backend (`local` when unset).
    pub fn parser_backend(&self) -> String {
        self.inner
            .lock()
            .ok()
            .map(|guard| guard.layout.parser_backend.clone())
            .filter(|backend| !backend.trim().is_empty())
            .unwrap_or_else(default_parser_backend)
    }

    /// Resolve a layout-provider API key by provider id (e.g. `paddle`).
    /// Used by the layout_remote commands so the WebView never needs the key.
    ///
    /// The built-in provider resolves here rather than in each caller: it has no
    /// `providerConfigs` card (its key must never be persistable), so without
    /// this the parser engine would see no credentials at all.
    pub fn layout_api_key(&self, provider: &str) -> Option<String> {
        if is_builtin_provider(provider) {
            return builtin::api_key().map(str::to_string);
        }
        let key = layout_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.layout.provider_configs.get(key)?;
        let api_key = cfg.api_key.trim();
        if api_key.is_empty() || is_translate_api_key_mask(api_key) {
            None
        } else {
            Some(api_key.to_string())
        }
    }

    /// Resolve a layout-provider base URL by provider id (empty → None).
    pub fn layout_base_url(&self, provider: &str) -> Option<String> {
        if is_builtin_provider(provider) {
            return Some(builtin::status().base_url);
        }
        let key = layout_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.layout.provider_configs.get(key)?;
        let base_url = cfg.base_url.trim();
        if base_url.is_empty() {
            None
        } else {
            Some(base_url.to_string())
        }
    }

    /// Resolve a layout-provider model id by provider id (empty → None).
    pub fn layout_model(&self, provider: &str) -> Option<String> {
        if is_builtin_provider(provider) {
            return Some(builtin::status().ocr_model);
        }
        let key = layout_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.layout.provider_configs.get(key)?;
        let model = cfg.model.trim();
        if model.is_empty() {
            None
        } else {
            Some(model.to_string())
        }
    }

    /// Resolve a layout-provider OCR prompt override (empty → None).
    pub fn layout_prompt(&self, provider: &str) -> Option<String> {
        let key = layout_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.layout.provider_configs.get(key)?;
        let prompt = cfg.prompt.trim();
        if prompt.is_empty() {
            None
        } else {
            Some(prompt.to_string())
        }
    }

    /// Resolve a layout-provider document language (empty → None; the MinerU
    /// engine falls back to `ch`).
    pub fn layout_language(&self, provider: &str) -> Option<String> {
        let key = layout_provider_settings_key(provider)?;
        let guard = self.inner.lock().ok()?;
        let cfg = guard.layout.provider_configs.get(key)?;
        let language = cfg.language.trim();
        if language.is_empty() {
            None
        } else {
            Some(language.to_string())
        }
    }

    /// Resolve a layout-provider force-OCR flag (default false).
    pub fn layout_is_ocr(&self, provider: &str) -> bool {
        layout_provider_settings_key(provider)
            .and_then(|key| {
                self.inner.lock().ok().map(|guard| {
                    guard
                        .layout
                        .provider_configs
                        .get(key)
                        .is_some_and(|cfg| cfg.is_ocr)
                })
            })
            .unwrap_or(false)
    }

    /// Resolve the MinerU self-hosted switch (default false). Only the MinerU
    /// engine reads it; other providers return false.
    pub fn layout_self_hosted(&self, provider: &str) -> bool {
        layout_provider_settings_key(provider)
            .and_then(|key| {
                self.inner.lock().ok().map(|guard| {
                    guard
                        .layout
                        .provider_configs
                        .get(key)
                        .is_some_and(|cfg| cfg.self_hosted)
                })
            })
            .unwrap_or(false)
    }

    /// Whether [`Self::embedding_config`] resolves to the built-in gateway.
    /// Callers that accept endpoint overrides must ignore them in this case:
    /// the key is shared rather than the user's own, so honouring an override
    /// would let any webview redirect it to an arbitrary host.
    pub fn embedding_is_builtin(&self) -> bool {
        self.inner
            .lock()
            .is_ok_and(|guard| embedding_uses_builtin(&guard.embedding))
    }

    /// Resolve the embedding endpoint (base URL, API key, model): the built-in
    /// gateway unless the source is custom. None when a custom endpoint is
    /// incomplete, which is what disables arXiv recommendations.
    pub fn embedding_config(&self) -> Option<(String, Option<String>, String)> {
        let guard = self.inner.lock().ok()?;
        if embedding_uses_builtin(&guard.embedding) {
            let status = builtin::status();
            return Some((
                status.base_url,
                builtin::api_key().map(str::to_string),
                status.embedding_model,
            ));
        }
        let base_url = guard.embedding.base_url.trim();
        let model = guard.embedding.model.trim();
        if base_url.is_empty() || model.is_empty() {
            return None;
        }
        let api_key = guard.embedding.api_key.trim();
        let key = if api_key.is_empty() || is_translate_api_key_mask(api_key) {
            None
        } else {
            Some(api_key.to_string())
        };
        Some((base_url.to_string(), key, model.to_string()))
    }

    /// Raw stored custom embedding fields `(base_url, api_key, model)` even when
    /// the stored endpoint is incomplete. Used by `probe_embedding` so a draft
    /// can fill in missing fields while still falling back to any already-stored
    /// custom values (especially an existing secret represented as `*` in the UI).
    pub fn embedding_custom_fields(&self) -> (String, Option<String>, String) {
        let Ok(guard) = self.inner.lock() else {
            return (String::new(), None, String::new());
        };
        let base_url = guard.embedding.base_url.trim().to_string();
        let model = guard.embedding.model.trim().to_string();
        let api_key = guard.embedding.api_key.trim();
        let key = if api_key.is_empty() || is_translate_api_key_mask(api_key) {
            None
        } else {
            Some(api_key.to_string())
        };
        (base_url, key, model)
    }

    /// Decision-layer System One credentials. Returns None when the API key is
    /// unset or is a UI mask (`*`-only), so probes never send masks.
    pub fn decision_config(&self) -> Option<SystemOneCredentials> {
        let guard = self.inner.lock().ok()?;
        let api_key = guard.decision.api_key.trim();
        if api_key.is_empty() || is_translate_api_key_mask(api_key) {
            return None;
        }
        Some(SystemOneCredentials {
            api_key: api_key.to_string(),
            base_url: guard.decision.base_url.trim().to_string(),
            model: guard.decision.model.trim().to_string(),
        })
    }

    /// Smart-highlight concurrency, question limit and per-batch timeout, after normalization.
    pub fn smart_highlight_limits(&self) -> (u32, u32, u32) {
        let Ok(guard) = self.inner.lock() else {
            return (
                default_smart_highlight_concurrency(),
                default_smart_highlight_question_limit(),
                default_smart_highlight_timeout_secs(),
            );
        };
        (
            guard.decision.smart_highlight_concurrency,
            guard.decision.smart_highlight_question_limit,
            guard.decision.smart_highlight_timeout_secs,
        )
    }

    /// Raw `(tunnel_id, api_key)` for the built-in ChatGPT tunnel supervisor.
    /// Returns None unless both are set; a UI mask counts as unset so a
    /// `settings_get` → `settings_set` round-trip never leaks or wipes the key.
    pub fn mcp_tunnel_config(&self) -> Option<(String, String)> {
        let guard = self.inner.lock().ok()?;
        let id = guard.mcp_tunnel_id.trim().to_string();
        let key = guard.mcp_tunnel_api_key.trim();
        if id.is_empty() || key.is_empty() || is_translate_api_key_mask(key) {
            return None;
        }
        Some((id, key.to_string()))
    }

    /// Resolve the configured institution proxy (kind, prefix, cookie). None
    /// when the prefix is unset.
    pub fn institution_proxy(
        &self,
    ) -> Option<(
        crate::features::paper::import::institution_proxy::InstitutionProxyKind,
        String,
        String,
    )> {
        let guard = self.inner.lock().ok()?;
        let prefix = normalize_institution_proxy_prefix(&guard.institution_proxy_prefix);
        if prefix.is_empty() {
            return None;
        }
        let kind = resolved_institution_proxy_kind(&guard.institution_proxy_type, &prefix);
        Some((
            kind,
            prefix,
            guard.institution_proxy_cookie.trim().to_string(),
        ))
    }

    /// Resolve the active institution proxy kind and normalized prefix, even
    /// when prefix is empty (for example, CARSI mode before a publisher login).
    pub fn institution_proxy_target(
        &self,
    ) -> Option<(
        crate::features::paper::import::institution_proxy::InstitutionProxyKind,
        String,
    )> {
        let guard = self.inner.lock().ok()?;
        let prefix = normalize_institution_proxy_prefix(&guard.institution_proxy_prefix);
        let kind = resolved_institution_proxy_kind(&guard.institution_proxy_type, &prefix);
        Some((kind, prefix))
    }

    /// Resolve the saved institution proxy cookie for a specific `(kind, prefix)`
    /// bucket without mutating active settings.
    pub fn institution_proxy_cookie_for(
        &self,
        kind: crate::features::paper::import::institution_proxy::InstitutionProxyKind,
        prefix: &str,
    ) -> String {
        let Ok(guard) = self.inner.lock() else {
            return String::new();
        };
        let bucket = institution_proxy_cookie_bucket(kind, prefix);
        if let Some(ref b) = bucket {
            if let Some(cookie) = guard.institution_proxy_cookies.get(b) {
                let trimmed = cookie.trim();
                if !trimmed.is_empty() && !is_translate_api_key_mask(trimmed) {
                    return trimmed.to_string();
                }
            }
        }
        let active_kind = resolved_institution_proxy_kind(
            &guard.institution_proxy_type,
            &guard.institution_proxy_prefix,
        );
        let active_bucket =
            institution_proxy_cookie_bucket(active_kind, &guard.institution_proxy_prefix);
        if bucket.is_some() && bucket == active_bucket {
            let trimmed = guard.institution_proxy_cookie.trim();
            if !trimmed.is_empty() && !is_translate_api_key_mask(trimmed) {
                return trimmed.to_string();
            }
        }
        String::new()
    }

    /// Persist cookies captured after an interactive gateway login without
    /// overwriting unrelated settings changed by another window meanwhile.
    pub fn update_institution_proxy_cookie(
        &self,
        kind: crate::features::paper::import::institution_proxy::InstitutionProxyKind,
        prefix: &str,
        cookie: String,
    ) -> Result<Option<AppSettings>, AppError> {
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let normalized_prefix = normalize_institution_proxy_prefix(prefix);
            let saved_prefix = normalize_institution_proxy_prefix(&guard.institution_proxy_prefix);
            let saved_kind =
                resolved_institution_proxy_kind(&guard.institution_proxy_type, &saved_prefix);
            if saved_prefix != normalized_prefix || saved_kind != kind {
                return Ok(None);
            }
            let cookie = cookie.trim().to_string();
            let mut next = guard.clone();
            next.institution_proxy_cookie = cookie.clone();
            if let Some(bucket) = institution_proxy_cookie_bucket(kind, &normalized_prefix) {
                if cookie.is_empty() {
                    next.institution_proxy_cookies.remove(&bucket);
                } else {
                    next.institution_proxy_cookies.insert(bucket, cookie);
                }
            }
            next.revision = guard.revision.saturating_add(1);
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        if let Some((kind, prefix, cookie)) = self.institution_proxy() {
            crate::features::paper::import::institution_proxy::set_institution_proxy(
                kind, &prefix, &cookie,
            );
        }
        self.notify(&redacted);
        Ok(Some(redacted))
    }

    /// Clear the saved institution proxy cookie for the targeted bucket (or the
    /// active bucket when `prefix` is `None`/empty) while preserving all other
    /// saved institutions' cookies and unrelated settings.
    pub fn clear_institution_proxy_cookie(
        &self,
        prefix: Option<&str>,
    ) -> Result<AppSettings, AppError> {
        let (redacted, cleared_active, active_kind, active_prefix) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let mut next = guard.clone();
            let active_prefix = normalize_institution_proxy_prefix(&next.institution_proxy_prefix);
            let active_kind =
                resolved_institution_proxy_kind(&next.institution_proxy_type, &active_prefix);
            let active_bucket = institution_proxy_cookie_bucket(active_kind, &active_prefix);
            // Backfill legacy single-cookie state before removing the target bucket.
            if let Some(ref bucket) = active_bucket {
                let current_cookie = next.institution_proxy_cookie.trim().to_string();
                if !current_cookie.is_empty() && !is_translate_api_key_mask(&current_cookie) {
                    next.institution_proxy_cookies
                        .entry(bucket.clone())
                        .or_insert(current_cookie);
                }
            }
            let target_bucket = target_clear_bucket(active_kind, &active_prefix, prefix);
            if let Some(ref target) = target_bucket {
                next.institution_proxy_cookies.remove(target);
            }
            let cleared_active = target_bucket.is_none() || target_bucket == active_bucket;
            if cleared_active {
                next.institution_proxy_cookie.clear();
            }
            next.revision = guard.revision.saturating_add(1);
            persist(&self.path, &next)?;
            *guard = next.clone();
            (
                redact_secrets(next),
                cleared_active,
                active_kind,
                active_prefix,
            )
        };
        if cleared_active {
            crate::features::paper::import::institution_proxy::set_institution_proxy(
                active_kind,
                &active_prefix,
                "",
            );
        }
        self.notify(&redacted);
        Ok(redacted)
    }

    /// Stored OpenReview verification cookie. `None` when the user has not
    /// completed the browser check yet.
    pub fn openreview_cookie(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let cookie = guard.openreview_cookie.trim();
        if cookie.is_empty() || is_translate_api_key_mask(cookie) {
            None
        } else {
            Some(cookie.to_string())
        }
    }

    /// Persist the credential captured by the OpenReview verification window
    /// without overwriting settings another window changed meanwhile. Mirrors
    /// [`Self::update_institution_proxy_cookie`]: persist, sync the process-wide
    /// download credential, then notify settings listeners.
    pub fn update_openreview_auth(
        &self,
        cookie: String,
        expires_at: i64,
    ) -> Result<Option<AppSettings>, AppError> {
        let cookie = crate::features::paper::import::openreview::verification_cookies(&cookie);
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let mut next = guard.clone();
            next.openreview_cookie = cookie.clone();
            next.openreview_cookie_expires_at = expires_at.max(0);
            next.revision = guard.revision.saturating_add(1);
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        crate::features::paper::import::openreview::set_openreview_cookie(&cookie);
        self.notify(&redacted);
        Ok(Some(redacted))
    }

    /// Stored AlphaXiv API key. `None` when unset or when the value is still
    /// a UI mask, so a probe never sends `*`.
    pub fn alphaxiv_api_key(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let key = guard.alphaxiv.api_key.trim();
        if key.is_empty() || is_translate_api_key_mask(key) {
            None
        } else {
            Some(key.to_string())
        }
    }

    /// Persist a key that already passed `GET /folders/v3`. That response has
    /// no account, so the profile fields are stored as given. The snapshot
    /// echoed to the WebView is masked.
    pub fn update_alphaxiv_auth(
        &self,
        api_key: String,
        username: String,
        email: String,
        real_name: String,
    ) -> Result<AppSettings, AppError> {
        let api_key = api_key.trim().to_string();
        if api_key.is_empty() || is_translate_api_key_mask(&api_key) {
            return Err(AppError::domain(
                "alphaxiv_key_missing",
                "AlphaXiv API key is not set",
            ));
        }
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let mut next = guard.clone();
            next.alphaxiv.api_key = api_key;
            next.alphaxiv.username = username.trim().to_string();
            next.alphaxiv.email = email.trim().to_string();
            next.alphaxiv.real_name = real_name.trim().to_string();
            next.revision = guard.revision.saturating_add(1);
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        self.notify(&redacted);
        Ok(redacted)
    }

    /// Drop the AlphaXiv key and the saved profile.
    pub fn clear_alphaxiv_auth(&self) -> Result<AppSettings, AppError> {
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let mut next = guard.clone();
            next.alphaxiv = AlphaXivSettings::default();
            next.revision = guard.revision.saturating_add(1);
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        self.notify(&redacted);
        Ok(redacted)
    }

    /// Resolve the configured EasyScholar key. Returns None when unset or when
    /// the stored value is a UI mask (`*`-only), so probes never send masks.
    pub fn easy_scholar_key(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let key = guard.easy_scholar_key.trim();
        if key.is_empty() || is_translate_api_key_mask(key) {
            None
        } else {
            Some(key.to_string())
        }
    }

    /// 解析已配置的知乎 Access Secret。未配置或仍是 UI 掩码时返回 None。
    pub fn zhihu_access_secret(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let key = guard.zhihu_access_secret.trim();
        if key.is_empty() || is_translate_api_key_mask(key) {
            None
        } else {
            Some(key.to_string())
        }
    }
}

pub(super) fn read_file(path: &PathBuf) -> (AppSettings, bool) {
    if !path.is_file() {
        return (AppSettings::default(), false);
    }
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<AppSettings>(&raw) {
            Ok(mut s) => {
                normalize(&mut s);
                (s, true)
            }
            Err(e) => {
                log::warn!(
                    target: "agentero::settings",
                    "invalid settings.json ({}): {e}; using defaults",
                    path.display()
                );
                (AppSettings::default(), true)
            }
        },
        Err(e) => {
            log::warn!(
                target: "agentero::settings",
                "failed to read settings.json: {e}"
            );
            (AppSettings::default(), false)
        }
    }
}

pub(super) fn persist(path: &Path, settings: &AppSettings) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Owner-only (0o600 on Unix) when secrets (BYOK keys) may live in this JSON.
    crate::fs::json_store_with(path, settings, &crate::fs::AtomicOpts::OWNER_ONLY)
}
