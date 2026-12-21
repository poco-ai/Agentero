//! Model / provider configuration.
//!
//! Resolution order (later wins): built-in preset → settings file
//! (`<agentero config dir>/agent/settings.json`) → environment variables.
//! Environment variables are how hosts inject run-scoped credentials: the
//! desktop passes the signed-in account key, the cloud runner passes a
//! per-task proxy token.
//!
//! | Variable | Meaning |
//! |---|---|
//! | `AGENTERO_MODEL_PROVIDER` | preset id (`agentero`, `openai`, `anthropic`, `deepseek`, …) |
//! | `AGENTERO_MODEL` | model id |
//! | `AGENTERO_MODEL_BASE_URL` | override endpoint |
//! | `AGENTERO_MODEL_API_KEY` | credential for the selected provider |
//! | `AGENTERO_MODEL_PROTOCOL` | `openai-chat` / `anthropic` (custom endpoints) |
//! | `AGENTERO_MODEL_STRICT` | `1` forces the closed gateway schema |
//! | `AGENTERO_MODEL_CONTEXT` / `AGENTERO_MODEL_MAX_OUTPUT` | limits override |

use crate::error::{AgentError, Result};
use crate::llm::anthropic::{AnthropicClient, AnthropicConfig};
use crate::llm::gemini::{GeminiClient, GeminiConfig};
use crate::llm::openai_chat::{OpenAiChatClient, OpenAiChatConfig};
use crate::llm::openai_responses::{OpenAiResponsesClient, OpenAiResponsesConfig};
use crate::llm::{ModelClient, ModelInfo};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Protocol {
    OpenaiChat,
    OpenaiResponses,
    Anthropic,
    Gemini,
}

impl Protocol {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpenaiChat => "openai-chat",
            Self::OpenaiResponses => "openai-responses",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai-chat" | "openai" => Some(Self::OpenaiChat),
            "openai-responses" | "responses" => Some(Self::OpenaiResponses),
            "anthropic" => Some(Self::Anthropic),
            "gemini" | "google" => Some(Self::Gemini),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ProviderPreset {
    pub id: &'static str,
    pub name: &'static str,
    /// Grouping hint for desktop settings UI (`cloud` | `international` | `china` | `local`).
    pub category: &'static str,
    pub protocol: Protocol,
    pub base_url: &'static str,
    pub strict: bool,
    pub replay_reasoning: bool,
    /// Vendor-standard env vars checked for a key when none is configured.
    pub key_env: &'static [&'static str],
    /// Suggested default model.
    pub default_model: &'static str,
}

/// The Agentero Credits gateway is the zero-configuration default for cloud / SaaS.
pub const DEFAULT_PROVIDER: &str = "agentero";

