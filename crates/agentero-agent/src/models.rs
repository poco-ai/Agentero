use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum AgentTemplate {
    Opencode,
    /// Hermes Agent native ACP (`hermes acp`).
    /// Docs: https://github.com/NousResearch/hermes-agent
    Hermes,
    ClaudeAcp,
    CodexAcp,
    /// Cursor Agent CLI with native ACP (`cursor-agent acp`).
    /// Docs: https://cursor.com/docs/cli
    CursorAgent,
    /// Google Antigravity CLI with native ACP (`agy acp`).
    AntigravityAcp,
    /// Qoder CLI native ACP (`qodercli --acp`).
    /// Docs: https://docs.qoder.com/en/cli/acp
    // `rename_all = "kebab-case"` would render the CLI id as `qoder-cli`, but
    // the registry, lifecycle table and frontend all key off `qodercli`;
    // serializing the wrong id silently drops Qoder's brand mark.
    #[serde(rename = "qodercli")]
    QoderCli,
    /// Qoder CN CLI (mainland build) with native ACP (`qodercn --acp`).
    /// Docs: https://docs.qoder.cn/cli/acp
    QoderCn,
    /// Grok Build native ACP (`grok agent stdio`).
    /// Docs: https://zed.dev/acp/agent/grok-build
    GrokBuild,
    /// Pi coding agent via the community `pi-acp` adapter (pi has no native ACP).
    /// Docs: https://pi.dev · https://github.com/svkozak/pi-acp
    Pi,
    /// DeepSeek Harness umbrella CLI with native ACP (`dsh --profile acp`).
    /// Docs: https://github.com/deepseek-ai/deepseek-harness
    Dsh,
    /// Moonshot Kimi Code CLI with native ACP (`kimi acp`).
    /// Docs: https://moonshotai.github.io/kimi-code/en/
    KimiCode,
    /// ZCode CLI via the community `zcode-acp-server` adapter, which bridges the
    /// headless `zcode app-server --stdio`. Reuses the ZCode desktop app login
    /// (`~/.zcode`); the adapter auto-discovers the app-bundled CLI.
    /// Docs: https://github.com/william0wang/zcode-acp
    Zcode,
    /// MiniMax Code CLI with native ACP (`mcode acp`).
    /// Docs: https://agent.minimax.io/docs/cli/quick-start
    MinimaxCode,
    /// Xiaomi MiMo Code CLI (an OpenCode fork) with native ACP (`mimo acp`).
    /// Docs: https://mimo.xiaomi.com · npm package `mimocode`
    MimoCode,
    /// Tencent CodeBuddy Code CLI with native ACP (`codebuddy --acp`).
    /// Docs: https://www.codebuddy.ai/docs/cli/acp · npm package `@tencent-ai/codebuddy-code`
    Codebuddy,
    /// 内置「知乎」Agent：Host 内建，不 spawn 外部进程，直连知乎开放平台
    /// （直答 + 标题检索）。凭证来自 App settings。
    Zhihu,
    /// Built-in Agentero Harness: the Rust-native engine shipped inside the
    /// bundled `agentero-cli` sidecar (`agentero-cli agent --acp`). Zero
    /// install; speaks ACP like every other local agent.
    Agentero,
    Custom,
}

/// 内建 Agent（Host 内建适配器，无外部 ACP 进程）。前端聊天气泡、Settings
/// 卡片等按此区分：这些 Agent 不经 ACP spawn / probe / session list。
pub fn is_builtin_template(template: &AgentTemplate) -> bool {
    matches!(template, AgentTemplate::Zhihu)
}

/// 内建 Agent 的探测结果：Host 自己实现适配器，没有 ACP 进程可 spawn，
/// 因此无需探测、直接视为可用。Doctor 与单 Agent 探测共用，避免两条路径
/// 对空 `command` 发起 spawn 并把失败写回 registry。
pub fn builtin_probe_result(desc: &AgentDescriptor) -> ProbeResult {
    ProbeResult {
        agent_id: desc.id.clone(),
        available: true,
        steering_supported: false,
        agent_name: Some(desc.name.clone()),
        protocol_version: None,
        error: None,
        session_capabilities: None,
    }
}

