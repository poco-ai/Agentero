//! Desktop integration for the built-in Agentero Harness:
//! - Settings DTOs + `*`-mask secret redaction (`<config>/agent/settings.json`)
//! - Automatic Credits `sk_` API key provisioning from the signed-in desktop
//!   account (`POST /api/desktop/agent-key` → `<config>/agent/credits-key.json`)
//! - Runtime environment injection when spawning `agentero-cli agent --acp`.

use crate::models::AGENTERO_AGENT_ID;
use crate::AgentWarmPool;
use agentero_core::error::AppError;
pub use agentero_harness::config::AgentSettings;
use agentero_harness::config::{
    agent_config_dir, preset as find_preset, Protocol, ProviderSettings, DEFAULT_PROVIDER, PRESETS,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// Dependency inversion so `features::agent` never imports `crate::app`.
#[async_trait]
pub trait AccountAuthProvider: Send + Sync + 'static {
    fn api_origin(&self) -> String;
    async fn session_bearer(&self) -> Option<String>;
}

static ACCOUNT_AUTH: OnceLock<Arc<dyn AccountAuthProvider>> = OnceLock::new();

pub fn init_account_auth(provider: Arc<dyn AccountAuthProvider>) {
    let _ = ACCOUNT_AUTH.set(provider);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreditsKeyCache {
    pub api_origin: String,
    pub bearer_fingerprint: String,
    pub key: String,
    pub base_url: String,
    #[serde(default)]
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CreditsStatus {
    pub signed_in: bool,
    pub provisioned: bool,
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPresetDto {
    pub id: String,
    pub name: String,
    /// UI category: `cloud` | `international` | `china` | `local` | `custom`.
    pub category: String,
    pub protocol: String,
    pub default_base_url: String,
    pub default_model: String,
    pub requires_api_key: bool,
    pub is_custom: bool,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HarnessProviderConfigDto {
    /// Redacted (`*`-mask) over IPC when non-empty.
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    pub protocol: String,
    pub display_name: String,
    pub is_custom: bool,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSettingsDto {
    pub provider: String,
    pub model: String,
    pub fast_model: String,
    pub vision_model: String,
    pub approval_mode: String,
    pub providers: BTreeMap<String, HarnessProviderConfigDto>,
    pub presets: Vec<HarnessPresetDto>,
    pub account_signed_in: bool,
    pub credits_provisioned: bool,
    pub credits_default_model: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSettingsPatch {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub fast_model: Option<String>,
    pub vision_model: Option<String>,
    pub approval_mode: Option<String>,
    /// Target provider entry under `providers` when patching credentials/URL.
    pub provider_id: Option<String>,
    /// Plaintext secret, `*`-mask (unchanged), or `""` (clear).
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub provider_model: Option<String>,
    /// Wire protocol override (`openai-chat` | `openai-responses` | `anthropic` | `gemini`).
    pub protocol: Option<String>,
    /// Friendly display name for custom providers.
    pub display_name: Option<String>,
    /// Remove a user-defined custom provider by ID.
    pub delete_provider: Option<String>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HarnessMemoryPathsDto {
    pub user_profile: String,
    pub user_profile_exists: bool,
    pub workspace_memory: Option<String>,
    pub workspace_memory_exists: bool,
    pub memory_dir: Option<String>,
}

fn credits_cache_path() -> PathBuf {
    agent_config_dir().join("credits-key.json")
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

pub fn mask_secret(secret: &str) -> String {
    let n = secret.trim().chars().count();
    if n == 0 {
        String::new()
    } else {
        "*".repeat(n)
    }
}

pub fn is_secret_mask(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.chars().all(|c| c == '*')
}

fn read_credits_cache() -> Option<CreditsKeyCache> {
    let text = std::fs::read_to_string(credits_cache_path()).ok()?;
    serde_json::from_str::<CreditsKeyCache>(&text)
        .ok()
        .filter(|c| !c.key.trim().is_empty())
}

fn write_credits_cache(cache: &CreditsKeyCache) -> Result<(), AppError> {
    let path = credits_cache_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(cache)?;
    agentero_core::fs::atomic_write_with(
        &path,
        &bytes,
        &agentero_core::fs::AtomicOpts::OWNER_ONLY,
    )?;
    Ok(())
}

fn clear_credits_cache() {
    let _ = std::fs::remove_file(credits_cache_path());
}

const DESKTOP_AGENT_KEY_NAME: &str = "Agentero Desktop Harness";
const MAX_DESKTOP_AGENT_KEYS: usize = 5;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentKeyEnvelope {
    data: AgentKeyPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentKeyPayload {
    key: String,
    base_url: String,
    default_model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountApiKeyListEnvelope {
    data: AccountApiKeyListPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountApiKeyListPayload {
    items: Vec<AccountApiKeyItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountApiKeyItem {
    id: String,
    name: String,
    revoked_at: Option<String>,
    created_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountApiKeyCreateEnvelope {
    data: AccountApiKeyCreatePayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountApiKeyCreatePayload {
    key: String,
}

/// Fallback for SaaS deployments that predate `POST /api/desktop/agent-key`:
/// uses the bearer-authenticated `/api/account/api-keys` endpoints with the
/// same 5-key rotation cap.
async fn provision_via_account_api_keys(
    client: &reqwest::Client,
    origin: &str,
    bearer: &str,
) -> Result<Option<AgentKeyPayload>, AppError> {
    let base = origin.trim_end_matches('/');
    let list_url = format!("{base}/api/account/api-keys?page=1&pageSize=100");
    if let Ok(resp) = client.get(&list_url).bearer_auth(bearer).send().await {
        if resp.status().is_success() {
            if let Ok(listed) = resp.json::<AccountApiKeyListEnvelope>().await {
                let mut active: Vec<AccountApiKeyItem> = listed
                    .data
                    .items
                    .into_iter()
                    .filter(|k| k.revoked_at.is_none() && k.name == DESKTOP_AGENT_KEY_NAME)
                    .collect();
                active.sort_by(|a, b| b.created_at.cmp(&a.created_at));
                for stale in active
                    .into_iter()
                    .skip(MAX_DESKTOP_AGENT_KEYS.saturating_sub(1))
                {
                    let del_url = format!("{base}/api/account/api-keys/{}", stale.id);
                    let _ = client.delete(&del_url).bearer_auth(bearer).send().await;
                }
            }
        }
    }

    let create_url = format!("{base}/api/account/api-keys");
    let response = client
        .post(&create_url)
        .bearer_auth(bearer)
        .json(&serde_json::json!({ "name": DESKTOP_AGENT_KEY_NAME }))
        .send()
        .await
        .map_err(|e| AppError::message(format!("account api-key creation failed: {e}")))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        log::warn!(
            target: "agentero::agent",
            "fallback /api/account/api-keys returned {status}: {}",
            agentero_core::http::http_err_snippet(&body)
        );
        return Ok(None);
    }
    let created: AccountApiKeyCreateEnvelope = response
        .json()
        .await
        .map_err(|e| AppError::message(format!("invalid account api-key response: {e}")))?;
    Ok(Some(AgentKeyPayload {
        key: created.data.key,
        base_url: format!("{base}/v1"),
        default_model: None,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentModelsEnvelope {
    data: AgentModelsPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentModelsPayload {
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    default_model: Option<String>,
}

/// Query `GET /api/agent/models` (session-authenticated, does not burn `sk_`
/// rate limits and returns `AGENT_DEFAULT_MODEL` even when upstream `/v1/models`
/// is throttled), falling back to `GET /v1/models` if unavailable.
async fn probe_gateway_default_model(
    origin: &str,
    bearer: &str,
    base_url: &str,
    api_key: &str,
) -> Option<String> {
    if let Ok(client) = agentero_core::http::client(Duration::from_secs(10)) {
        let url = format!("{}/api/agent/models", origin.trim_end_matches('/'));
        if let Ok(resp) = client.get(&url).bearer_auth(bearer).send().await {
            if resp.status().is_success() {
                if let Ok(env) = resp.json::<AgentModelsEnvelope>().await {
                    let def = env
                        .data
                        .default_model
                        .map(|m| m.trim().to_string())
                        .filter(|m| !m.is_empty())
                        .or_else(|| {
                            env.data
                                .models
                                .iter()
                                .find(|m| !m.trim().is_empty())
                                .cloned()
                        });
                    let mut models = env.data.models;
                    if let Some(d) = &def {
                        if !models.iter().any(|m| m == d) {
                            models.insert(0, d.clone());
                        }
                    }
                    agentero_harness::config::seed_models_cache(
                        agentero_harness::config::Protocol::OpenaiChat,
                        base_url,
                        &models,
                        def.as_deref(),
                    );
                    if def.is_some() {
                        return def;
                    }
                }
            }
        }
    }

    let mut settings = AgentSettings {
        provider: Some(DEFAULT_PROVIDER.to_string()),
        ..Default::default()
    };
    settings.providers.insert(
        DEFAULT_PROVIDER.to_string(),
        ProviderSettings {
            api_key: Some(api_key.to_string()),
            base_url: Some(base_url.to_string()),
            ..Default::default()
        },
    );
    let config = agentero_harness::config::ModelConfig::resolve(&settings, None).ok()?;
    let models = tokio::time::timeout(Duration::from_secs(8), config.list_models())
        .await
        .ok()?
        .ok()?;
    models.into_iter().find(|m| !m.trim().is_empty())
}

/// Exchange the signed-in desktop bearer session for a personal `sk_` gateway
/// key when missing, stale, or `force_refresh` is true. Returns `true` when
/// the cached key changed (so warm connections should be recycled).
pub async fn sync_credits_key(force_refresh: bool) -> Result<(CreditsStatus, bool), AppError> {
    let Some(auth) = ACCOUNT_AUTH.get() else {
        return Ok((CreditsStatus::default(), false));
    };
    let origin = auth.api_origin();
    let Some(bearer) = auth.session_bearer().await else {
        let had = read_credits_cache().is_some();
        if had {
            clear_credits_cache();
        }
        return Ok((
            CreditsStatus {
                signed_in: false,
                provisioned: false,
                default_model: None,
            },
            had,
        ));
    };

    let fp = sha256_hex(bearer.trim());
    if force_refresh {
        agentero_harness::config::invalidate_models_cache();
    } else if let Some(mut cached) = read_credits_cache() {
        if cached.api_origin == origin && cached.bearer_fingerprint == fp {
            let mut updated_model = false;
            if cached.default_model.is_none() {
                if let Some(probed) = probe_gateway_default_model(
                    &origin,
                    bearer.trim(),
                    &cached.base_url,
                    &cached.key,
                )
                .await
                {
                    cached.default_model = Some(probed);
                    let _ = write_credits_cache(&cached);
                    updated_model = true;
                }
            }
            return Ok((
                CreditsStatus {
                    signed_in: true,
                    provisioned: true,
                    default_model: cached.default_model,
                },
                updated_model,
            ));
        }
    }

    let client = agentero_core::http::client(Duration::from_secs(15))?;
    let url = format!("{}/api/desktop/agent-key", origin.trim_end_matches('/'));
    let response = client
        .post(&url)
        .bearer_auth(bearer.trim())
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await
        .map_err(|e| AppError::message(format!("credits key exchange failed: {e}")))?;

    let payload = if response.status().is_success() {
        let envelope: AgentKeyEnvelope = response
            .json()
            .await
            .map_err(|e| AppError::message(format!("invalid agent-key response: {e}")))?;
        Some(envelope.data)
    } else if response.status().as_u16() == 404 {
        provision_via_account_api_keys(&client, &origin, bearer.trim()).await?
    } else {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        log::warn!(
            target: "agentero::agent",
            "desktop agent-key exchange returned {status}: {}",
            agentero_core::http::http_err_snippet(&body)
        );
        None
    };

    let Some(issued) = payload else {
        // Keep a previously cached key for the same session on transient 5xx.
        if let Some(cached) = read_credits_cache().filter(|c| c.bearer_fingerprint == fp) {
            return Ok((
                CreditsStatus {
                    signed_in: true,
                    provisioned: true,
                    default_model: cached.default_model,
                },
                false,
            ));
        }
        return Ok((
            CreditsStatus {
                signed_in: true,
                provisioned: false,
                default_model: None,
            },
            false,
        ));
    };

    let mut default_model = issued
        .default_model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty());
    if default_model.is_none() {
        default_model =
            probe_gateway_default_model(&origin, bearer.trim(), &issued.base_url, &issued.key)
                .await;
    }
    let cache = CreditsKeyCache {
        api_origin: origin,
        bearer_fingerprint: fp,
        key: issued.key,
        base_url: issued.base_url,
        default_model,
    };
    write_credits_cache(&cache)?;
    Ok((
        CreditsStatus {
            signed_in: true,
            provisioned: true,
            default_model: cache.default_model,
        },
        true,
    ))
}

/// Ensure Credits credentials are cached before starting a turn on the
/// built-in harness; recycles unauthenticated warm connections if a new key
/// was provisioned.
pub async fn ensure_credits_for_turn(warm_pool: &AgentWarmPool) {
    let settings = AgentSettings::load();
    let provider = settings
        .provider
        .as_deref()
        .unwrap_or(DEFAULT_PROVIDER)
        .trim();
    if !provider.eq_ignore_ascii_case(DEFAULT_PROVIDER) {
        return;
    }
    let has_manual_key = settings
        .providers
        .get(DEFAULT_PROVIDER)
        .and_then(|p| p.api_key.as_deref())
        .is_some_and(|k| !k.trim().is_empty());
    if has_manual_key {
        return;
    }
    if let Ok((_, changed)) = sync_credits_key(false).await {
        if changed {
            warm_pool.discard_agent(AGENTERO_AGENT_ID);
        }
    }
}

/// Inject cached Credits gateway credentials into the `agentero-cli agent --acp`
/// child environment when the active provider is `agentero` and no manual
/// override is present.
pub fn inject_harness_runtime_env(child_env: &mut HashMap<String, String>) {
    let settings = AgentSettings::load();
    let provider = child_env
        .get("AGENTERO_MODEL_PROVIDER")
        .map(String::as_str)
        .or(settings.provider.as_deref())
        .unwrap_or(DEFAULT_PROVIDER)
        .trim();
    if !provider.eq_ignore_ascii_case(DEFAULT_PROVIDER) {
        return;
    }
    let manual = settings.providers.get(DEFAULT_PROVIDER);
    let has_manual_key = child_env
        .get("AGENTERO_MODEL_API_KEY")
        .is_some_and(|k| !k.trim().is_empty())
        || manual
            .and_then(|p| p.api_key.as_deref())
            .is_some_and(|k| !k.trim().is_empty());
    let Some(cached) = read_credits_cache() else {
        return;
    };
    if !has_manual_key {
        child_env.insert("AGENTERO_MODEL_API_KEY".into(), cached.key);
    }
    let has_manual_url = child_env
        .get("AGENTERO_MODEL_BASE_URL")
        .is_some_and(|u| !u.trim().is_empty())
        || manual
            .and_then(|p| p.base_url.as_deref())
            .is_some_and(|u| !u.trim().is_empty());
    if !has_manual_url && !cached.base_url.trim().is_empty() {
        child_env.insert("AGENTERO_MODEL_BASE_URL".into(), cached.base_url);
    }
    let has_manual_model = child_env
        .get("AGENTERO_MODEL")
        .is_some_and(|m| !m.trim().is_empty())
        || manual
            .and_then(|p| p.model.as_deref())
            .is_some_and(|m| !m.trim().is_empty())
        || settings
            .model
            .as_deref()
            .is_some_and(|m| !m.trim().is_empty());
    if !has_manual_model {
        if let Some(default_model) = cached.default_model.filter(|m| !m.trim().is_empty()) {
            child_env.insert("AGENTERO_MODEL".into(), default_model);
        }
    }
}

/// Populate `AGENTERO_MODEL_*` for a remote SSH harness launch from local
/// `AgentSettings` and any cached Credits key, without overwriting explicit
/// per-agent env overrides.
pub fn inject_remote_harness_env(child_env: &mut HashMap<String, String>) {
    let settings = AgentSettings::load();
    let provider = child_env
        .get("AGENTERO_MODEL_PROVIDER")
        .cloned()
        .or_else(|| settings.provider.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PROVIDER.to_string());
    child_env
        .entry("AGENTERO_MODEL_PROVIDER".into())
        .or_insert_with(|| provider.clone());

    if let Some(cfg) = settings.providers.get(&provider) {
        if let Some(key) = cfg.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            child_env
                .entry("AGENTERO_MODEL_API_KEY".into())
                .or_insert_with(|| key.trim().to_string());
        }
        if let Some(url) = cfg.base_url.as_deref().filter(|u| !u.trim().is_empty()) {
            child_env
                .entry("AGENTERO_MODEL_BASE_URL".into())
                .or_insert_with(|| url.trim().to_string());
        }
        if let Some(m) = cfg.model.as_deref().filter(|m| !m.trim().is_empty()) {
            child_env
                .entry("AGENTERO_MODEL".into())
                .or_insert_with(|| m.trim().to_string());
        }
        if let Some(proto) = cfg.protocol {
            child_env
                .entry("AGENTERO_MODEL_PROTOCOL".into())
                .or_insert_with(|| proto.as_str().to_string());
        }
    }
    if let Some(m) = settings.model.as_deref().filter(|m| !m.trim().is_empty()) {
        child_env
            .entry("AGENTERO_MODEL".into())
            .or_insert_with(|| m.trim().to_string());
    }
    if let Some(fast) = settings
        .fast_model
        .as_deref()
        .filter(|m| !m.trim().is_empty())
    {
        child_env
            .entry("AGENTERO_FAST_MODEL".into())
            .or_insert_with(|| fast.trim().to_string());
    }
    if let Some(vision) = settings
        .vision_model
        .as_deref()
        .filter(|m| !m.trim().is_empty())
    {
        child_env
            .entry("AGENTERO_VISION_MODEL".into())
            .or_insert_with(|| vision.trim().to_string());
    }
    inject_harness_runtime_env(child_env);
}

fn presets_dto(settings: &AgentSettings) -> Vec<HarnessPresetDto> {
    let mut out: Vec<HarnessPresetDto> = PRESETS
        .iter()
        .map(|p| {
            let has_api_key = settings
                .providers
                .get(p.id)
                .and_then(|cfg| cfg.api_key.as_deref())
                .is_some_and(|k| !k.trim().is_empty());
            HarnessPresetDto {
                id: p.id.to_string(),
                name: p.name.to_string(),
                category: p.category.to_string(),
                protocol: p.protocol.as_str().to_string(),
                default_base_url: p.base_url.to_string(),
                default_model: p.default_model.to_string(),
                requires_api_key: !p.key_env.is_empty(),
                is_custom: false,
                has_api_key,
            }
        })
        .collect();

    for (id, cfg) in &settings.providers {
        if find_preset(id).is_some() {
            continue;
        }
        let name = cfg
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id.as_str())
            .to_string();
        let base_url = cfg.base_url.clone().unwrap_or_default();
        let is_local = agentero_harness::config::is_local_base_url(&base_url);
        out.push(HarnessPresetDto {
            id: id.clone(),
            name,
            category: "custom".to_string(),
            protocol: cfg
                .protocol
                .unwrap_or(Protocol::OpenaiChat)
                .as_str()
                .to_string(),
            default_base_url: base_url,
            default_model: cfg.model.clone().unwrap_or_default(),
            requires_api_key: !is_local,
            is_custom: true,
            has_api_key: cfg.api_key.as_deref().is_some_and(|k| !k.trim().is_empty()),
        });
    }
    out
}

pub fn build_settings_dto(settings: &AgentSettings, status: &CreditsStatus) -> HarnessSettingsDto {
    let provider = settings
        .provider
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PROVIDER.to_string());
    let providers = settings
        .providers
        .iter()
        .map(|(id, cfg)| {
            let is_custom = cfg.custom || find_preset(id).is_none();
            (
                id.clone(),
                HarnessProviderConfigDto {
                    api_key: cfg.api_key.as_deref().map(mask_secret).unwrap_or_default(),
                    base_url: cfg.base_url.clone().unwrap_or_default(),
                    model: cfg.model.clone().unwrap_or_default(),
                    protocol: cfg
                        .protocol
                        .map(|p| p.as_str().to_string())
                        .unwrap_or_default(),
                    display_name: cfg.display_name.clone().unwrap_or_default(),
                    is_custom,
                },
            )
        })
        .collect();
    HarnessSettingsDto {
        provider,
        model: settings.model.clone().unwrap_or_default(),
        fast_model: settings
            .fast_model
            .as_deref()
            .map(str::trim)
            .unwrap_or_default()
            .to_string(),
        vision_model: settings
            .vision_model
            .as_deref()
            .map(str::trim)
            .unwrap_or_default()
            .to_string(),
        approval_mode: settings
            .approval_mode
            .clone()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| "default".to_string()),
        providers,
        presets: presets_dto(settings),
        account_signed_in: status.signed_in,
        credits_provisioned: status.provisioned,
        credits_default_model: status.default_model.clone(),
    }
}

fn trim_opt(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

static SETTINGS_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn apply_patch_to(
    settings: &mut AgentSettings,
    patch: HarnessSettingsPatch,
) -> Result<(), AppError> {
    let mut provider_changed = false;
    if let Some(provider) = patch.provider {
        let prev_provider = settings
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_PROVIDER);
        let next_opt = trim_opt(&provider);
        let next_provider = next_opt.as_deref().unwrap_or(DEFAULT_PROVIDER);
        provider_changed = !prev_provider.eq_ignore_ascii_case(next_provider);
        settings.provider = next_opt;
    }
    if let Some(model) = patch.model {
        settings.model = trim_opt(&model);
    } else if provider_changed {
        settings.model = None;
    }
    if let Some(fast_model) = patch.fast_model {
        settings.fast_model = trim_opt(&fast_model);
    } else if provider_changed {
        settings.fast_model = None;
    }
    if let Some(vision_model) = patch.vision_model {
        settings.vision_model = trim_opt(&vision_model);
    } else if provider_changed {
        settings.vision_model = None;
    }
    if let Some(mode) = patch.approval_mode {
        let trimmed = mode.trim();
        if !trimmed.is_empty() && agentero_harness::agent::ApprovalMode::parse(trimmed).is_none() {
            return Err(AppError::domain(
                "invalid_approval_mode",
                format!("unknown approval mode: {trimmed}"),
            ));
        }
        settings.approval_mode = trim_opt(trimmed);
    }
    if let Some(delete_id) = patch.delete_provider.and_then(|p| trim_opt(&p)) {
        if find_preset(&delete_id).is_some() {
            return Err(AppError::domain(
                "cannot_delete_builtin_provider",
                format!("cannot delete built-in provider `{delete_id}`"),
            ));
        }
        settings.providers.remove(&delete_id);
        if settings
            .provider
            .as_deref()
            .is_some_and(|cur| cur.eq_ignore_ascii_case(&delete_id))
        {
            settings.provider = Some("openai".to_string());
            settings.model = None;
            settings.fast_model = None;
            settings.vision_model = None;
        }
        agentero_harness::config::invalidate_models_cache();
        return Ok(());
    }
    if let Some(provider_id) = patch.provider_id.and_then(|p| trim_opt(&p)) {
        let is_custom = find_preset(&provider_id).is_none();
        let entry: &mut ProviderSettings = settings.providers.entry(provider_id).or_default();
        if is_custom {
            entry.custom = true;
        }
        let mut invalidate = false;
        if let Some(raw_key) = patch.api_key {
            if !is_secret_mask(&raw_key) {
                entry.api_key = trim_opt(&raw_key);
                invalidate = true;
            }
        }
        if let Some(url) = patch.base_url {
            entry.base_url = trim_opt(&url);
            invalidate = true;
        }
        if let Some(pmodel) = patch.provider_model {
            entry.model = trim_opt(&pmodel);
        }
        if let Some(raw_proto) = patch.protocol {
            let trimmed = raw_proto.trim();
            if trimmed.is_empty() {
                entry.protocol = None;
            } else {
                let parsed = Protocol::parse(trimmed).ok_or_else(|| {
                    AppError::domain(
                        "invalid_protocol",
                        format!("unknown wire protocol: {trimmed}"),
                    )
                })?;
                entry.protocol = Some(parsed);
            }
            invalidate = true;
        }
        if let Some(name) = patch.display_name {
            entry.display_name = trim_opt(&name);
        }
        if invalidate {
            agentero_harness::config::invalidate_models_cache();
        }
    }
    Ok(())
}

pub fn apply_patch(patch: HarnessSettingsPatch) -> Result<AgentSettings, AppError> {
    let _guard = SETTINGS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut settings = AgentSettings::load();
    apply_patch_to(&mut settings, patch)?;
    settings
        .save()
        .map_err(|e| AppError::message(format!("cannot save harness settings: {e}")))?;
    Ok(settings)
}

const USER_PROFILE_STARTER_TEMPLATE: &str = "# User Research Profile\n\n<!-- Add durable research preferences here (e.g. preferred language, venue style, LaTeX/citation conventions). -->\n";

fn resolve_memory_paths_at(
    profile_path: &Path,
    vault_path: Option<&str>,
    ensure_user_profile: bool,
) -> Result<HarnessMemoryPathsDto, AppError> {
    if ensure_user_profile && !profile_path.exists() {
        if let Some(parent) = profile_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        agentero_core::fs::atomic_write(profile_path, USER_PROFILE_STARTER_TEMPLATE.as_bytes())?;
    }

    let local_vault = vault_path
        .map(str::trim)
        .filter(|v| !v.is_empty() && !v.starts_with("remote:") && !v.starts_with("agentero:"));

    let (workspace_memory, workspace_memory_exists, memory_dir) = if let Some(v) = local_vault {
        let vault = Path::new(v);
        if vault.is_dir() {
            let dir = agentero_harness::memory::project_memory_dir(vault, Some(vault));
            let memory_file = dir.join("MEMORY.md");
            let exists = memory_file.is_file();
            (
                Some(memory_file.to_string_lossy().into_owned()),
                exists,
                Some(dir.to_string_lossy().into_owned()),
            )
        } else {
            (None, false, None)
        }
    } else {
        (None, false, None)
    };

    Ok(HarnessMemoryPathsDto {
        user_profile: profile_path.to_string_lossy().into_owned(),
        user_profile_exists: profile_path.is_file(),
        workspace_memory,
        workspace_memory_exists,
        memory_dir,
    })
}

pub fn resolve_memory_paths(
    vault_path: Option<&str>,
    ensure_user_profile: bool,
) -> Result<HarnessMemoryPathsDto, AppError> {
    let profile_path = agentero_harness::memory::user_profile_path();
    resolve_memory_paths_at(&profile_path, vault_path, ensure_user_profile)
}

/// Curated fallback model suggestions per provider when `/models` is unauthenticated
/// or unsupported by a third-party gateway.
pub fn curated_models_for_provider(provider: &str) -> Vec<String> {
    let key = provider.trim().to_ascii_lowercase();
    let list: &[&str] = match key.as_str() {
        "agentero" => &[
            "deepseek-ai/DeepSeek-V4-Pro",
            "moonshotai/Kimi-K2.7-Code",
            "zai-org/GLM-5.3",
            "Qwen/Qwen3.8-27B",
            "deepseek-ai/DeepSeek-V4.1-Flash",
        ],
        "openai" => &[
            "gpt-4.1",
            "gpt-5",
            "gpt-5-mini",
            "gpt-5-codex",
            "o3",
            "o4-mini",
        ],
        "anthropic" => &["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"],
        "gemini" => &[
            "gemini-2.5-pro",
            "gemini-2.5-flash",
            "gemini-2.5-flash-lite",
        ],
        "deepseek" => &["deepseek-chat", "deepseek-reasoner"],
        "xai" => &["grok-3", "grok-3-mini", "grok-4"],
        "openrouter" => &[
            "anthropic/claude-sonnet-4.5",
            "openai/gpt-5",
            "google/gemini-2.5-pro",
            "deepseek/deepseek-r1",
        ],
        "groq" => &[
            "llama-3.3-70b-versatile",
            "qwen-qwq-32b",
            "deepseek-r1-distill-llama-70b",
        ],
        "mistral" => &[
            "mistral-large-latest",
            "codestral-latest",
            "mistral-small-latest",
        ],
        "perplexity" => &["sonar-pro", "sonar", "sonar-reasoning-pro"],
        "together" => &[
            "meta-llama/Llama-3.3-70B-Instruct-Turbo",
            "deepseek-ai/DeepSeek-V3",
            "deepseek-ai/DeepSeek-R1",
        ],
        "fireworks" => &[
            "accounts/fireworks/models/deepseek-v3",
            "accounts/fireworks/models/deepseek-r1",
        ],
        "nvidia" => &["deepseek-ai/deepseek-r1", "meta/llama-3.3-70b-instruct"],
        "github" => &["gpt-4o", "gpt-4.1", "o4-mini"],
        "moonshot" => &["kimi-k2-0905-preview", "moonshot-v1-128k"],
        "dashscope" => &["qwen3-max", "qwen-plus", "qwq-plus", "qwen-vl-max"],
        "zhipu" => &["glm-4.6", "glm-4.5-air", "glm-4v-plus"],
        "siliconflow" => &[
            "deepseek-ai/DeepSeek-V3",
            "deepseek-ai/DeepSeek-R1",
            "Qwen/Qwen3-235B-A22B",
        ],
        "volcengine" => &[
            "doubao-1-5-pro-32k-250115",
            "deepseek-v3-250324",
            "deepseek-r1-250120",
        ],
        "minimax" => &["MiniMax-M1", "MiniMax-Text-01"],
        "stepfun" => &["step-2-16k", "step-1-flash", "step-1v-8k"],
        "yi" => &["yi-lightning", "yi-large"],
        "baichuan" => &["Baichuan4-Turbo", "Baichuan4-Air"],
        "hunyuan" => &["hunyuan-turbos-latest", "hunyuan-t1-latest"],
        "ppio" => &[
            "deepseek/deepseek-v3",
            "deepseek/deepseek-r1",
            "qwen/qwen3-235b-a22b",
        ],
        "ollama" => &["qwen2.5-coder:14b", "llama3.3:latest", "deepseek-r1:14b"],
        "lmstudio" => &["qwen2.5-coder-14b-instruct", "deepseek-r1-distill-qwen-14b"],
        "vllm" => &["Qwen/Qwen2.5-Coder-14B-Instruct"],
        _ => &[],
    };
    if !list.is_empty() {
        return list.iter().map(|s| (*s).to_string()).collect();
    }
    find_preset(&key)
        .map(|p| p.default_model.trim())
        .filter(|m| !m.is_empty())
        .map(|m| vec![m.to_string()])
        .unwrap_or_default()
}

fn dedup_models(models: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(models.len());
    for m in models {
        let trimmed = m.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Discover models available for the currently selected harness provider,
/// querying `/models` when credentials (or local Ollama) are ready and falling
/// back to curated family IDs when the provider has no key yet or omits `/models`.
pub async fn list_available_models() -> Result<Vec<String>, AppError> {
    let mut settings = AgentSettings::load();
    let provider = settings
        .provider
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PROVIDER.to_string());

    if provider.eq_ignore_ascii_case(DEFAULT_PROVIDER) {
        let _ = sync_credits_key(false).await;
        if let Some(cached) = read_credits_cache() {
            let entry = settings
                .providers
                .entry(DEFAULT_PROVIDER.to_string())
                .or_default();
            if entry.api_key.as_deref().is_none_or(|k| k.trim().is_empty()) {
                entry.api_key = Some(cached.key);
            }
            if entry
                .base_url
                .as_deref()
                .is_none_or(|u| u.trim().is_empty())
                && !cached.base_url.trim().is_empty()
            {
                entry.base_url = Some(cached.base_url);
            }
            if entry.model.as_deref().is_none_or(|m| m.trim().is_empty()) {
                entry.model = cached.default_model;
            }
        }
    }

    let config = agentero_harness::config::ModelConfig::resolve(&settings, None)
        .map_err(|e| AppError::message(e.to_string()))?;
    let is_local = agentero_harness::config::is_local_base_url(&config.base_url);
    let fallback = curated_models_for_provider(&provider);
    if config.api_key.is_none() && !is_local {
        return Ok(fallback);
    }

    match tokio::time::timeout(Duration::from_secs(10), config.list_models()).await {
        Ok(Ok(live)) => {
            let deduped = dedup_models(live);
            if deduped.is_empty() {
                Ok(fallback)
            } else {
                Ok(deduped)
            }
        }
        Ok(Err(e)) => {
            if !fallback.is_empty() {
                log::info!(
                    target: "agentero::agent",
                    "using fallback model suggestions after /models error: {e}"
                );
                Ok(fallback)
            } else {
                Err(AppError::message(e.to_string()))
            }
        }
        Err(_) => {
            if !fallback.is_empty() {
                Ok(fallback)
            } else {
                Err(AppError::message("model list request timed out"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_and_preserves_secrets_matching_frontend_contract() {
        assert_eq!(mask_secret(""), "");
        assert_eq!(mask_secret("sk-abc"), "******");
        assert!(is_secret_mask("******"));
        assert!(!is_secret_mask(""));
        assert!(!is_secret_mask("sk-***"));
    }

    #[test]
    fn curated_models_cover_builtin_presets() {
        assert!(curated_models_for_provider("openai").contains(&"gpt-5-codex".to_string()));
        assert!(curated_models_for_provider("anthropic").contains(&"claude-sonnet-4-5".to_string()));
        assert!(curated_models_for_provider("gemini").contains(&"gemini-2.5-pro".to_string()));
        assert_eq!(
            dedup_models(vec![" gpt-4.1 ".into(), "gpt-4.1".into(), "".into()]),
            vec!["gpt-4.1".to_string()]
        );
    }

    #[test]
    fn fast_and_vision_models_round_trip_in_settings_dto() {
        let mut settings = AgentSettings::default();
        let status = CreditsStatus::default();

        let initial = build_settings_dto(&settings, &status);
        assert_eq!(initial.fast_model, "");
        assert_eq!(initial.vision_model, "");

        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                fast_model: Some(" claude-haiku-4-5 ".into()),
                vision_model: Some(" gemini-2.5-flash ".into()),
                ..Default::default()
            },
        )
        .expect("patch fast & vision models");
        let populated = build_settings_dto(&settings, &status);
        assert_eq!(populated.fast_model, "claude-haiku-4-5");
        assert_eq!(populated.vision_model, "gemini-2.5-flash");

        // None leaves fast_model unchanged; empty string clears vision_model.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                fast_model: None,
                vision_model: Some("".into()),
                ..Default::default()
            },
        )
        .expect("partial patch leaves fast_model and clears vision_model");
        let partial = build_settings_dto(&settings, &status);
        assert_eq!(partial.fast_model, "claude-haiku-4-5");
        assert_eq!(partial.vision_model, "");

        // Whitespace-only clears fast_model back to auto/unset.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                fast_model: Some("   ".into()),
                ..Default::default()
            },
        )
        .expect("clear fast_model");
        let cleared = build_settings_dto(&settings, &status);
        assert_eq!(cleared.fast_model, "");
        assert_eq!(cleared.vision_model, "");
    }

    #[test]
    fn switching_provider_clears_stale_fast_and_vision_models() {
        let mut settings = AgentSettings {
            provider: Some("anthropic".into()),
            model: Some("claude-sonnet-4-5".into()),
            fast_model: Some("claude-haiku-4-5".into()),
            vision_model: Some("claude-sonnet-4-5".into()),
            ..Default::default()
        };

        // Patching the same provider preserves helper models and active model.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                provider: Some("anthropic".into()),
                ..Default::default()
            },
        )
        .expect("same provider patch");
        assert_eq!(settings.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(settings.fast_model.as_deref(), Some("claude-haiku-4-5"));
        assert_eq!(settings.vision_model.as_deref(), Some("claude-sonnet-4-5"));

        // Switching to a different provider clears stale global model & helper models.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                provider: Some("openai".into()),
                ..Default::default()
            },
        )
        .expect("switch provider");
        assert_eq!(settings.provider.as_deref(), Some("openai"));
        assert_eq!(settings.model, None);
        assert_eq!(settings.fast_model, None);
        assert_eq!(settings.vision_model, None);

        // Explicit helper model in the same provider-switch patch is preserved.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                provider: Some("gemini".into()),
                fast_model: Some("gemini-2.5-flash-lite".into()),
                ..Default::default()
            },
        )
        .expect("switch provider with explicit fast_model");
        assert_eq!(settings.provider.as_deref(), Some("gemini"));
        assert_eq!(
            settings.fast_model.as_deref(),
            Some("gemini-2.5-flash-lite")
        );
        assert_eq!(settings.vision_model, None);
    }

    #[test]
    fn resolve_memory_paths_handles_optional_creation_and_vault() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let profile = tmp.path().join("agent").join("USER_PROFILE.md");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).expect("create vault dir");
        let vault_str = vault.to_string_lossy().into_owned();

        let before = resolve_memory_paths_at(&profile, Some(&vault_str), false)
            .expect("resolve before creation");
        assert!(!before.user_profile_exists);
        assert!(!profile.exists());
        assert!(before.workspace_memory.is_some());
        assert!(!before.workspace_memory_exists);
        assert!(before.memory_dir.is_some());

        let ensured =
            resolve_memory_paths_at(&profile, Some(&vault_str), true).expect("resolve with ensure");
        assert!(ensured.user_profile_exists);
        let content = std::fs::read_to_string(&profile).expect("read created profile");
        assert_eq!(content, USER_PROFILE_STARTER_TEMPLATE);
        assert!(!content.contains("- [Preference]"));

        // Existing profile must not be overwritten.
        let custom = "# User Research Profile\n\n- [Preference] Prefer concise diffs.\n";
        std::fs::write(&profile, custom).expect("write custom profile");
        let kept =
            resolve_memory_paths_at(&profile, Some("remote:ssh-1"), true).expect("resolve remote");
        assert!(kept.user_profile_exists);
        assert!(kept.workspace_memory.is_none());
        assert!(kept.memory_dir.is_none());
        assert_eq!(
            std::fs::read_to_string(&profile).expect("read kept profile"),
            custom
        );
    }

    #[test]
    fn custom_provider_create_update_and_delete_roundtrip() {
        let mut settings = AgentSettings::default();
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                provider: Some("custom-lab-proxy".into()),
                provider_id: Some("custom-lab-proxy".into()),
                display_name: Some("Lab Gateway".into()),
                protocol: Some("anthropic".into()),
                base_url: Some("https://proxy.lab.edu/anthropic".into()),
                api_key: Some("sk-lab-secret".into()),
                provider_model: Some("claude-sonnet-4-5".into()),
                ..Default::default()
            },
        )
        .expect("create custom provider");

        let dto = build_settings_dto(&settings, &CreditsStatus::default());
        assert_eq!(dto.provider, "custom-lab-proxy");
        let custom_preset = dto
            .presets
            .iter()
            .find(|p| p.id == "custom-lab-proxy")
            .expect("custom preset listed");
        assert_eq!(custom_preset.name, "Lab Gateway");
        assert_eq!(custom_preset.category, "custom");
        assert_eq!(custom_preset.protocol, "anthropic");
        assert!(custom_preset.is_custom);
        assert!(custom_preset.has_api_key);

        // Built-in presets cannot be deleted.
        assert!(apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                delete_provider: Some("openai".into()),
                ..Default::default()
            },
        )
        .is_err());

        // Deleting active custom provider removes it and resets active provider cleanly.
        apply_patch_to(
            &mut settings,
            HarnessSettingsPatch {
                delete_provider: Some("custom-lab-proxy".into()),
                ..Default::default()
            },
        )
        .expect("delete custom provider");
        assert!(!settings.providers.contains_key("custom-lab-proxy"));
        assert_eq!(settings.provider.as_deref(), Some("openai"));
    }

    #[test]
    fn resolve_memory_paths_omits_workspace_memory_for_missing_vault_dir() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let profile = tmp.path().join("agent").join("USER_PROFILE.md");
        let missing_vault = tmp.path().join("does-not-exist");
        let missing_str = missing_vault.to_string_lossy().into_owned();

        let resolved = resolve_memory_paths_at(&profile, Some(&missing_str), false)
            .expect("resolve missing vault");
        assert!(resolved.workspace_memory.is_none());
        assert!(!resolved.workspace_memory_exists);
        assert!(resolved.memory_dir.is_none());
    }
}