pub const PRESETS: &[ProviderPreset] = &[
    // --- Cloud / SaaS ---
    ProviderPreset {
        id: "agentero",
        name: "Agentero Credits",
        category: "cloud",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.agentero.app/v1",
        strict: true,
        replay_reasoning: false,
        key_env: &["AGENTERO_API_KEY"],
        default_model: "",
    },
    // --- International ---
    ProviderPreset {
        id: "openai",
        name: "OpenAI",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.openai.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["OPENAI_API_KEY"],
        default_model: "gpt-5",
    },
    ProviderPreset {
        id: "anthropic",
        name: "Anthropic (Claude)",
        category: "international",
        protocol: Protocol::Anthropic,
        base_url: "https://api.anthropic.com",
        strict: false,
        replay_reasoning: false,
        key_env: &["ANTHROPIC_API_KEY"],
        default_model: "claude-sonnet-4-5",
    },
    ProviderPreset {
        id: "gemini",
        name: "Google Gemini",
        category: "international",
        protocol: Protocol::Gemini,
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        strict: false,
        replay_reasoning: false,
        key_env: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        default_model: "gemini-2.5-pro",
    },
    ProviderPreset {
        id: "deepseek",
        name: "DeepSeek",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.deepseek.com/v1",
        strict: false,
        replay_reasoning: true,
        key_env: &["DEEPSEEK_API_KEY"],
        default_model: "deepseek-chat",
    },
    ProviderPreset {
        id: "xai",
        name: "xAI (Grok)",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.x.ai/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["XAI_API_KEY"],
        default_model: "grok-3",
    },
    ProviderPreset {
        id: "openrouter",
        name: "OpenRouter",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://openrouter.ai/api/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["OPENROUTER_API_KEY"],
        default_model: "anthropic/claude-sonnet-4.5",
    },
    ProviderPreset {
        id: "groq",
        name: "Groq",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.groq.com/openai/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["GROQ_API_KEY"],
        default_model: "llama-3.3-70b-versatile",
    },
    ProviderPreset {
        id: "mistral",
        name: "Mistral AI",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.mistral.ai/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["MISTRAL_API_KEY"],
        default_model: "mistral-large-latest",
    },
    ProviderPreset {
        id: "perplexity",
        name: "Perplexity",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.perplexity.ai",
        strict: false,
        replay_reasoning: false,
        key_env: &["PERPLEXITY_API_KEY"],
        default_model: "sonar-pro",
    },
    ProviderPreset {
        id: "together",
        name: "Together AI",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.together.xyz/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["TOGETHER_API_KEY"],
        default_model: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    },
    ProviderPreset {
        id: "fireworks",
        name: "Fireworks AI",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.fireworks.ai/inference/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["FIREWORKS_API_KEY"],
        default_model: "accounts/fireworks/models/deepseek-v3",
    },
    ProviderPreset {
        id: "nvidia",
        name: "NVIDIA NIM",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://integrate.api.nvidia.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["NVIDIA_API_KEY"],
        default_model: "deepseek-ai/deepseek-r1",
    },
    ProviderPreset {
        id: "github",
        name: "GitHub Models",
        category: "international",
        protocol: Protocol::OpenaiChat,
        base_url: "https://models.inference.ai.azure.com",
        strict: false,
        replay_reasoning: false,
        key_env: &["GITHUB_TOKEN"],
        default_model: "gpt-4o",
    },
    // --- China ---
    ProviderPreset {
        id: "dashscope",
        name: "阿里云百炼 / DashScope (Qwen)",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["DASHSCOPE_API_KEY"],
        default_model: "qwen-plus",
    },
    ProviderPreset {
        id: "moonshot",
        name: "月之暗面 / Moonshot (Kimi)",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.moonshot.cn/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["MOONSHOT_API_KEY"],
        default_model: "kimi-k2-0905-preview",
    },
    ProviderPreset {
        id: "zhipu",
        name: "智谱清言 / Zhipu (GLM)",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://open.bigmodel.cn/api/paas/v4",
        strict: false,
        replay_reasoning: false,
        key_env: &["ZHIPU_API_KEY"],
        default_model: "glm-4.6",
    },
    ProviderPreset {
        id: "siliconflow",
        name: "硅基流动 / SiliconFlow",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.siliconflow.cn/v1",
        strict: false,
        replay_reasoning: true,
        key_env: &["SILICONFLOW_API_KEY"],
        default_model: "deepseek-ai/DeepSeek-V3.2",
    },
    ProviderPreset {
        id: "volcengine",
        name: "火山引擎方舟 / Volcengine (Doubao)",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://ark.cn-beijing.volces.com/api/v3",
        strict: false,
        replay_reasoning: false,
        key_env: &["ARK_API_KEY", "VOLCENGINE_API_KEY"],
        default_model: "doubao-1-5-pro-32k-250115",
    },
    ProviderPreset {
        id: "minimax",
        name: "MiniMax",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.minimax.chat/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["MINIMAX_API_KEY"],
        default_model: "MiniMax-M1",
    },
    ProviderPreset {
        id: "stepfun",
        name: "阶跃星辰 / StepFun",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.stepfun.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["STEPFUN_API_KEY"],
        default_model: "step-2-16k",
    },
    ProviderPreset {
        id: "yi",
        name: "零一万物 / 01.AI (Yi)",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.lingyiwanwu.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["YI_API_KEY"],
        default_model: "yi-lightning",
    },
    ProviderPreset {
        id: "baichuan",
        name: "百川智能 / Baichuan",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.baichuan-ai.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["BAICHUAN_API_KEY"],
        default_model: "Baichuan4-Turbo",
    },
    ProviderPreset {
        id: "hunyuan",
        name: "腾讯混元 / Hunyuan",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.hunyuan.cloud.tencent.com/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &["HUNYUAN_API_KEY"],
        default_model: "hunyuan-turbo",
    },
    ProviderPreset {
        id: "ppio",
        name: "PPIO 派欧云",
        category: "china",
        protocol: Protocol::OpenaiChat,
        base_url: "https://api.ppinfra.com/v3/openai",
        strict: false,
        replay_reasoning: false,
        key_env: &["PPIO_API_KEY"],
        default_model: "deepseek/deepseek-v3/community",
    },
    // --- Local ---
    ProviderPreset {
        id: "ollama",
        name: "Ollama (Local)",
        category: "local",
        protocol: Protocol::OpenaiChat,
        base_url: "http://localhost:11434/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &[],
        default_model: "qwen3",
    },
    ProviderPreset {
        id: "lmstudio",
        name: "LM Studio (Local)",
        category: "local",
        protocol: Protocol::OpenaiChat,
        base_url: "http://localhost:1234/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &[],
        default_model: "local-model",
    },
    ProviderPreset {
        id: "vllm",
        name: "vLLM / SGLang (Local)",
        category: "local",
        protocol: Protocol::OpenaiChat,
        base_url: "http://localhost:8000/v1",
        strict: false,
        replay_reasoning: false,
        key_env: &[],
        default_model: "default",
    },
];