/// 内置「知乎」Agent 的稳定 registry id。
pub const ZHIHU_AGENT_ID: &str = "builtin-zhihu";

/// Built-in Agentero Harness registry id.
pub const AGENTERO_AGENT_ID: &str = "builtin-agentero";
/// Placeholder command persisted for the harness row; launch substitutes the
/// resolved sidecar path.
pub const AGENTERO_HARNESS_COMMAND: &str = "agentero-cli";
/// `agentero-cli agent --acp`.
pub const AGENTERO_HARNESS_ARGS: [&str; 2] = ["agent", "--acp"];

impl<'de> serde::Deserialize<'de> for AgentTemplate {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        Ok(match s.as_str() {
            "opencode" => Self::Opencode,
            // Legacy OpenClaw preset (removed): keep old registries loading as
            // a custom agent instead of failing the whole registry parse.
            "openclaw" => Self::Custom,
            "hermes" => Self::Hermes,
            "claude-acp" => Self::ClaudeAcp,
            "codex-acp" => Self::CodexAcp,
            "cursor-agent" => Self::CursorAgent,
            "antigravity-acp" => Self::AntigravityAcp,
            "qodercli" => Self::QoderCli,
            // Registries written while serde spelled the variant kebab-case.
            "qoder-cli" => Self::QoderCli,
            "qoder-cn" => Self::QoderCn,
            "grok-build" => Self::GrokBuild,
            "pi" => Self::Pi,
            "dsh" => Self::Dsh,
            "kimi-code" => Self::KimiCode,
            "zcode" => Self::Zcode,
            "minimax-code" => Self::MinimaxCode,
            "mimo-code" => Self::MimoCode,
            "codebuddy" => Self::Codebuddy,
            "zhihu" => Self::Zhihu,
            "agentero" => Self::Agentero,
            "custom" => Self::Custom,
            other => {
                return Err(serde::de::Error::custom(format!(
                    "unknown agent template: {other}"
                )))
            }
        })
    }
}