pub fn preset(id: &str) -> Option<&'static ProviderPreset> {
    PRESETS
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(id.trim()))
}

/// Per-provider overrides (and user-defined custom providers) stored in `settings.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub custom: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<Protocol>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// `<config dir>/agent/settings.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Optional lightweight fast model for titles, compaction, memory consolidation and explore subagents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_model: Option<String>,
    /// Optional multimodal vision helper model used when the primary model does not accept images.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub providers: BTreeMap<String, ProviderSettings>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_servers: BTreeMap<String, crate::mcp::McpServerEntry>,
}

/// Directory for user-level harness state (settings, global AGENTS.md, skills).
pub fn agent_config_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("AGENTERO_AGENT_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    agentero_core::paths::agentero_config_dir().join("agent")
}

impl AgentSettings {
    pub fn path() -> PathBuf {
        agent_config_dir().join("settings.json")
    }

    /// Missing or unreadable files yield defaults (logged, never fatal).
    pub fn load() -> Self {
        let path = Self::path();
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                log::warn!(target: "agentero::agent", "ignoring invalid {}: {e}", path.display());
                Self::default()
            }),
            Err(_) => Self::default(),
        }
    }

    /// Persist settings with owner-only permissions (the file may hold API keys).
    pub fn save(&self) -> Result<()> {
        let path = Self::path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(self)?;
        agentero_core::fs::atomic_write_with(
            &path,
            &bytes,
            &agentero_core::fs::AtomicOpts::OWNER_ONLY,
        )?;
        Ok(())
    }
}

/// Fully resolved model endpoint.
#[derive(Debug, Clone)]
pub struct ModelConfig {
    pub provider: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub strict: bool,
    pub replay_reasoning: bool,
    pub info: ModelInfo,
}

/// Returns `true` when `base_url` targets a loopback / local inference host
/// (e.g. Ollama, LM Studio, vLLM) that typically requires no API key.
pub fn is_local_base_url(base_url: &str) -> bool {
    let lower = base_url.to_ascii_lowercase();
    lower.contains("localhost")
        || lower.contains("127.0.0.1")
        || lower.contains("[::1]")
        || lower.contains("0.0.0.0")
}

fn env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