impl AgentTemplate {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Opencode => "opencode",
            Self::Hermes => "hermes",
            Self::ClaudeAcp => "claude-acp",
            Self::CodexAcp => "codex-acp",
            Self::CursorAgent => "cursor-agent",
            Self::AntigravityAcp => "antigravity-acp",
            Self::QoderCli => "qodercli",
            Self::QoderCn => "qoder-cn",
            Self::GrokBuild => "grok-build",
            Self::Pi => "pi",
            Self::Dsh => "dsh",
            Self::KimiCode => "kimi-code",
            Self::Zcode => "zcode",
            Self::MinimaxCode => "minimax-code",
            Self::MimoCode => "mimo-code",
            Self::Codebuddy => "codebuddy",
            Self::Zhihu => "zhihu",
            Self::Agentero => "agentero",
            Self::Custom => "custom",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentDescriptor {
    /// Custom ACP harness can invoke local shell commands.
    #[serde(default)]
    pub supports_shell: bool,
    /// Agent advertised ACP `_meta.steering = { supported: true }` on initialize.
    #[serde(default)]
    pub supports_steering: bool,
    pub id: String,
    pub name: String,
    pub template: AgentTemplate,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Last ACP probe succeeded (None = never probed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probed_at: Option<String>,
}

/// Anonymous, telemetry-safe summary of registered agents: kebab-case
/// template ids for catalog agents and a bare count for custom ones. Never
/// carries agent names, commands, args, or env.
#[derive(Debug, Clone, Default)]
pub struct AgentTelemetrySummary {
    pub templates: Vec<String>,
    pub custom_count: usize,
}

pub const DEFAULT_AGENT_PROXY_URL: &str = "http://127.0.0.1:7890";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRegistryState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_id: Option<String>,
    #[serde(default)]
    pub agents: Vec<AgentDescriptor>,
    #[serde(default)]
    pub proxy_enabled: bool,
    #[serde(default = "default_agent_proxy_url")]
    pub proxy_url: String,
    /// Optional HTTP User-Agent injected into ACP agent processes (esp. Codex).
    /// Empty = do not override. Relays that only allow Codex often expect
    /// `codex-cli/<version>` (see new-api channel affinity).
    #[serde(default)]
    pub user_agent: String,
    /// Comma-separated Codex `model_providers` ids that receive `http_headers.User-Agent`.
    /// Empty = auto (existing CODEX_CONFIG providers + MODEL_PROVIDER + `openai`).
    #[serde(default)]
    pub user_agent_provider_ids: String,
}

impl Default for AgentRegistryState {
    fn default() -> Self {
        Self {
            enabled: true,
            default_id: None,
            agents: Vec::new(),
            proxy_enabled: false,
            proxy_url: default_agent_proxy_url(),
            user_agent: String::new(),
            user_agent_provider_ids: String::new(),
        }
    }
}

pub fn default_agent_proxy_url() -> String {
    DEFAULT_AGENT_PROXY_URL.to_string()
}

/// Loopback hosts that never go through the agent proxy. OpenCode's ACP CLI
/// reaches its own `opencode serve` child over 127.0.0.1 HTTP, and local
/// proxies (Clash & friends) refuse to forward loopback destinations (502 →
/// ClientError → session/new fails, model list stays empty), so this bypass
/// must accompany every proxy injection (store / remote / lifecycle).
pub(crate) const PROXY_LOOPBACK_BYPASS: &[&str] = &["127.0.0.1", "localhost", "::1"];

/// Merge the loopback bypass into an existing NO_PROXY value (dedup, keep
/// user entries first). Shared by every site that injects proxy env vars.
pub fn merge_no_proxy(existing: Option<&String>) -> String {
    let mut entries: Vec<String> = existing
        .map(|value| {
            value
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    for host in PROXY_LOOPBACK_BYPASS {
        if !entries.iter().any(|entry| entry.eq_ignore_ascii_case(host)) {
            entries.push(host.to_string());
        }
    }
    entries.join(",")
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentListResponse {
    pub agents: Vec<AgentDescriptor>,
    pub default_id: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTemplateInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub command: String,
    pub args: Vec<String>,
    /// Binary checked for "installed" badge (may differ from ACP command).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detect_command: Option<String>,
    pub install_hint: String,
    /// Optional shell command for guided install (remote SSH confirm; local uses
    /// silent `agent_run_tool_lifecycle` instead).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    /// Optional host CLI OAuth/login command opened through the terminal
    /// confirm helper.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_command: Option<String>,
}

/// Status for a common agent row in Settings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum CatalogAcpStatus {
    /// Detect binary missing.
    Missing,
    /// Binary found, ACP not probed yet.
    NotProbed,
    /// ACP initialize succeeded.
    Ready,
    /// ACP initialize failed.
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub template_id: String,
    pub name: String,
    pub description: String,
    pub command: String,
    pub args: Vec<String>,
    pub install_hint: String,
    /// Shell install command for a missing ACP adapter (from the template).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    /// Host CLI OAuth/login command from the template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_command: Option<String>,
    /// Interactive host CLI for the Settings "open in terminal" action.
    /// Locally this is the resolved absolute path when the binary is available
    /// (may differ from `resolved_path`, e.g. Antigravity `agy`); `None` hides
    /// the action. Remote scans leave it `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_command: Option<String>,
    /// Host CLI present but ACP entrypoint missing — Settings may offer ACP install.
    #[serde(default)]
    pub offer_install: bool,
    /// Silent install/update via `agent_run_tool_lifecycle` is available (local).
    #[serde(default)]
    pub can_install: bool,
    /// Host detect binary differs from ACP entrypoint (e.g. `claude` vs `claude-agent-acp`).
    #[serde(default)]
    pub adapter_distinct: bool,
    /// Primary CLI found on PATH (detect_command) — Agent layer.
    pub binary_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    /// ACP entrypoint command found — ACP layer (may equal host for native ACP agents).
    pub acp_command_available: bool,
    /// Bundled ACP adapter tier present in app resources (offline fallback;
    /// a PATH-installed adapter still wins over it).
    #[serde(default)]
    pub acp_bundled: bool,
    /// Version of the bundled adapter (from the staging manifest), when staged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_bundled_version: Option<String>,
    pub acp_status: CatalogAcpStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registered_id: Option<String>,
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probed_at: Option<String>,
    /// Normalized local host CLI version (`detect_command --version`), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    /// Target version the silent updater can reach (npm latest).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// True only when a newer silent-update target is known. Settings shows
    /// the Upgrade button solely when this is `Some(true)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_available: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CatalogScanResponse {
    pub entries: Vec<CatalogEntry>,
    pub custom_agents: Vec<AgentDescriptor>,
    pub default_id: Option<String>,
    pub enabled: bool,
    pub proxy_enabled: bool,
    pub proxy_url: String,
    /// See [`AgentRegistryState::user_agent`].
    #[serde(default)]
    pub user_agent: String,
    /// See [`AgentRegistryState::user_agent_provider_ids`].
    #[serde(default)]
    pub user_agent_provider_ids: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpsertAgentRequest {
    /// Custom ACP harness can invoke local shell commands.
    #[serde(default)]
    pub supports_shell: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub template: Option<AgentTemplate>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub set_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub agent_id: String,
    pub available: bool,
    #[serde(default)]
    pub steering_supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_capabilities: Option<AcpSessionCapabilities>,
}

/// Outcome of sending ACP `_session/steering` to a running turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSteerOutcome {
    Injected,
    PromptRequired,
    Failed,
}

/// Base64 image payload for multimodal ACP prompts (PDF region crops, etc.).
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PromptImage {
    /// Raw base64 (no data: URL prefix).
    pub data: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RunOnceRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// ACP provider session id for multi-turn continue.
    /// Host picks restore method from agent capabilities:
    /// `session/resume` if advertised, else `session/load` (e.g. Grok Build).
    /// Omit to create a new session via `session/new`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub prompt: String,
    /// Send the prompt verbatim as an ACP slash command.
    #[serde(default)]
    pub is_acp_command: bool,
    /// Optional images attached to this prompt (ACP `ContentBlock::Image`).
    #[serde(default)]
    pub images: Vec<PromptImage>,
    /// Vault root used as ACP session cwd. Falls back to process cwd when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub workflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// Preferred model id from ACP session config (category: model). Applied after session/new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Force one `session/set_config_option` for `model_id` even when the agent
    /// reports it as current. Set for explicit user picks only (Fix #1087).
    #[serde(default)]
    pub force_model: bool,
    /// Preferred Codex-style collaboration mode (`collaboration_mode`), e.g. default / plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode_id: Option<String>,
    /// Preferred ACP reasoning effort (category: thought_level). Applied after session/new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// Choose the highest recognized ACP effort when no explicit effort is supplied.
    #[serde(default)]
    pub prefer_highest_reasoning_effort: bool,
    /// Preferred ACP fast mode (category: model_config). Applied after session/new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
    /// Locally discovered SKILL.md identifiers selected through the composer.
    #[serde(default)]
    pub skill_ids: Vec<String>,
    /// When enabled, automatically select the first ACP permission option for this run.
    #[serde(default)]
    pub auto_approve: bool,
    /// ACP permission handling: "restricted" (decline), "auto" (approve all),
    /// or "ask" (forward each request to the user). Defaults to "restricted".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// Language every response and generated note must use (e.g. `zh-CN`).
    /// Resolved from the global setting on the frontend; `None` = no directive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_language: Option<String>,
    /// Free-form user preference instructions (Settings → Agent).
    /// Injected into the Host prompt envelope; empty / omitted = off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_prompt: Option<String>,
    /// When true, do not list this session in Agent chat history
    /// (paper-reader and other non-composer workflows).
    #[serde(default)]
    pub hide_from_chat_history: bool,
    /// Selection, open paper, and @ mentions for this turn.
    /// The host resolver writes the minimum evidence into the prompt and, for a
    /// local session, binds the evidence CLI to this turn.
    /// Omit when the turn has no vault anchor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<agentero_core::features::context::ContextRequest>,
    /// Earlier on-screen turns. The host inserts them only when the context
    /// fingerprint refuses to resume `session_id`. Omit when the prompt already
    /// contains that transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_transcript: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkill {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RunOnceAccepted {
    pub session_id: String,
    pub message_id: String,
    pub agent_id: String,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCost {
    pub amount: f64,
    pub currency: String,
}

/// Per-turn token usage, cost, and timing telemetry captured from ACP
/// `PromptResponse.usage`, `UsageUpdate.cost`, and host-side turn timers.
#[derive(specta::Type, Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnTelemetry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<AgentCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_per_second: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

/// Subagent metadata extracted from a task/subagent tool call.
#[derive(specta::Type, Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubagentMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub background: bool,
}

/// One vault file added, modified, or deleted during an Agent turn.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnFileChange {
    /// Vault-relative forward-slash path (e.g. `notes/draft.md`).
    pub path: String,
    /// `"modified"` | `"added"` | `"deleted"`
    pub status: String,
    pub added_lines: u32,
    pub removed_lines: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_words: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_words: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_snapshot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_snapshot_id: Option<String>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentResultPayload {
    pub session_id: String,
    pub message_id: String,
    pub content: String,
    /// ACP agent thought / reasoning (from AgentThoughtChunk), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub prompt_only: bool,
    pub sources: Vec<String>,
    #[serde(default)]
    pub artifacts: Vec<agentero_core::features::context::PresentedFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_files: Vec<AgentTurnFileChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    /// Durable ACP provider session id for the next continue
    /// (`session/resume` or `session/load` depending on agent capabilities).
    /// Distinct from Agentero's per-run event correlation id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    /// Turn-level token/cost/timing telemetry when reported by the agent or host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<Box<AgentTurnTelemetry>>,
}

/// Stream chunk kind: assistant message body vs internal thought/reasoning.
#[derive(specta::Type, Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentStreamKind {
    Message,
    Thought,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStreamEvent {
    pub session_id: String,
    pub chunk: String,
    pub kind: AgentStreamKind,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEffortChoice {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// ACP reasoning-effort selector advertised for the current session.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEffortEvent {
    pub session_id: String,
    pub agent_id: String,
    pub config_id: String,
    pub current_id: String,
    pub efforts: Vec<AgentEffortChoice>,
}

/// ACP fast-mode toggle advertised for the current session.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFastModeEvent {
    pub session_id: String,
    pub agent_id: String,
    pub config_id: String,
    pub enabled: bool,
}

/// One value from an ACP select-style session config option.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModeChoice {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Collaboration mode selector (Codex `collaboration_mode`: Default / Plan).
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCollaborationEvent {
    pub session_id: String,
    pub agent_id: String,
    pub config_id: String,
    pub current_id: String,
    pub modes: Vec<AgentModeChoice>,
}

/// ACP tool call create/update for UI (`Tool` element).
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolEvent {
    pub session_id: String,
    pub tool_call_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// pending | in_progress | completed | failed
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(type = Option<agentero_core::json::Json>)]
    pub input: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(type = Option<agentero_core::json::Json>)]
    pub output: Option<serde_json::Value>,
    /// When true, fields are a full snapshot (ToolCall); false = patch (ToolCallUpdate).
    #[serde(default)]
    pub full: bool,
    /// Present when this tool call spawns or tracks a subagent task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<AgentSubagentMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanEntry {
    pub content: String,
    /// pending | in_progress | completed
    pub status: String,
    /// high | medium | low
    pub priority: String,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanEvent {
    pub session_id: String,
    /// Empty with a tool call ID withdraws only that call's snapshot.
    pub entries: Vec<AgentPlanEntry>,
    /// Present for a plan derived from a tool call rather than a native ACP plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageEvent {
    pub session_id: String,
    pub used: u64,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<AgentCost>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionInfoEvent {
    pub session_id: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommandInput {
    pub hint: String,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommand {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<AgentCommandInput>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommandsEvent {
    pub session_id: String,
    pub agent_id: String,
    pub commands: Vec<AgentCommand>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelChoice {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// Models advertised by the ACP agent via session config options (category: model).
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelsEvent {
    pub session_id: String,
    pub agent_id: String,
    /// ACP config option id for the model selector.
    pub config_id: String,
    /// Model the agent reports as active. Empty means the agent did not report
    /// one; never invent it from the catalog — upstream agents can misreport
    /// `current` (see #1087), and callers treat empty as "unknown, always set".
    pub current_id: String,
    pub models: Vec<AgentModelChoice>,
}

/// Background ACP warm-up (no user prompt) so Chat can show models/context early.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WarmRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Force one `session/set_config_option` for `model_id` even when the agent
    /// reports it as current. Set for explicit user picks only (Fix #1087).
    #[serde(default)]
    pub force_model: bool,
    /// Preferred collaboration mode (`collaboration_mode`: default / plan).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode_id: Option<String>,
    /// Workflow name for session-level `system_prompt` (defaults to `"free"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    /// Response language directive mirrored into session-level `system_prompt`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_language: Option<String>,
    /// Personal preference prompt mirrored into session-level `system_prompt`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WarmResult {
    pub agent_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<AgentModelsEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration: Option<AgentCollaborationEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<Vec<AgentCommand>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFailedEvent {
    pub session_id: String,
    pub error: String,
}

/// Phase transition of an in-flight agent turn, driving the streaming UI's
/// loading states (label + animation) before the first output arrives.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusEvent {
    pub session_id: String,
    /// `starting` (spawn/connect) | `waiting-model` (prompt sent, no output
    /// yet) | `reconnecting` (upstream connection lost, agent retries) |
    /// `steering` (`ready` / `closed` mid-turn steering gate) |
    /// `notice-info`, `notice-warning`, `notice-error` (live ACP notices) or
    /// `codex-instruction-budget` (legacy Codex text fallback; the UI shows a
    /// dismissible notice and does not treat it as a loading phase).
    pub phase: String,
    /// Optional context, e.g. the reconnect attempt counter (`2/5`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl AgentStatusEvent {
    pub fn starting(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            phase: "starting".to_string(),
            detail: None,
        }
    }

    pub fn waiting_model(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            phase: "waiting-model".to_string(),
            detail: None,
        }
    }

    pub fn reconnecting(session_id: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            session_id: session_id.into(),
            phase: "reconnecting".to_string(),
            detail,
        }
    }

    /// Codex `Warning:` / `Config warning:` text fallback. Not a loading phase.
    pub fn codex_instruction_budget(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            phase: "codex-instruction-budget".to_string(),
            detail: None,
        }
    }

    /// Live turn steering readiness (`ready` while prompt is active on a
    /// steering-capable connection; `closed` once the turn leaves prompt phase).
    pub fn steering(session_id: impl Into<String>, ready: bool) -> Self {
        Self {
            session_id: session_id.into(),
            phase: "steering".to_string(),
            detail: Some(if ready { "ready" } else { "closed" }.to_string()),
        }
    }
}

/// A single session entry from ACP `session/list`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
}

/// Response for `agent_list_sessions`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpListSessionsResult {
    pub sessions: Vec<AcpSessionInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Whether the agent advertised session.list capability.
    pub supported: bool,
}

/// Tool call snapshot rebuilt from ACP `session/load` replay.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpHistoryTool {
    pub id: String,
    pub title: String,
    pub kind: String,
    /// pending | in_progress | completed | failed
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(type = Option<agentero_core::json::Json>)]
    pub input: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(type = Option<agentero_core::json::Json>)]
    pub output: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<AgentSubagentMeta>,
}