impl ModelConfig {
    /// Resolve from settings + environment. `model_override` (e.g. a model
    /// picked in the UI) wins over both.
    pub fn resolve(settings: &AgentSettings, model_override: Option<&str>) -> Result<Self> {
        let provider = env("AGENTERO_MODEL_PROVIDER")
            .or_else(|| settings.provider.clone())
            .unwrap_or_else(|| DEFAULT_PROVIDER.to_string());
        let preset = preset(&provider);
        let overrides = settings
            .providers
            .get(&provider)
            .cloned()
            .unwrap_or_default();

        let explicit_protocol = env("AGENTERO_MODEL_PROTOCOL")
            .and_then(|p| Protocol::parse(&p))
            .or(overrides.protocol);
        let mut protocol = explicit_protocol
            .or(preset.map(|p| p.protocol))
            .unwrap_or(Protocol::OpenaiChat);
        let base_url = env("AGENTERO_MODEL_BASE_URL")
            .or(overrides.base_url.clone())
            .or(preset.map(|p| p.base_url.to_string()))
            .ok_or_else(|| {
                AgentError::Config(format!(
                    "provider `{provider}` is not a preset; set AGENTERO_MODEL_BASE_URL"
                ))
            })?;
        let api_key = env("AGENTERO_MODEL_API_KEY")
            .or(overrides.api_key.clone())
            .or_else(|| {
                preset
                    .into_iter()
                    .flat_map(|p| p.key_env.iter())
                    .find_map(|k| env(k))
            });
        let model = model_override
            .map(str::to_string)
            .filter(|m| !m.trim().is_empty())
            .or_else(|| env("AGENTERO_MODEL"))
            .or(overrides.model.clone())
            .or_else(|| settings.model.clone())
            .or_else(|| {
                preset
                    .map(|p| p.default_model.to_string())
                    .filter(|m| !m.trim().is_empty())
            })
            .or_else(|| cached_default_model(protocol, &base_url))
            .or_else(|| {
                base_url
                    .contains("api.agentero.app")
                    .then(|| "deepseek-ai/DeepSeek-V4-Pro".to_string())
            })
            .unwrap_or_default();
        let strict = env("AGENTERO_MODEL_STRICT")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(preset.is_some_and(|p| p.strict));
        // Codex / o3-pro models on native OpenAI only serve `/v1/responses`.
        let lower_model = model.to_ascii_lowercase();
        if explicit_protocol.is_none()
            && !strict
            && provider.eq_ignore_ascii_case("openai")
            && (lower_model.contains("codex") || lower_model.contains("o3-pro"))
        {
            protocol = Protocol::OpenaiResponses;
        }
        let replay_reasoning =
            preset.is_some_and(|p| p.replay_reasoning) || lower_model.contains("deepseek");

        let mut info = ModelInfo::lookup(&model);
        if let Some(ctx) = env("AGENTERO_MODEL_CONTEXT").and_then(|v| v.parse().ok()) {
            info.context_window = ctx;
        }
        if let Some(out) = env("AGENTERO_MODEL_MAX_OUTPUT").and_then(|v| v.parse().ok()) {
            info.max_output_tokens = out;
        }
        if strict {
            info.supports_images = false;
            info.max_output_tokens = info
                .max_output_tokens
                .min(crate::llm::openai_chat::GATEWAY_MAX_OUTPUT);
        }
        Ok(Self {
            provider,
            protocol,
            base_url,
            api_key,
            model,
            strict,
            replay_reasoning,
            info,
        })
    }

    /// Resolve a lightweight fast sibling model for background jobs (titles,
    /// compaction, memory consolidation, read-only exploration subagents).
    /// Returns `None` when no distinct fast model applies.
    pub fn resolve_fast(&self, settings: &AgentSettings) -> Option<Self> {
        let explicit = env("AGENTERO_FAST_MODEL").or_else(|| {
            settings
                .fast_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
        let fast_id = explicit.or_else(|| {
            derive_fast_sibling(&self.provider, self.protocol, &self.base_url, &self.model)
        })?;
        if fast_id.eq_ignore_ascii_case(&self.model) {
            return None;
        }
        let mut next = self.clone();
        next.model = fast_id;
        let lower = next.model.to_ascii_lowercase();
        next.replay_reasoning = preset(&next.provider).is_some_and(|p| p.replay_reasoning)
            || lower.contains("deepseek");
        let mut info = ModelInfo::lookup(&next.model);
        if next.strict {
            info.supports_images = false;
            info.max_output_tokens = info
                .max_output_tokens
                .min(crate::llm::openai_chat::GATEWAY_MAX_OUTPUT);
        }
        next.info = info;
        Some(next)
    }

    /// Resolve an explicit multimodal vision helper model (configured via
    /// `AGENTERO_VISION_MODEL` or `settings.visionModel`) for text-only primary models.
    pub fn resolve_vision(&self, settings: &AgentSettings) -> Option<Self> {
        let vision_id = env("AGENTERO_VISION_MODEL").or_else(|| {
            settings
                .vision_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })?;
        let mut next = self.clone();
        next.model = vision_id;
        if let Some(url) = env("AGENTERO_VISION_BASE_URL") {
            next.base_url = url;
        }
        if let Some(key) = env("AGENTERO_VISION_API_KEY") {
            next.api_key = Some(key);
        }
        if let Some(proto) = env("AGENTERO_VISION_PROTOCOL").and_then(|p| Protocol::parse(&p)) {
            next.protocol = proto;
        }
        next.strict = false;
        let mut info = ModelInfo::lookup(&next.model);
        info.supports_images = true;
        next.info = info;
        Some(next)
    }

    /// Build the streaming client. Fails early with an actionable message
    /// when the model id or credential is missing.
    pub fn client(&self) -> Result<Arc<dyn ModelClient>> {
        if self.model.trim().is_empty() {
            return Err(AgentError::Config(format!(
                "no model selected for provider `{}`; set AGENTERO_MODEL or pick one in settings",
                self.provider
            )));
        }
        if self.api_key.is_none() && !is_local_base_url(&self.base_url) {
            return Err(AgentError::Config(format!(
                "missing API key for provider `{}` — configure it in Settings → Agents → Agentero (or set AGENTERO_MODEL_API_KEY)",
                self.provider
            )));
        }
        Ok(match self.protocol {
            Protocol::OpenaiChat => Arc::new(OpenAiChatClient::new(OpenAiChatConfig {
                base_url: self.base_url.clone(),
                api_key: self.api_key.clone(),
                model: self.model.clone(),
                info: self.info.clone(),
                strict: self.strict,
                replay_reasoning: self.replay_reasoning,
                extra_headers: Vec::new(),
            })?),
            Protocol::OpenaiResponses => {
                Arc::new(OpenAiResponsesClient::new(OpenAiResponsesConfig {
                    base_url: self.base_url.clone(),
                    api_key: self.api_key.clone(),
                    model: self.model.clone(),
                    info: self.info.clone(),
                    extra_headers: Vec::new(),
                })?)
            }
            Protocol::Anthropic => Arc::new(AnthropicClient::new(AnthropicConfig {
                base_url: self.base_url.clone(),
                api_key: self.api_key.clone(),
                model: self.model.clone(),
                info: self.info.clone(),
                extra_headers: Vec::new(),
            })?),
            Protocol::Gemini => Arc::new(GeminiClient::new(GeminiConfig {
                base_url: self.base_url.clone(),
                api_key: self.api_key.clone(),
                model: self.model.clone(),
                info: self.info.clone(),
                extra_headers: Vec::new(),
            })?),
        })
    }

    /// List models offered by the configured endpoint (`GET /models`), cached on
    /// disk for 10 minutes across CLI/desktop spawns so warm pools and UI pickers
    /// do not burn per-minute gateway rate limits.
    pub async fn list_models(&self) -> Result<Vec<String>> {
        self.list_models_cached(false).await
    }

    pub async fn list_models_cached(&self, force_refresh: bool) -> Result<Vec<String>> {
        static FETCH_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
            std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));
        let _guard = FETCH_LOCK.lock().await;
        let cache_key = models_cache_key(self.protocol, &self.base_url);
        if !force_refresh {
            if let Some(fresh) = read_models_cache_entry(&cache_key, false) {
                return Ok(fresh);
            }
        }
        match self.fetch_models_uncached().await {
            Ok(list) => {
                if !list.is_empty() {
                    write_models_cache_entry(&cache_key, &list);
                }
                Ok(list)
            }
            Err(err) => {
                if let Some(stale) = read_models_cache_entry(&cache_key, true) {
                    log::info!(
                        target: "agentero::agent",
                        "serving cached model list after /models failure ({err})"
                    );
                    return Ok(stale);
                }
                Err(err)
            }
        }
    }