/// Ordered slice of a replayed agent turn (mirrors the frontend `AgentPart`).
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AcpHistoryPart {
    Reasoning { text: String },
    Text { text: String },
    Tool { tool: Box<AcpHistoryTool> },
    Plan { entries: Vec<AgentPlanEntry> },
}

/// A single history line reconstructed from ACP `session/load` replay.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpHistoryLine {
    pub id: String,
    /// "user" | "agent"
    pub kind: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// Ordered parts for agent lines (empty for user lines).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<AcpHistoryPart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<agentero_core::features::context::PresentedFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_files: Vec<AgentTurnFileChange>,
}

/// Response for `agent_delete_session`.
///
/// The id is always hidden from later `session/list` results. `deleted_on_agent`
/// is true only when the agent accepted `session/delete`. `agent_error` is set
/// when that RPC was attempted and failed; the local hide still stands.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpDeleteSessionResult {
    pub session_id: String,
    pub deleted_on_agent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_error: Option<String>,
}

/// Response for `agent_load_session`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpLoadSessionResult {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub lines: Vec<AcpHistoryLine>,
}

/// Response for `agent_fork_session`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpForkSessionResult {
    /// New provider session id when the agent supports native `session/fork`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// True when the fork was executed natively via ACP `session/fork`.
    pub native: bool,
}