    async fn fetch_models_uncached(&self) -> Result<Vec<String>> {
        let http = agentero_core::http::client(std::time::Duration::from_secs(15))
            .map_err(|e| AgentError::Config(e.to_string()))?;
        let base = self.base_url.trim_end_matches('/');
        let url = if self.protocol == Protocol::Anthropic && !base.ends_with("/v1") {
            format!("{base}/v1/models")
        } else {
            format!("{base}/models")
        };
        let mut req = http.get(url);
        if self.protocol == Protocol::Anthropic {
            req = req.header(
                "anthropic-version",
                crate::llm::anthropic::ANTHROPIC_VERSION,
            );
        }
        if let Some(key) = &self.api_key {
            match self.protocol {
                Protocol::Anthropic => {
                    req = req.header("x-api-key", key);
                }
                Protocol::Gemini => {
                    req = req.header("x-goog-api-key", key);
                }
                Protocol::OpenaiChat | Protocol::OpenaiResponses => {
                    req = req.bearer_auth(key);
                }
            }
        }
        let response = req.send().await?;
        let status = response.status();
        // Third-party Anthropic-compatible gateways sometimes only expose `/v1/messages`.
        if self.protocol == Protocol::Anthropic && status.as_u16() == 404 {
            return Ok(Vec::new());
        }
        let header_default = response
            .headers()
            .get("x-agentero-default-model")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(crate::llm::openai_chat::error_message(
                status.as_u16(),
                &text,
            ));
        }
        let value: serde_json::Value = serde_json::from_str(&text)?;
        if self.protocol == Protocol::Gemini {
            let ids: Vec<String> = value["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| {
                    m["supportedGenerationMethods"]
                        .as_array()
                        .is_none_or(|methods| {
                            methods
                                .iter()
                                .any(|x| x.as_str() == Some("generateContent"))
                        })
                })
                .filter_map(|m| {
                    m["name"]
                        .as_str()
                        .map(|n| n.strip_prefix("models/").unwrap_or(n).to_string())
                })
                .collect();
            return Ok(ids);
        }
        let preferred = value["default_model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or(header_default);
        let ids: Vec<String> = value["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m["id"].as_str().map(str::to_string))
            .collect();
        Ok(filter_and_order_chat_models(ids, preferred.as_deref()))
    }
}

const MODELS_CACHE_TTL_SECS: u64 = 600;

#[derive(Debug, Default, Serialize, Deserialize)]
struct ModelsCacheFile {
    entries: BTreeMap<String, ModelsCacheEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ModelsCacheEntry {
    updated_at: u64,
    models: Vec<String>,
}

fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn models_cache_path() -> PathBuf {
    agent_config_dir().join("models-cache.json")
}

fn models_cache_key(protocol: Protocol, base_url: &str) -> String {
    format!("{}|{}", protocol.as_str(), base_url.trim_end_matches('/'))
}

fn read_models_cache_entry(key: &str, allow_stale: bool) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(models_cache_path()).ok()?;
    let parsed: ModelsCacheFile = serde_json::from_str(&text).ok()?;
    let entry = parsed.entries.get(key)?;
    if entry.models.is_empty() {
        return None;
    }
    if !allow_stale && now_unix_secs().saturating_sub(entry.updated_at) >= MODELS_CACHE_TTL_SECS {
        return None;
    }
    Some(entry.models.clone())
}

fn write_models_cache_entry(key: &str, models: &[String]) {
    let path = models_cache_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut cache = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<ModelsCacheFile>(&t).ok())
        .unwrap_or_default();
    cache.entries.insert(
        key.to_string(),
        ModelsCacheEntry {
            updated_at: now_unix_secs(),
            models: models.to_vec(),
        },
    );
    if let Ok(bytes) = serde_json::to_vec(&cache) {
        let _ = agentero_core::fs::atomic_write_with(
            &path,
            &bytes,
            &agentero_core::fs::AtomicOpts::OWNER_ONLY,
        );
    }
}

fn cached_default_model(protocol: Protocol, base_url: &str) -> Option<String> {
    let key = models_cache_key(protocol, base_url);
    read_models_cache_entry(&key, true)?
        .into_iter()
        .find(|m| !m.trim().is_empty())
}

fn derive_fast_sibling(
    provider: &str,
    protocol: Protocol,
    base_url: &str,
    model: &str,
) -> Option<String> {
    let lower = model.to_ascii_lowercase();
    if lower.is_empty()
        || lower.contains("mini")
        || lower.contains("nano")
        || lower.contains("haiku")
        || lower.contains("flash")
        || lower.contains("turbo")
    {
        return None;
    }
    match provider.to_ascii_lowercase().as_str() {
        "anthropic" if lower.contains("claude") => Some("claude-haiku-4-5".into()),
        "openai" => {
            if lower.starts_with("gpt-5") {
                Some("gpt-5-mini".into())
            } else if lower.starts_with("gpt-4.1")
                || lower.starts_with("o3")
                || lower.starts_with("o4")
            {
                Some("gpt-4.1-mini".into())
            } else if lower.starts_with("gpt-4o") {
                Some("gpt-4o-mini".into())
            } else {
                None
            }
        }
        "gemini" if lower.contains("pro") => Some("gemini-2.5-flash".into()),
        "deepseek" if lower.contains("reasoner") => Some("deepseek-chat".into()),
        "dashscope" if lower.contains("max") || lower.contains("plus") => Some("qwen-turbo".into()),
        "openrouter" => {
            if lower.starts_with("anthropic/claude") {
                Some("anthropic/claude-haiku-4.5".into())
            } else if lower.starts_with("openai/gpt-5") {
                Some("openai/gpt-5-mini".into())
            } else if lower.starts_with("google/gemini") && lower.contains("pro") {
                Some("google/gemini-2.5-flash".into())
            } else {
                None
            }
        }
        "agentero" => {
            // Only pick a fast sibling actually confirmed in the endpoint's cached model list.
            let key = models_cache_key(protocol, base_url);
            let cached = read_models_cache_entry(&key, true)?;
            cached.into_iter().find(|id| {
                let l = id.to_ascii_lowercase();
                !l.eq_ignore_ascii_case(model)
                    && (l.contains("flash") || l.contains("mini") || l.contains("haiku"))
            })
        }
        _ => None,
    }
}

/// Seed the on-disk `/models` discovery cache from an authoritative host catalog
/// (such as `GET /api/agent/models`) so child ACP processes skip `/v1/models`.
pub fn seed_models_cache(
    protocol: Protocol,
    base_url: &str,
    raw_models: &[String],
    explicit_default: Option<&str>,
) {
    let ordered = filter_and_order_chat_models(raw_models.to_vec(), explicit_default);
    if !ordered.is_empty() {
        let key = models_cache_key(protocol, base_url);
        write_models_cache_entry(&key, &ordered);
    }
}

/// Clear the on-disk `/models` discovery cache (e.g. after switching credentials).
pub fn invalidate_models_cache() {
    let _ = std::fs::remove_file(models_cache_path());
}

const NON_CHAT_MODEL_TOKENS: &[&str] = &[
    "embedding",
    "embed",
    "rerank",
    "whisper",
    "tts",
    "dall-e",
    "moderation",
    "bge-",
    "speech",
    "transcribe",
    "flux-",
    "-image",
    "/image",
    "audio",
    "-asr",
    "-ocr",
];

const PREFERRED_FLAGSHIP_CHAT_MODELS: &[&str] = &[
    "claude-sonnet-4-5",
    "claude-sonnet-4",
    "claude-3-7-sonnet",
    "gpt-5",
    "gpt-4.1",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "deepseek-v4-pro",
    "kimi-k2",
    "glm-5.3",
    "deepseek-v4",
    "deepseek-chat",
    "qwen3-max",
    "qwen3",
    "glm-4.6",
];

fn is_non_chat_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    NON_CHAT_MODEL_TOKENS.iter().any(|tok| lower.contains(tok))
}