/// Session capabilities advertised by an ACP agent during initialize.
#[derive(Debug, Clone, Serialize, Deserialize, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionCapabilities {
    pub list: bool,
    pub resume: bool,
    pub load: bool,
    pub delete: bool,
    #[serde(default)]
    pub fork: bool,
}

/// Wrapper response for commands that return a single agent.
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentOnly {
    pub agent: AgentDescriptor,
}

/// Request payload for `agent_respond_permission`.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResponseRequest {
    pub request_id: String,
    /// Chosen option id; `None` cancels the request.
    #[serde(default)]
    pub option_id: Option<String>,
}

/// Shared response for the permission / elicitation / ask-user gates.
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResponded {
    pub resolved: bool,
}

/// Form field response: a scalar selection/text or multiple selected values.
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(untagged)]
pub enum ElicitationFieldValue {
    String(String),
    StringArray(Vec<String>),
}

/// Request payload for `agent_respond_elicitation`.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationResponseRequest {
    pub request_id: String,
    /// accept | decline | cancel
    pub action: String,
    /// Field id → string or selected string values (accept only).
    #[serde(default)]
    pub content: Option<std::collections::BTreeMap<String, ElicitationFieldValue>>,
}

/// Request payload for `agent_respond_ask_user`.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AskUserResponseRequest {
    pub request_id: String,
    /// accept | cancel
    pub action: String,
    /// Parallel answer strings (multi-select joined with ", ").
    #[serde(default)]
    pub answers: Option<Vec<String>>,
}