pub(crate) fn filter_and_order_chat_models(
    raw_ids: Vec<String>,
    explicit_default: Option<&str>,
) -> Vec<String> {
    let mut chat_only: Vec<String> = raw_ids
        .iter()
        .filter(|id| !id.trim().is_empty() && !is_non_chat_model(id))
        .cloned()
        .collect();
    if chat_only.is_empty() {
        chat_only = raw_ids;
    }
    if let Some(pref) = explicit_default.map(str::trim).filter(|s| !s.is_empty()) {
        chat_only.retain(|m| m != pref);
        chat_only.insert(0, pref.to_string());
        return chat_only;
    }
    if let Some(best_idx) = PREFERRED_FLAGSHIP_CHAT_MODELS.iter().find_map(|prefix| {
        chat_only.iter().position(|id| {
            let lower = id.to_ascii_lowercase();
            let bare = lower.rsplit_once('/').map_or(lower.as_str(), |(_, b)| b);
            bare == *prefix
                || bare.starts_with(&format!("{prefix}-"))
                || bare.starts_with(&format!("{prefix}."))
        })
    }) {
        let best = chat_only.remove(best_idx);
        chat_only.insert(0, best);
    }
    chat_only
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_have_unique_ids() {
        let mut ids: Vec<_> = PRESETS.iter().map(|p| p.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), PRESETS.len());
        assert!(preset(DEFAULT_PROVIDER).unwrap().strict);
    }

    #[test]
    fn settings_select_provider_and_model() {
        let mut settings = AgentSettings {
            provider: Some("deepseek".into()),
            model: Some("deepseek-reasoner".into()),
            ..Default::default()
        };
        settings.providers.insert(
            "deepseek".into(),
            ProviderSettings {
                api_key: Some("sk-test".into()),
                ..Default::default()
            },
        );
        // Environment may define AGENTERO_MODEL_* in CI; only assert on
        // fields the environment cannot override here.
        if std::env::var_os("AGENTERO_MODEL_PROVIDER").is_none()
            && std::env::var_os("AGENTERO_MODEL").is_none()
        {
            let c = ModelConfig::resolve(&settings, None).unwrap();
            assert_eq!(c.protocol, Protocol::OpenaiChat);
            assert_eq!(c.model, "deepseek-reasoner");
            assert!(c.replay_reasoning);
            assert!(!c.strict);
            let c = ModelConfig::resolve(&settings, Some("deepseek-chat")).unwrap();
            assert_eq!(c.model, "deepseek-chat");
        }
    }

    #[test]
    fn filters_embeddings_and_promotes_flagship_chat_model() {
        let ordered = filter_and_order_chat_models(
            vec![
                "bge-m3".into(),
                "text-embedding-3-small".into(),
                "gpt-4o-mini".into(),
                "claude-sonnet-4-5-20250929".into(),
            ],
            None,
        );
        assert_eq!(
            ordered,
            vec![
                "claude-sonnet-4-5-20250929".to_string(),
                "gpt-4o-mini".to_string()
            ]
        );
        let explicit = filter_and_order_chat_models(
            vec!["gpt-4.1".into(), "claude-sonnet-4-5".into()],
            Some("gpt-4.1"),
        );
        assert_eq!(explicit[0], "gpt-4.1");

        let vendor_prefixed = filter_and_order_chat_models(
            vec![
                "OpenMOSS-Team/MOSS-Image".into(),
                "XingChenAGI/Xing-Audio4.0-ASR-Preview".into(),
                "deepseek-ai/DeepSeek-V4.1-Flash".into(),
                "deepseek-ai/DeepSeek-V4-Pro".into(),
            ],
            None,
        );
        assert_eq!(
            vendor_prefixed,
            vec![
                "deepseek-ai/DeepSeek-V4-Pro".to_string(),
                "deepseek-ai/DeepSeek-V4.1-Flash".to_string(),
            ]
        );
    }

    #[test]
    fn resolves_fast_sibling_and_explicit_vision_helper() {
        let settings = AgentSettings {
            provider: Some("anthropic".into()),
            model: Some("claude-sonnet-4-5".into()),
            vision_model: Some("gemini-2.5-flash".into()),
            ..Default::default()
        };
        let primary = ModelConfig {
            provider: "anthropic".into(),
            protocol: Protocol::Anthropic,
            base_url: "https://api.anthropic.com".into(),
            api_key: Some("sk-ant".into()),
            model: "claude-sonnet-4-5".into(),
            strict: false,
            replay_reasoning: false,
            info: ModelInfo::lookup("claude-sonnet-4-5"),
        };
        if std::env::var_os("AGENTERO_FAST_MODEL").is_none() {
            let fast = primary.resolve_fast(&settings).expect("derived haiku");
            assert_eq!(fast.model, "claude-haiku-4-5");
        }
        if std::env::var_os("AGENTERO_VISION_MODEL").is_none() {
            let vision = primary.resolve_vision(&settings).expect("explicit vision");
            assert_eq!(vision.model, "gemini-2.5-flash");
            assert!(vision.info.supports_images);
        }

        let ds = ModelConfig {
            provider: "deepseek".into(),
            protocol: Protocol::OpenaiChat,
            base_url: "https://api.deepseek.com/v1".into(),
            api_key: Some("sk-ds".into()),
            model: "deepseek-reasoner".into(),
            strict: false,
            replay_reasoning: true,
            info: ModelInfo::lookup("deepseek-reasoner"),
        };
        if std::env::var_os("AGENTERO_FAST_MODEL").is_none() {
            assert_eq!(
                ds.resolve_fast(&AgentSettings::default()).unwrap().model,
                "deepseek-chat"
            );
        }
    }
}