#[cfg(test)]
mod agent_template_tests {
    use super::AgentTemplate;

    /// The registry, lifecycle table and frontend all key Qoder off
    /// `qodercli`; a serde kebab-case rename here would silently drop the
    /// brand mark in every list that reads `AgentDescriptor.template`.
    #[test]
    fn qoder_cli_round_trips_as_qodercli() {
        assert_eq!(
            serde_json::to_string(&AgentTemplate::QoderCli).unwrap(),
            "\"qodercli\""
        );
        assert_eq!(
            serde_json::from_str::<AgentTemplate>("\"qodercli\"").unwrap(),
            AgentTemplate::QoderCli
        );
        // Registries written while the kebab-case name leaked into the file.
        assert_eq!(
            serde_json::from_str::<AgentTemplate>("\"qoder-cli\"").unwrap(),
            AgentTemplate::QoderCli
        );
    }
}

#[cfg(test)]
mod agent_status_event_tests {
    use super::AgentStatusEvent;

    #[test]
    fn serializes_camel_case_and_omits_missing_detail() {
        let plain = AgentStatusEvent::waiting_model("session-1");
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            serde_json::json!({ "sessionId": "session-1", "phase": "waiting-model" })
        );
        let with_detail = AgentStatusEvent::reconnecting("session-1", Some("2/5".to_string()));
        assert_eq!(
            serde_json::to_value(&with_detail).unwrap(),
            serde_json::json!({
                "sessionId": "session-1",
                "phase": "reconnecting",
                "detail": "2/5"
            })
        );
        let notice = AgentStatusEvent::codex_instruction_budget("session-1");
        assert_eq!(
            serde_json::to_value(&notice).unwrap(),
            serde_json::json!({
                "sessionId": "session-1",
                "phase": "codex-instruction-budget"
            })
        );
    }
}
