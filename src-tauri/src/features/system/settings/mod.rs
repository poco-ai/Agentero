//! Application UI settings — XDG config file `settings.json`.
//!
//! Frontend `AppSettings` (camelCase JSON) is the source of shape; Host owns
//! the durable file under [`crate::core::paths::settings_path`].
//!
//! Coupling contract: settings provides read/write/persist/broadcast only and
//! never calls into domain features. Domains that must react to changes
//! (connector port, agent proxy, import parser, jobs layout cap) register
//! [`AppSettingsStore::subscribe`] listeners at app assembly; domain defaults
//! needed at deserialize time (e.g. [`DEFAULT_CONNECTOR_PORT`]) live here and
//! are re-exported by the owning domain.

use crate::core::error::AppError;
use crate::core::paths::{self, settings_path};
use crate::features::system::builtin;
use agentero_core::decision::{SystemOneCredentials, DEFAULT_SYSTEM_ONE_MODEL};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

mod openreview_account;
mod publisher_fetch;
mod wk_cookies;

pub use publisher_fetch::{webview_fetch_publisher_pdf, webview_probe_publisher_pdf};

pub const DEFAULT_NETWORK_PROXY_URL: &str = "http://127.0.0.1:7890";
/// Default System One endpoint (TypeSafe jEV). Clef/OpenAI presets override it.
pub const DEFAULT_DECISION_BASE_URL: &str = "https://api.typesafe.ai/v1/systemone";
/// Default Zotero Connector port (must match the official extension default).
/// Owned here because the persisted `connectorPort` default must exist at
/// deserialize time; `features::connector` re-exports it.
pub const DEFAULT_CONNECTOR_PORT: u16 = 23119;
/// Default loopback port for the optional MCP HTTP server.
pub use agentero_mcp::DEFAULT_MCP_PORT;

/// Upper bound for `auto_translate_import_concurrency` (the settings UI offers
/// 1–5; larger values would hammer translation providers and disk).
pub const MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY: u32 = 5;

/// Upper bound for the OpenAI-compatible full-document translation batch pool
/// (the settings UI offers 1–8; higher values trigger provider rate limits).
pub const MAX_TRANSLATE_CONCURRENCY: u32 = 8;

const LAYOUT_BACKENDS: &[&str] = &["local", "paddle", "mineru", "llamaparse"];
const PARSER_BACKENDS: &[&str] = &[
    "local",
    BUILTIN_PROVIDER_ID,
    "paddle",
    "mineru",
    "llamaparse",
    "openaiCompatible",
];
// MinerU `language` vocabulary (API v4); anything else resets to the
// Chinese-English default so the request never carries an unknown pack id.
const MINERU_LANGUAGES: &[&str] = &[
    "ch",
    "ch_server",
    "en",
    "japan",
    "korean",
    "chinese_cht",
    "ta",
    "te",
    "ka",
    "el",
    "th",
    "latin",
    "arabic",
    "cyrillic",
    "east_slavic",
    "devanagari",
];

const MAX_TRANSLATE_TEMPLATE_CHARS: usize = 8000;

// A small data-only export keeps settings usable without loading Tauri (web,
// workers and tests). Only compile-time defaults, never a user's credentials.
#[cfg(any(test, feature = "bindings-export"))]
pub(crate) fn frontend_settings() -> serde_json::Value {
    serde_json::json!({
        "layout": LayoutSettings::default(),
        "layoutBackends": LAYOUT_BACKENDS,
        "parserBackends": PARSER_BACKENDS,
        "mineruLanguages": MINERU_LANGUAGES,
        "translate": TranslateSettings::default(),
        "translateConcurrency": default_translate_concurrency(),
        "maxTranslateConcurrency": MAX_TRANSLATE_CONCURRENCY,
        "maxImportConcurrency": MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY,
        "maxTemplateChars": MAX_TRANSLATE_TEMPLATE_CHARS,
    })
}

/// Built-in provider id, re-exported so the Host never re-types the literal.
pub use agentero_core::features::translate::BUILTIN_PROVIDER_ID;

/// `EmbeddingSettings::source` vocabulary. Empty means "unset" and is resolved
/// from the stored BYOK fields by [`normalize`], so a legacy `settings.json`
/// with a populated endpoint keeps working without a `source` key.
const EMBEDDING_SOURCE_BUILTIN: &str = "builtin";
const EMBEDDING_SOURCE_CUSTOM: &str = "custom";

/// Whether `provider` names the built-in provider (credentials come from the
/// build, never from `providerConfigs`).
fn is_builtin_provider(provider: &str) -> bool {
    provider.trim().eq_ignore_ascii_case(BUILTIN_PROVIDER_ID)
}

/// True when `key` is a UI mask of only `*` (length mirrors the real secret).
/// Real secrets stay in the Host process / settings file; `settings_set` treats
/// an all-asterisk value as “keep previous key”.
pub fn is_translate_api_key_mask(key: &str) -> bool {
    let t = key.trim();
    !t.is_empty() && t.chars().all(|c| c == '*')
}

/// Replace a non-empty secret with the same number of `*` characters.
pub fn mask_translate_api_key(key: &str) -> String {
    let n = key.trim().chars().count();
    if n == 0 {
        String::new()
    } else {
        "*".repeat(n)
    }
}

/// AlphaXiv credential kept in Host settings. `api_key` is a secret.
/// Profile fields stay empty: API keys cannot read `GET /users/v3`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AlphaXivSettings {
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub real_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// Null disables a command; absent ids use their default shortcut.
    #[serde(default)]
    pub shortcut_overrides: HashMap<String, Option<ShortcutBinding>>,
    /// EasyScholar key for journal ranking and impact-factor lookups.
    #[serde(default)]
    pub easy_scholar_key: String,
    /// EasyScholar rank systems the Library table and Paper Info may display,
    /// in canonical order. Every supported system is on by default; an empty
    /// list hides the metrics without clearing the stored `#easyscholar:` tags.
    #[serde(default = "default_easy_scholar_ranks")]
    pub easy_scholar_ranks: Vec<String>,
    /// 知乎开放平台 Access Secret（内置「知乎」Agent 的直答 / 检索凭证）。
    #[serde(default)]
    pub zhihu_access_secret: String,
    #[serde(default)]
    pub network_proxy_enabled: bool,
    #[serde(default = "default_network_proxy_url")]
    pub network_proxy_url: String,
    /// EZProxy/WebVPN prefix for paywalled PDF fallback, e.g.
    /// `https://webvpn.example.edu/login?url=`. Empty disables the layer.
    #[serde(default)]
    pub institution_proxy_prefix: String,
    /// Session cookie sent along with institution proxy requests (pasted from
    /// the browser). Empty = no cookie. Kept synced to the currently active
    /// gateway/mode bucket so CLI and core readers remain compatible.
    #[serde(default)]
    pub institution_proxy_cookie: String,
    /// Per-gateway / per-mode saved institution proxy cookies. Keys are
    /// `"carsi"` for CARSI mode or the canonical normalized gateway prefix
    /// (trimmed, trailing `/` stripped) for non-CARSI gateways. Redacted on
    /// read so switching institutions preserves each saved session.
    #[serde(default)]
    pub institution_proxy_cookies: BTreeMap<String, String>,
    /// Gateway flavour: `auto` (fingerprint the prefix), `ezproxy` (query
    /// passthrough), `wengine` (path-rewriting WebVPN, e.g. ZJU) or
    /// `subdomain` (Astraeus-style host mapping). Empty/unknown means `auto`.
    #[serde(default)]
    pub institution_proxy_type: String,
    /// Cookie captured by the OpenReview verification window (`openreview.*`
    /// cookies, notably the short-lived `clearanceToken`). Empty = verified by
    /// nobody yet. Redacted to the frontend and attached only to OpenReview
    /// hosts by the download layer.
    #[serde(default)]
    pub openreview_cookie: String,
    /// Unix seconds when the captured OpenReview credential expires; `0` when
    /// the cookie carries no readable expiry. Drives the Settings status dot.
    #[serde(default)]
    pub openreview_cookie_expires_at: i64,
    /// AlphaXiv API key. The key is masked across IPC. A plaintext key in
    /// `settings_set` is ignored; only [`AppSettingsStore::update_alphaxiv_auth`]
    /// stores one, after `GET /folders/v3` succeeds. Profile fields stay empty.
    #[serde(default)]
    pub alphaxiv: AlphaXivSettings,
    #[serde(default = "default_paper_tree_label_mode")]
    pub paper_tree_label_mode: String,
    #[serde(default = "default_paper_tree_sort_mode")]
    pub paper_tree_sort_mode: String,
    /// NOTES.md shell generated on paper import:
    /// `standard` | `title-only` | `blank` | `custom` (vault template).
    #[serde(default = "default_paper_note_mode")]
    pub paper_note_mode: String,
    /// Open a paper's NOTES.md in the reading split when a paper is opened.
    /// Default off; on opens the NOTES companion next to the PDF/HTML body.
    #[serde(default)]
    pub auto_open_paper_notes: bool,
    /// Auto-ingest: adopt bare folders created under `papers/` that hold at
    /// least one settled PDF into the library in place (catalog row + NOTES
    /// shell + background metadata recognition). Default on.
    #[serde(default = "default_true")]
    pub auto_ingest: bool,
    /// When opening a new paper, close the active tab instead of adding a new one.
    /// Default off; useful for users who prefer a single-paper-at-a-time workflow.
    #[serde(default)]
    pub replace_current_tab_on_open_paper: bool,
    #[serde(default = "default_auto_update_internal_links")]
    pub auto_update_internal_links: String,
    /// Preferred terminal for "Open in Terminal". Empty = system default.
    /// Unknown or uninstalled ids fall back at launch time.
    #[serde(default)]
    pub terminal_app: String,
    /// PDF navigation: `vertical` | `horizontal` | `paginated`.
    #[serde(default = "default_pdf_scroll_strategy")]
    pub pdf_scroll_strategy: String,
    /// Enable single-key Vim navigation on PDF reading surfaces.
    #[serde(default = "default_true")]
    pub pdf_vim_keys: bool,
    /// Master switch for Vim-style single-key navigation (PDF + list surfaces).
    /// Off keeps plain typing and arrow keys only.
    #[serde(default = "default_true")]
    pub vim_mode: bool,
    /// Enable the ephemeral F-key global element hint overlay.
    #[serde(default = "default_true")]
    pub hint_mode_enabled: bool,
    /// Subtle in-app sound cues (agent attention / turn done / failure).
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    /// OS notifications for background work that finishes while the window is
    /// unfocused. Off by default; the frontend asks the OS for permission when
    /// the user enables it.
    #[serde(default)]
    pub system_notifications_enabled: bool,
    /// PDF page layout: `none` (single page) | `odd` | `even` (two-page spread).
    #[serde(default = "default_pdf_spread_mode")]
    pub pdf_spread_mode: String,
    /// In-page translate tab: `hover` (default) | `always` | `hidden`.
    #[serde(default = "default_pdf_translate_tab")]
    pub pdf_translate_tab: String,
    /// Sentence wash and whole-sentence double-click. Default on.
    #[serde(default = "default_true")]
    pub pdf_sentence_hover: bool,
    /// PDF annotation notes: `rail` (default) | `gutter`.
    #[serde(default = "default_pdf_comment_display")]
    pub pdf_comment_display: String,
    #[serde(default = "default_library_columns")]
    pub library_columns: Vec<LibraryColumnPref>,
    #[serde(default)]
    pub connector_enabled: bool,
    #[serde(default = "default_connector_port")]
    pub connector_port: u16,
    /// Loopback Streamable HTTP MCP server. Default off.
    #[serde(default)]
    pub mcp_enabled: bool,
    #[serde(default = "default_mcp_port")]
    pub mcp_port: u16,
    /// Allow external MCP clients to read complete paper text.
    #[serde(default)]
    pub mcp_expose_paper_text: bool,
    /// Allow external MCP clients to modify the Vault.
    #[serde(default)]
    pub mcp_allow_write: bool,
    /// Allow external MCP clients to use operations that contact online services.
    #[serde(default)]
    pub mcp_allow_online: bool,
    /// OpenAI Secure MCP Tunnel id (`tunnel_` + 32 hex) for the built-in
    /// `tunnel-client` supervisor. Empty = never configured.
    #[serde(default)]
    pub mcp_tunnel_id: String,
    /// Runtime (Restricted) control-plane API key. Masked on read like the
    /// other commercial keys; the WebView never sees the plaintext.
    #[serde(default)]
    pub mcp_tunnel_api_key: String,
    #[serde(default = "default_batch_import_concurrency")]
    pub batch_import_concurrency: u32,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_ui_theme")]
    pub ui_theme: String,
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default = "default_editor_font_size")]
    pub editor_font_size: u32,
    /// UI chrome font. Empty = app default. Built-ins: system/serif/mono, else family name.
    #[serde(default)]
    pub interface_font_family: String,
    /// Markdown body font. Empty = inherit interface/default. Same vocabulary as interface.
    #[serde(default)]
    pub text_font_family: String,
    /// Monospace font for code / font-mono. Empty = app default mono stack.
    #[serde(default)]
    pub mono_font_family: String,
    /// Deprecated single editor font preset; migrated into `text_font_family` once.
    #[serde(default, skip_serializing)]
    pub editor_font_family: String,
    /// Markdown editor body line-height (unitless), typical range 1.4–2.0.
    #[serde(default = "default_editor_line_height")]
    pub editor_line_height: f64,
    #[serde(default = "default_ui_scale")]
    pub ui_scale: f64,
    #[serde(default = "default_true")]
    pub show_editor_toolbar: bool,
    /// Body size of wikilink embeds, px before UI scale. Range 12–20, default 13.
    #[serde(default = "default_wiki_embed_font_size")]
    pub wiki_embed_font_size: u32,
    /// Markdown column max width in CSS px. 0 = full pane. Presets only.
    #[serde(default = "default_markdown_max_width")]
    pub markdown_max_width: u32,
    #[serde(default = "default_permission_mode")]
    pub agent_permission_mode: String,
    #[serde(default)]
    pub auto_paper_reader: bool,
    #[serde(default = "default_ai_response_language")]
    pub ai_response_language: String,
    #[serde(default)]
    pub agent_personal_prompt: String,
    #[serde(default)]
    pub pdf_ask: PdfAskSettings,
    /// Background paper-reader (精读) Agent seat. Empty = follow the default
    /// agent and its last picked model.
    #[serde(default)]
    pub paper_reader: PaperReaderSettings,
    /// Decision-layer provider (System One: jEV / Cloudflare Clef / compatible).
    /// The legacy `jev` key is still read for backward compatibility.
    #[serde(default, alias = "jev")]
    pub decision: DecisionSettings,
    #[serde(default)]
    pub embedding: EmbeddingSettings,
    #[serde(default)]
    pub translate: TranslateSettings,
    #[serde(default)]
    pub layout: LayoutSettings,
    /// PostHog product analytics opt-out (applies from the next launch).
    #[serde(default = "default_true")]
    pub telemetry_enabled: bool,
    /// Plaza discovery sources in the sidebar. Default on.
    #[serde(default = "default_true")]
    pub plaza_enabled: bool,
    /// Plaza source ids hidden from the sidebar / Plaza home (right-click toggle).
    #[serde(default)]
    pub plaza_hidden_sources: Vec<String>,
    /// First-run setup wizard completed. Default false → auto-show on fresh installs.
    #[serde(default)]
    pub onboarding_done: bool,
    /// Post-vault feature tour completed or skipped. Default false → auto-start once.
    #[serde(default)]
    pub feature_tour_done: bool,
    /// Config reminders the user dismissed with "don't remind me again"
    /// (`layout-local-model` | `network-proxy`). Unknown ids are dropped on save.
    #[serde(default)]
    pub dismissed_reminders: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutBinding {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctrl: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shift: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PdfAskSettings {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub model_id: String,
}

/// Agent seat for the background paper-reader workflow.
///
/// Empty fields follow the default agent and the model last picked for it;
/// pinning them keeps the workflow off the agent CLI's own default model.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperReaderSettings {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub model_id: String,
}

/// Decision-layer provider settings.
///
/// Callers speak the System One contract (`state + questions -> answers`),
/// implemented by TypeSafe jEV, Cloudflare Clef, and compatible endpoints.
/// The OpenAI Decisions preset (`provider = "openai"`) uses the same settings
/// fields; the transport adapts request/response shapes to `/v1/decisions`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DecisionSettings {
    /// `jev` | `vllm-sr` | `clef` | `openai` | `custom` (empty = `jev`).
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    /// Model id injected into every request (e.g. `jev-latest`, `clef`).
    #[serde(default)]
    pub model: String,
    /// Whether the experimental smart-highlight toolbar action is enabled.
    #[serde(default)]
    pub smart_highlight: bool,
    /// How many smart-highlight batches may be in flight. One of 1, 2, 4, 16.
    #[serde(default = "default_smart_highlight_concurrency")]
    pub smart_highlight_concurrency: u32,
    /// Maximum number of scoring questions in one smart-highlight request.
    #[serde(default = "default_smart_highlight_question_limit")]
    pub smart_highlight_question_limit: u32,
    /// Seconds for one smart-highlight batch, starting when its request is sent.
    #[serde(default = "default_smart_highlight_timeout_secs")]
    pub smart_highlight_timeout_secs: u32,
}

impl Default for DecisionSettings {
    fn default() -> Self {
        Self {
            provider: default_decision_provider(),
            api_key: String::new(),
            base_url: default_decision_base_url(),
            model: default_decision_model(),
            smart_highlight: false,
            smart_highlight_concurrency: default_smart_highlight_concurrency(),
            smart_highlight_question_limit: default_smart_highlight_question_limit(),
            smart_highlight_timeout_secs: default_smart_highlight_timeout_secs(),
        }
    }
}

const SMART_HIGHLIGHT_CONCURRENCY_CHOICES: &[u32] = &[1, 2, 4, 16];
const SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES: &[u32] = &[8, 16, 32, 64];
const SMART_HIGHLIGHT_TIMEOUT_MIN_SECS: u32 = 30;
const SMART_HIGHLIGHT_TIMEOUT_MAX_SECS: u32 = 600;

fn default_smart_highlight_concurrency() -> u32 {
    16
}

fn default_smart_highlight_question_limit() -> u32 {
    64
}

fn default_smart_highlight_timeout_secs() -> u32 {
    120
}

/// Embedding endpoint: the built-in provider, or a custom OpenAI-compatible
/// one (BYOK). Custom with all-empty fields = feature disabled.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingSettings {
    /// `builtin` | `custom`; empty = unset and inferred from the fields below.
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
}

/// One column in the papers Library table: array order = display order.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LibraryColumnPref {
    pub key: String,
    pub visible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_rem: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_format: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TranslateSettings {
    #[serde(default)]
    pub dictionary: DictionarySettings,
    #[serde(default = "default_translate_provider")]
    pub provider: String,
    #[serde(default = "default_translate_target")]
    pub target_lang: String,
    #[serde(default = "default_translate_source")]
    pub source_lang: String,
    #[serde(default)]
    pub provider_configs: HashMap<String, TranslateProviderConfig>,
    #[serde(default)]
    pub keep_original_in_pdf_translation: bool,
    #[serde(default)]
    pub pdf_translation_background: Option<String>,
    #[serde(default)]
    pub auto_translate_selection: bool,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub model_id: String,
    /// Legacy single template. Empty when `custom_system` is set. A short line
    /// is an extra preference; a longer value replaces the academic style
    /// block only. Engine rules always stay. Max 8000 chars.
    #[serde(default)]
    pub custom_prompt: String,
    /// Custom system style / preference. Wins over `custom_prompt`.
    /// Placeholders: `{{targetLang}}`, `{{sourceLang}}`, `{{text}}`.
    #[serde(default)]
    pub custom_system: String,
    /// Custom user template. Applied only when it contains `{{text}}`.
    #[serde(default)]
    pub custom_user: String,
    /// Persist extracted reflow character IR pages in the app cache (default on).
    #[serde(default = "default_true")]
    pub cache_reflow_ir: bool,
    /// Persist the finished translated PDF in the app cache (default off;
    /// each final is roughly 25 MB).
    #[serde(default)]
    pub cache_reflow_final: bool,
    /// Full-document translation runs in the background after a paper is
    /// imported and its layout lands (default off: it spends provider quota).
    #[serde(default)]
    pub auto_translate_import: bool,
    /// How many papers the background import translation runs at once.
    /// Seeded into the JobCenter `LayoutTranslate` cap (1–5, default 1).
    #[serde(default = "default_auto_translate_import_concurrency")]
    pub auto_translate_import_concurrency: u32,
    /// Keep the selection translation result card open after a click elsewhere
    /// on the page (default off: a completed click outside the card closes it).
    /// Scrolling, page turns and viewer toolbars never close it.
    #[serde(default)]
    pub always_show_translate_card: bool,
}

impl Default for TranslateSettings {
    fn default() -> Self {
        Self {
            dictionary: DictionarySettings::default(),
            provider: default_translate_provider(),
            target_lang: default_translate_target(),
            source_lang: default_translate_source(),
            provider_configs: HashMap::new(),
            keep_original_in_pdf_translation: false,
            pdf_translation_background: None,
            auto_translate_selection: false,
            agent_id: String::new(),
            model_id: String::new(),
            custom_prompt: String::new(),
            custom_system: String::new(),
            custom_user: String::new(),
            cache_reflow_ir: true,
            cache_reflow_final: false,
            auto_translate_import: false,
            auto_translate_import_concurrency: default_auto_translate_import_concurrency(),
            always_show_translate_card: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
pub struct DictionarySettings {
    #[serde(default = "default_dictionary_mode")]
    pub mode: String,
}

fn default_dictionary_mode() -> String {
    "auto".into()
}

impl Default for DictionarySettings {
    fn default() -> Self {
        Self {
            mode: default_dictionary_mode(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TranslateProviderConfig {
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub extra_request_body: String,
    /// Full-document translation batch concurrency for the OpenAI-compatible
    /// path (1–8, default 2). Selection translation and the Agent path stay
    /// serial; other providers ignore it.
    #[serde(default = "default_translate_concurrency")]
    pub concurrency: u32,
}

impl Default for TranslateProviderConfig {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            base_url: String::new(),
            model: String::new(),
            extra_request_body: String::new(),
            concurrency: default_translate_concurrency(),
        }
    }
}

/// PDF layout-analysis backend selection.
/// - `local`: on-device PP-DocLayoutV3 (ONNX in the renderer).
/// - `paddle`: remote PP-StructureV3 async job API (`POST {base}/api/v2/ocr/jobs`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSettings {
    #[serde(default = "default_layout_backend")]
    pub backend: String,
    /// PAPER.md body-parse engine: `local` | `paddle` | `mineru` |
    /// `openaiCompatible` | `agentero` (built-in).
    #[serde(default = "default_parser_backend")]
    pub parser_backend: String,
    #[serde(default)]
    pub provider_configs: HashMap<String, LayoutProviderConfig>,
}

impl Default for LayoutSettings {
    fn default() -> Self {
        Self {
            backend: default_layout_backend(),
            parser_backend: default_parser_backend(),
            provider_configs: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutProviderConfig {
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    /// OCR prompt override; empty → the engine derives one from the model id.
    #[serde(default)]
    pub prompt: String,
    /// MinerU document language (OCR language pack); normalize() enforces the
    /// MinerU vocabulary and falls back to `ch`.
    #[serde(default)]
    pub language: String,
    /// MinerU force-OCR: run OCR on every page regardless of the PDF text layer.
    #[serde(default)]
    pub is_ocr: bool,
    /// Treat `base_url` as a self-hosted MinerU server (version-detected)
    /// instead of the official cloud API (which also covers relays).
    #[serde(default)]
    pub self_hosted: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            shortcut_overrides: HashMap::new(),
            easy_scholar_key: String::new(),
            easy_scholar_ranks: default_easy_scholar_ranks(),
            zhihu_access_secret: String::new(),
            network_proxy_enabled: false,
            network_proxy_url: default_network_proxy_url(),
            institution_proxy_prefix: String::new(),
            institution_proxy_cookie: String::new(),
            institution_proxy_cookies: BTreeMap::new(),
            institution_proxy_type: "auto".to_string(),
            openreview_cookie: String::new(),
            openreview_cookie_expires_at: 0,
            alphaxiv: AlphaXivSettings::default(),
            paper_tree_label_mode: default_paper_tree_label_mode(),
            paper_tree_sort_mode: default_paper_tree_sort_mode(),
            paper_note_mode: default_paper_note_mode(),
            auto_open_paper_notes: false,
            auto_ingest: default_true(),
            replace_current_tab_on_open_paper: false,
            auto_update_internal_links: default_auto_update_internal_links(),
            terminal_app: String::new(),
            pdf_scroll_strategy: default_pdf_scroll_strategy(),
            pdf_vim_keys: true,
            vim_mode: false,
            hint_mode_enabled: true,
            sound_enabled: true,
            system_notifications_enabled: false,
            pdf_spread_mode: default_pdf_spread_mode(),
            pdf_translate_tab: default_pdf_translate_tab(),
            pdf_sentence_hover: true,
            pdf_comment_display: default_pdf_comment_display(),
            library_columns: default_library_columns(),
            connector_enabled: false,
            connector_port: default_connector_port(),
            mcp_enabled: false,
            mcp_expose_paper_text: false,
            mcp_allow_write: false,
            mcp_allow_online: false,
            mcp_port: default_mcp_port(),
            mcp_tunnel_id: String::new(),
            mcp_tunnel_api_key: String::new(),
            batch_import_concurrency: default_batch_import_concurrency(),
            theme: default_theme(),
            ui_theme: default_ui_theme(),
            locale: default_locale(),
            editor_font_size: default_editor_font_size(),
            interface_font_family: String::new(),
            text_font_family: String::new(),
            mono_font_family: String::new(),
            editor_font_family: String::new(),
            editor_line_height: default_editor_line_height(),
            ui_scale: default_ui_scale(),
            show_editor_toolbar: true,
            wiki_embed_font_size: default_wiki_embed_font_size(),
            markdown_max_width: default_markdown_max_width(),
            agent_permission_mode: default_permission_mode(),
            auto_paper_reader: false,
            ai_response_language: default_ai_response_language(),
            agent_personal_prompt: String::new(),
            pdf_ask: PdfAskSettings::default(),
            paper_reader: PaperReaderSettings::default(),
            decision: DecisionSettings::default(),
            embedding: EmbeddingSettings::default(),
            translate: TranslateSettings::default(),
            layout: LayoutSettings::default(),
            telemetry_enabled: default_true(),
            plaza_enabled: default_true(),
            plaza_hidden_sources: Vec::new(),
            onboarding_done: false,
            feature_tour_done: false,
            dismissed_reminders: Vec::new(),
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_network_proxy_url() -> String {
    DEFAULT_NETWORK_PROXY_URL.to_string()
}
/// Selectable EasyScholar rank-system ids. Keep in sync with the renderer
/// registry (`src/lib/paper/easy-scholar-ranks.ts`) and the Host tag projection
/// in `features/paper/scholar_api/sources/easy_scholar.rs`.
pub const EASY_SCHOLAR_RANK_IDS: &[&str] = &[
    "if", "if5", "jci", "sci", "ssci", "eii", "cssci", "pku", "ccf", "fms", "utd24",
];
fn default_easy_scholar_ranks() -> Vec<String> {
    EASY_SCHOLAR_RANK_IDS
        .iter()
        .map(|id| (*id).to_string())
        .collect()
}
/// Trim, drop unknown ids, and dedupe while keeping the configured order.
/// An empty input stays empty: the user chose to hide every rank metric.
fn normalize_easy_scholar_ranks(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw_id in raw {
        let id = raw_id.trim().to_ascii_lowercase();
        if EASY_SCHOLAR_RANK_IDS.contains(&id.as_str()) && !out.contains(&id) {
            out.push(id);
        }
    }
    out
}
fn default_decision_provider() -> String {
    "jev".to_string()
}
fn default_decision_base_url() -> String {
    DEFAULT_DECISION_BASE_URL.to_string()
}
fn default_decision_model() -> String {
    DEFAULT_SYSTEM_ONE_MODEL.to_string()
}
fn default_paper_tree_label_mode() -> String {
    "title-author".into()
}
fn default_paper_tree_sort_mode() -> String {
    "folder".into()
}
fn default_paper_note_mode() -> String {
    "standard".into()
}
fn default_auto_update_internal_links() -> String {
    "ask".into()
}
fn default_pdf_scroll_strategy() -> String {
    "vertical".into()
}
fn default_pdf_spread_mode() -> String {
    "none".into()
}
fn default_pdf_translate_tab() -> String {
    "hover".into()
}
fn default_pdf_comment_display() -> String {
    "rail".into()
}
/// Canonical papers-Library column keys, in default order.
const LIBRARY_COLUMN_KEYS: &[&str] = &[
    "title",
    "authors",
    "date",
    "publication",
    "tags",
    "id",
    "citations",
    "addedAt",
];
fn default_library_columns() -> Vec<LibraryColumnPref> {
    LIBRARY_COLUMN_KEYS
        .iter()
        .map(|&key| LibraryColumnPref {
            key: key.to_string(),
            visible: key != "addedAt",
            width_rem: None,
            date_format: None,
        })
        .collect()
}
fn default_theme() -> String {
    "system".into()
}
/// tweakcn preset name; the theme list lives in the frontend bundle, so the
/// Host only guarantees a non-empty value.
fn default_ui_theme() -> String {
    "default".into()
}
fn default_locale() -> String {
    "system".into()
}
fn default_editor_font_size() -> u32 {
    14
}
fn default_editor_line_height() -> f64 {
    1.6
}
fn default_wiki_embed_font_size() -> u32 {
    13
}
fn default_markdown_max_width() -> u32 {
    0
}
fn normalize_markdown_max_width(value: u32) -> u32 {
    const ALLOWED: &[u32] = &[0, 640, 720, 800, 960, 1120];
    if ALLOWED.contains(&value) {
        value
    } else {
        default_markdown_max_width()
    }
}

fn normalize_font_family_value(raw: &str) -> String {
    let v = raw.trim();
    if v.is_empty() || v == "default" {
        return String::new();
    }
    v.chars().take(120).collect()
}
fn default_ui_scale() -> f64 {
    1.0
}
fn default_permission_mode() -> String {
    "restricted".into()
}
fn default_ai_response_language() -> String {
    "auto".into()
}
fn default_translate_provider() -> String {
    "indextranslate2b".into()
}
fn default_connector_port() -> u16 {
    DEFAULT_CONNECTOR_PORT
}
fn default_mcp_port() -> u16 {
    DEFAULT_MCP_PORT
}
fn default_batch_import_concurrency() -> u32 {
    5
}
fn default_auto_translate_import_concurrency() -> u32 {
    1
}
fn default_translate_concurrency() -> u32 {
    2
}
fn default_translate_target() -> String {
    "ui".into()
}
fn default_translate_source() -> String {
    "auto".into()
}
/// Layout analysis stays on the bundled offline PP-DocLayoutV3 model: it is
/// free, local, and a cloud backend would bill every PDF for no gain. The
/// built-in provider is a *parser* (body-text) backend only.
fn default_layout_backend() -> String {
    "local".into()
}
fn default_parser_backend() -> String {
    "local".into()
}

/// Domain reaction fired after settings are persisted. Receives the same
/// redacted snapshot that `settings_set` returns and broadcasts.
pub type SettingsListener = Arc<dyn Fn(&AppSettings) + Send + Sync>;

/// In-memory + file-backed settings store.
pub struct AppSettingsStore {
    inner: Mutex<AppSettings>,
    path: PathBuf,
    /// Domain reactions registered by the app assembly; fired after every
    /// successful [`set`](Self::set). Registering from the assembly (instead
    /// of calling domains from here) keeps settings schema-agnostic.
    listeners: Mutex<Vec<SettingsListener>>,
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

    pub(crate) fn mcp_permissions(&self) -> agentero_mcp::Permissions {
        self.inner
            .lock()
            .map(|settings| agentero_mcp::Permissions {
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

    pub fn set(&self, mut settings: AppSettings) -> Result<AppSettings, AppError> {
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            merge_secrets(&mut settings, &guard);
            normalize(&mut settings);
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
        agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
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
        agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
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
        kind: agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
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
        kind: agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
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
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        if let Some((kind, prefix, cookie)) = self.institution_proxy() {
            agentero_core::features::paper::import::institution_proxy::set_institution_proxy(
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
            agentero_core::features::paper::import::institution_proxy::set_institution_proxy(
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
        let cookie =
            agentero_core::features::paper::import::openreview::verification_cookies(&cookie);
        let redacted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| AppError::message("settings lock poisoned"))?;
            let mut next = guard.clone();
            next.openreview_cookie = cookie.clone();
            next.openreview_cookie_expires_at = expires_at.max(0);
            persist(&self.path, &next)?;
            *guard = next.clone();
            redact_secrets(next)
        };
        agentero_core::features::paper::import::openreview::set_openreview_cookie(&cookie);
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

fn read_file(path: &PathBuf) -> (AppSettings, bool) {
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

fn persist(path: &Path, settings: &AppSettings) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Owner-only (0o600 on Unix) when secrets (BYOK keys) may live in this JSON.
    crate::core::fs::json_store_with(path, settings, &crate::core::fs::AtomicOpts::OWNER_ONLY)
}

/// Map Host translate provider id (any case) → settings `providerConfigs` key.
pub fn commercial_provider_settings_key(provider: &str) -> Option<&'static str> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "deepl" => Some("deepl"),
        "openaicompatible" => Some("openaiCompatible"),
        _ => None,
    }
}

/// Map layout provider id (any case) → settings `layout.providerConfigs` key.
pub fn layout_provider_settings_key(provider: &str) -> Option<&'static str> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "paddle" => Some("paddle"),
        "mineru" => Some("mineru"),
        "llamaparse" => Some("llamaparse"),
        "openaicompatible" => Some("openaiCompatible"),
        // No stored card: the getters above resolve it from the build, but the
        // parser registry still needs a stable credentials-map key.
        BUILTIN_PROVIDER_ID => Some(BUILTIN_PROVIDER_ID),
        _ => None,
    }
}

const CARSI_COOKIE_BUCKET: &str = "carsi";

fn normalize_institution_proxy_prefix(prefix: &str) -> String {
    prefix.trim().trim_end_matches('/').to_string()
}

fn normalize_institution_proxy_type(raw_type: &str, normalized_prefix: &str) -> &'static str {
    // An explicit type always wins: a leftover CARSI SSO prefix must not pop
    // the user's chosen gateway kind back to `carsi` (#1374) — a CARSI entry
    // point is not a gateway URL and would break every rewrite. Prefix
    // inference only disambiguates `auto` (and legacy unknown types).
    if raw_type.eq_ignore_ascii_case("wengine") {
        "wengine"
    } else if raw_type.eq_ignore_ascii_case("carsi") {
        "carsi"
    } else if raw_type.eq_ignore_ascii_case("subdomain") {
        "subdomain"
    } else if raw_type.eq_ignore_ascii_case("ezproxy") {
        "ezproxy"
    } else if agentero_core::features::paper::import::institution_proxy::is_carsi_sso_prefix(
        normalized_prefix,
    ) {
        "carsi"
    } else {
        "auto"
    }
}

fn resolved_institution_proxy_kind(
    raw_type: &str,
    prefix: &str,
) -> agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind {
    let normalized_prefix = normalize_institution_proxy_prefix(prefix);
    let normalized_type = normalize_institution_proxy_type(raw_type, &normalized_prefix);
    agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind::from_setting(
        normalized_type,
    )
}

fn institution_proxy_cookie_bucket(
    kind: agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
    prefix: &str,
) -> Option<String> {
    use agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind;
    if kind == InstitutionProxyKind::Carsi {
        return Some(CARSI_COOKIE_BUCKET.to_string());
    }
    let normalized = normalize_institution_proxy_prefix(prefix);
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn normalize_institution_proxy_cookie_bucket_key(raw: &str) -> String {
    let normalized = normalize_institution_proxy_prefix(raw);
    if normalized.is_empty() {
        return String::new();
    }
    if normalized.eq_ignore_ascii_case(CARSI_COOKIE_BUCKET)
        || agentero_core::features::paper::import::institution_proxy::is_carsi_sso_prefix(
            &normalized,
        )
    {
        CARSI_COOKIE_BUCKET.to_string()
    } else {
        normalized
    }
}

fn target_clear_bucket(
    active_kind: agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind,
    active_prefix: &str,
    target_prefix: Option<&str>,
) -> Option<String> {
    if let Some(raw) = target_prefix {
        let key = normalize_institution_proxy_cookie_bucket_key(raw);
        if !key.is_empty() {
            return Some(key);
        }
    }
    institution_proxy_cookie_bucket(active_kind, active_prefix)
}

/// Replace non-empty secrets with same-length `*` masks.
fn redact_secrets(mut settings: AppSettings) -> AppSettings {
    if !settings.institution_proxy_cookie.trim().is_empty() {
        settings.institution_proxy_cookie =
            mask_translate_api_key(&settings.institution_proxy_cookie);
    }
    for cookie in settings.institution_proxy_cookies.values_mut() {
        if !cookie.trim().is_empty() {
            *cookie = mask_translate_api_key(cookie);
        }
    }
    for cfg in settings.translate.provider_configs.values_mut() {
        if !cfg.api_key.trim().is_empty() {
            cfg.api_key = mask_translate_api_key(&cfg.api_key);
        }
    }
    for cfg in settings.layout.provider_configs.values_mut() {
        if !cfg.api_key.trim().is_empty() {
            cfg.api_key = mask_translate_api_key(&cfg.api_key);
        }
    }
    if !settings.embedding.api_key.trim().is_empty() {
        settings.embedding.api_key = mask_translate_api_key(&settings.embedding.api_key);
    }
    if !settings.mcp_tunnel_api_key.trim().is_empty() {
        settings.mcp_tunnel_api_key = mask_translate_api_key(&settings.mcp_tunnel_api_key);
    }
    if !settings.easy_scholar_key.trim().is_empty() {
        settings.easy_scholar_key = mask_translate_api_key(&settings.easy_scholar_key);
    }
    if !settings.zhihu_access_secret.trim().is_empty() {
        settings.zhihu_access_secret = mask_translate_api_key(&settings.zhihu_access_secret);
    }
    if !settings.decision.api_key.trim().is_empty() {
        settings.decision.api_key = mask_translate_api_key(&settings.decision.api_key);
    }
    if !settings.openreview_cookie.trim().is_empty() {
        settings.openreview_cookie = mask_translate_api_key(&settings.openreview_cookie);
    }
    if !settings.alphaxiv.api_key.trim().is_empty() {
        settings.alphaxiv.api_key = mask_translate_api_key(&settings.alphaxiv.api_key);
    }
    settings
}

/// Apply incoming configs while preserving secrets when the UI sends the mask.
fn merge_secrets(incoming: &mut AppSettings, previous: &AppSettings) {
    let mut merged_cookies = BTreeMap::new();
    for (raw_key, raw_value) in &previous.institution_proxy_cookies {
        let key = normalize_institution_proxy_cookie_bucket_key(raw_key);
        let value = raw_value.trim();
        if !key.is_empty() && !value.is_empty() && !is_translate_api_key_mask(value) {
            merged_cookies.insert(key, value.to_string());
        }
    }
    let prev_kind = resolved_institution_proxy_kind(
        &previous.institution_proxy_type,
        &previous.institution_proxy_prefix,
    );
    let prev_bucket =
        institution_proxy_cookie_bucket(prev_kind, &previous.institution_proxy_prefix);
    let prev_cookie = previous.institution_proxy_cookie.trim();
    if let Some(ref bucket) = prev_bucket {
        if !prev_cookie.is_empty() && !is_translate_api_key_mask(prev_cookie) {
            merged_cookies.insert(bucket.clone(), prev_cookie.to_string());
        }
    }
    for (raw_key, raw_value) in &incoming.institution_proxy_cookies {
        let key = normalize_institution_proxy_cookie_bucket_key(raw_key);
        let value = raw_value.trim();
        if !key.is_empty() && !value.is_empty() && !is_translate_api_key_mask(value) {
            merged_cookies.insert(key, value.to_string());
        }
    }

    let next_kind = resolved_institution_proxy_kind(
        &incoming.institution_proxy_type,
        &incoming.institution_proxy_prefix,
    );
    let next_bucket =
        institution_proxy_cookie_bucket(next_kind, &incoming.institution_proxy_prefix);
    let raw_cookie = incoming.institution_proxy_cookie.trim().to_string();
    let is_mask = is_translate_api_key_mask(&raw_cookie);

    if prev_bucket == next_bucket {
        if is_mask {
            incoming.institution_proxy_cookie = prev_cookie.to_string();
            if let Some(ref bucket) = next_bucket {
                if !prev_cookie.is_empty() && !is_translate_api_key_mask(prev_cookie) {
                    merged_cookies.insert(bucket.clone(), prev_cookie.to_string());
                }
            }
        } else if raw_cookie.is_empty() {
            incoming.institution_proxy_cookie.clear();
            if let Some(ref bucket) = next_bucket {
                merged_cookies.remove(bucket);
            }
        } else {
            incoming.institution_proxy_cookie = raw_cookie.clone();
            if let Some(ref bucket) = next_bucket {
                merged_cookies.insert(bucket.clone(), raw_cookie);
            }
        }
    } else {
        let matches_prev_cookie = !prev_cookie.is_empty() && raw_cookie == prev_cookie;
        if raw_cookie.is_empty() || is_mask || matches_prev_cookie {
            incoming.institution_proxy_cookie = next_bucket
                .as_ref()
                .and_then(|bucket| merged_cookies.get(bucket))
                .cloned()
                .unwrap_or_default();
        } else {
            incoming.institution_proxy_cookie = raw_cookie.clone();
            if let Some(ref bucket) = next_bucket {
                merged_cookies.insert(bucket.clone(), raw_cookie);
            }
        }
    }
    incoming.institution_proxy_cookies = merged_cookies;
    for (id, cfg) in incoming.translate.provider_configs.iter_mut() {
        if is_translate_api_key_mask(&cfg.api_key) {
            if let Some(prev) = previous.translate.provider_configs.get(id) {
                cfg.api_key = prev.api_key.clone();
            } else {
                // Mask with no prior secret → treat as unset.
                cfg.api_key.clear();
            }
        }
    }
    for (id, cfg) in incoming.layout.provider_configs.iter_mut() {
        if is_translate_api_key_mask(&cfg.api_key) {
            if let Some(prev) = previous.layout.provider_configs.get(id) {
                cfg.api_key = prev.api_key.clone();
            } else {
                cfg.api_key.clear();
            }
        }
    }
    if is_translate_api_key_mask(&incoming.embedding.api_key) {
        incoming.embedding.api_key = previous.embedding.api_key.clone();
    }
    if is_translate_api_key_mask(&incoming.mcp_tunnel_api_key) {
        incoming.mcp_tunnel_api_key = previous.mcp_tunnel_api_key.clone();
    }
    if is_translate_api_key_mask(&incoming.easy_scholar_key) {
        incoming.easy_scholar_key = previous.easy_scholar_key.clone();
    }
    if is_translate_api_key_mask(&incoming.zhihu_access_secret) {
        incoming.zhihu_access_secret = previous.zhihu_access_secret.clone();
    }
    if is_translate_api_key_mask(&incoming.decision.api_key) {
        incoming.decision.api_key = previous.decision.api_key.clone();
    }
    if is_translate_api_key_mask(&incoming.openreview_cookie) {
        incoming.openreview_cookie = previous.openreview_cookie.clone();
        // The expiry travels with the cookie so the status cannot claim a
        // fresh credential while the old one is still in place.
        incoming.openreview_cookie_expires_at = previous.openreview_cookie_expires_at;
    } else if incoming.openreview_cookie.trim().is_empty() {
        incoming.openreview_cookie_expires_at = 0;
    }
    // Plaintext never lands through `settings_set`. The validated write path
    // is `update_alphaxiv_auth`. An empty key is an explicit disconnect.
    if is_translate_api_key_mask(&incoming.alphaxiv.api_key) {
        incoming.alphaxiv.api_key = previous.alphaxiv.api_key.clone();
        if incoming.alphaxiv.username.is_empty()
            && incoming.alphaxiv.email.is_empty()
            && incoming.alphaxiv.real_name.is_empty()
        {
            incoming.alphaxiv.username = previous.alphaxiv.username.clone();
            incoming.alphaxiv.email = previous.alphaxiv.email.clone();
            incoming.alphaxiv.real_name = previous.alphaxiv.real_name.clone();
        }
    } else if incoming.alphaxiv.api_key.trim().is_empty() {
        incoming.alphaxiv = AlphaXivSettings::default();
    } else {
        incoming.alphaxiv.api_key = previous.alphaxiv.api_key.clone();
    }
}

/// Cap a translate template and drop placeholders other than
/// `{{targetLang}}` / `{{sourceLang}}` / `{{text}}`. Does not trim.
fn cap_translate_template(raw: &str) -> String {
    agentero_core::features::translate::strip_unknown_translate_placeholders(raw)
        .chars()
        .take(MAX_TRANSLATE_TEMPLATE_CHARS)
        .collect()
}

fn normalize(s: &mut AppSettings) {
    if s.connector_port == 0 {
        s.connector_port = default_connector_port();
    }
    if s.mcp_port == 0 {
        s.mcp_port = default_mcp_port();
    }
    s.mcp_tunnel_id = s
        .mcp_tunnel_id
        .split_whitespace()
        .collect::<String>()
        .to_ascii_lowercase();
    s.mcp_tunnel_api_key = s.mcp_tunnel_api_key.trim().to_string();
    s.easy_scholar_key = s.easy_scholar_key.trim().to_string();
    s.easy_scholar_ranks = normalize_easy_scholar_ranks(&s.easy_scholar_ranks);
    s.zhihu_access_secret = s.zhihu_access_secret.trim().to_string();
    s.decision.api_key = s.decision.api_key.trim().to_string();
    let provider = s.decision.provider.trim().to_ascii_lowercase();
    s.decision.provider = if provider.is_empty() {
        default_decision_provider()
    } else {
        provider
    };
    let decision_url = s.decision.base_url.trim().trim_end_matches('/');
    // Public System One presets backfill their canonical endpoint; Clef/OpenAI/custom
    // keep whatever the user typed (empty = not configured yet).
    s.decision.base_url = if decision_url.is_empty() && s.decision.provider == "jev" {
        default_decision_base_url()
    } else if decision_url.is_empty() && s.decision.provider == "vllm-sr" {
        "https://app.vllm-sr.ai/v1/systemone".to_string()
    } else {
        decision_url.to_string()
    };
    s.decision.model = s.decision.model.trim().to_string();
    if s.decision.model.is_empty() && s.decision.provider == "jev" {
        s.decision.model = default_decision_model();
    } else if s.decision.model.is_empty() && s.decision.provider == "vllm-sr" {
        s.decision.model = "vllm-sr/d3-ultra".to_string();
    }
    if !SMART_HIGHLIGHT_CONCURRENCY_CHOICES.contains(&s.decision.smart_highlight_concurrency) {
        s.decision.smart_highlight_concurrency = default_smart_highlight_concurrency();
    }
    if !SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES.contains(&s.decision.smart_highlight_question_limit)
    {
        s.decision.smart_highlight_question_limit = default_smart_highlight_question_limit();
    }
    s.decision.smart_highlight_timeout_secs = s.decision.smart_highlight_timeout_secs.clamp(
        SMART_HIGHLIGHT_TIMEOUT_MIN_SECS,
        SMART_HIGHLIGHT_TIMEOUT_MAX_SECS,
    );
    if s.batch_import_concurrency < 1 || s.batch_import_concurrency > 10 {
        s.batch_import_concurrency = default_batch_import_concurrency();
    }
    if !matches!(
        s.translate.dictionary.mode.as_str(),
        "auto" | "offline-first" | "off"
    ) {
        s.translate.dictionary.mode = default_dictionary_mode();
    }
    s.translate.pdf_translation_background = s
        .translate
        .pdf_translation_background
        .take()
        .filter(|color| {
            color.len() == 7
                && color.starts_with('#')
                && color.bytes().skip(1).all(|byte| byte.is_ascii_hexdigit())
        })
        .map(|color| color.to_ascii_uppercase());
    if s.translate.auto_translate_import_concurrency < 1
        || s.translate.auto_translate_import_concurrency > MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY
    {
        s.translate.auto_translate_import_concurrency = default_auto_translate_import_concurrency();
    }
    s.network_proxy_url = s.network_proxy_url.trim().to_string();
    if s.network_proxy_url.is_empty() {
        s.network_proxy_url = default_network_proxy_url();
    }
    s.institution_proxy_prefix = normalize_institution_proxy_prefix(&s.institution_proxy_prefix);
    s.institution_proxy_cookie = s.institution_proxy_cookie.trim().to_string();
    s.institution_proxy_type =
        normalize_institution_proxy_type(&s.institution_proxy_type, &s.institution_proxy_prefix)
            .to_string();
    let mut normalized_cookies = BTreeMap::new();
    for (raw_key, raw_value) in std::mem::take(&mut s.institution_proxy_cookies) {
        let key = normalize_institution_proxy_cookie_bucket_key(&raw_key);
        let value = raw_value.trim();
        if !key.is_empty() && !value.is_empty() && !is_translate_api_key_mask(value) {
            normalized_cookies.insert(key, value.to_string());
        }
    }
    let kind = agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind::from_setting(
        &s.institution_proxy_type,
    );
    if let Some(bucket) = institution_proxy_cookie_bucket(kind, &s.institution_proxy_prefix) {
        if !s.institution_proxy_cookie.is_empty()
            && !is_translate_api_key_mask(&s.institution_proxy_cookie)
        {
            normalized_cookies.insert(bucket, s.institution_proxy_cookie.clone());
        } else if s.institution_proxy_cookie.is_empty() {
            if let Some(saved) = normalized_cookies.get(&bucket) {
                s.institution_proxy_cookie = saved.clone();
            }
        }
    }
    s.institution_proxy_cookies = normalized_cookies;
    // Keep the core download fallback in sync on both load and set paths.
    agentero_core::features::paper::import::institution_proxy::set_institution_proxy(
        kind,
        &s.institution_proxy_prefix,
        &s.institution_proxy_cookie,
    );
    s.alphaxiv.api_key = s.alphaxiv.api_key.trim().to_string();
    s.alphaxiv.username = s.alphaxiv.username.trim().to_string();
    s.alphaxiv.email = s.alphaxiv.email.trim().to_string();
    s.alphaxiv.real_name = s.alphaxiv.real_name.trim().to_string();
    if s.alphaxiv.api_key.is_empty() {
        s.alphaxiv.username.clear();
        s.alphaxiv.email.clear();
        s.alphaxiv.real_name.clear();
    }
    s.openreview_cookie = agentero_core::features::paper::import::openreview::verification_cookies(
        &s.openreview_cookie,
    );
    s.openreview_cookie_expires_at = if s.openreview_cookie.is_empty() {
        0
    } else {
        s.openreview_cookie_expires_at.max(0)
    };
    agentero_core::features::paper::import::openreview::set_openreview_cookie(&s.openreview_cookie);

    const LABEL_MODES: &[&str] = &["title-author", "title", "author-year-title", "folder"];
    if !LABEL_MODES.contains(&s.paper_tree_label_mode.as_str()) {
        s.paper_tree_label_mode = default_paper_tree_label_mode();
    }
    const SORT_MODES: &[&str] = &[
        "folder",
        "title",
        "author",
        "year-desc",
        "year-asc",
        "added-desc",
    ];
    if !SORT_MODES.contains(&s.paper_tree_sort_mode.as_str()) {
        s.paper_tree_sort_mode = default_paper_tree_sort_mode();
    }
    const NOTE_MODES: &[&str] = &["standard", "title-only", "blank", "custom"];
    if !NOTE_MODES.contains(&s.paper_note_mode.as_str()) {
        s.paper_note_mode = default_paper_note_mode();
    }
    const AUTO_UPDATE_INTERNAL_LINKS: &[&str] = &["ask", "always"];
    if !AUTO_UPDATE_INTERNAL_LINKS.contains(&s.auto_update_internal_links.as_str()) {
        s.auto_update_internal_links = default_auto_update_internal_links();
    }
    // Unknown ids are kept: the launch path falls back to the system default,
    // and the settings pane can still show the saved app as unavailable.
    s.terminal_app = s.terminal_app.trim().to_ascii_lowercase();
    const PDF_SCROLL_STRATEGIES: &[&str] = &["vertical", "horizontal", "paginated"];
    if !PDF_SCROLL_STRATEGIES.contains(&s.pdf_scroll_strategy.as_str()) {
        s.pdf_scroll_strategy = default_pdf_scroll_strategy();
    }
    const PDF_SPREAD_MODES: &[&str] = &["none", "odd", "even"];
    if !PDF_SPREAD_MODES.contains(&s.pdf_spread_mode.as_str()) {
        s.pdf_spread_mode = default_pdf_spread_mode();
    }
    if !["hover", "always", "hidden"].contains(&s.pdf_translate_tab.as_str()) {
        s.pdf_translate_tab = default_pdf_translate_tab();
    }
    if !["rail", "gutter"].contains(&s.pdf_comment_display.as_str()) {
        s.pdf_comment_display = default_pdf_comment_display();
    }

    // Library columns: drop unknown/duplicate keys, append missing ones
    // with their default visibility, and keep `title` visible.
    let mut seen: Vec<String> = Vec::new();
    let mut cols: Vec<LibraryColumnPref> = Vec::new();
    for col in s.library_columns.drain(..) {
        // `year` became a full publication date; keep the saved position.
        let key = if col.key == "year" {
            "date".to_string()
        } else {
            col.key
        };
        let is_custom_prop = key.starts_with("prop:");
        if !LIBRARY_COLUMN_KEYS.contains(&key.as_str()) && !is_custom_prop {
            continue;
        }
        if seen.iter().any(|k| k == &key) {
            continue;
        }
        seen.push(key.clone());
        let date_format = if key == "date" && col.date_format.as_deref() == Some("year") {
            Some("year".to_string())
        } else {
            None
        };
        cols.push(LibraryColumnPref {
            key,
            visible: col.visible,
            width_rem: col
                .width_rem
                .filter(|w| w.is_finite() && *w > 0.0)
                .map(|w| w.clamp(5.0, 120.0)),
            date_format,
        });
    }
    for fallback in default_library_columns() {
        if !seen.iter().any(|key| key == &fallback.key) {
            cols.push(fallback);
        }
    }
    for col in cols.iter_mut() {
        if col.key == "title" {
            col.visible = true;
        }
    }
    s.library_columns = cols;

    const THEMES: &[&str] = &["system", "light", "dark"];
    if !THEMES.contains(&s.theme.as_str()) {
        s.theme = default_theme();
    }
    s.ui_theme = s.ui_theme.trim().to_string();
    if s.ui_theme.is_empty() {
        s.ui_theme = default_ui_theme();
    }
    const LOCALES: &[&str] = &["system", "en", "zh-CN"];
    if !LOCALES.contains(&s.locale.as_str()) {
        s.locale = default_locale();
    }
    if s.editor_font_size < 10 || s.editor_font_size > 32 {
        s.editor_font_size = default_editor_font_size();
    }
    if !(12..=20).contains(&s.wiki_embed_font_size) {
        s.wiki_embed_font_size = default_wiki_embed_font_size();
    }
    s.markdown_max_width = normalize_markdown_max_width(s.markdown_max_width);
    s.interface_font_family = normalize_font_family_value(&s.interface_font_family);
    s.text_font_family = normalize_font_family_value(&s.text_font_family);
    s.mono_font_family = normalize_font_family_value(&s.mono_font_family);
    // Migrate deprecated editorFontFamily preset into textFontFamily once.
    let legacy = normalize_font_family_value(&s.editor_font_family);
    if s.text_font_family.is_empty() && !legacy.is_empty() {
        s.text_font_family = legacy;
    }
    s.editor_font_family.clear();
    if !s.editor_line_height.is_finite() || s.editor_line_height < 1.4 || s.editor_line_height > 2.0
    {
        s.editor_line_height = default_editor_line_height();
    } else {
        // Snap to 0.1 steps to match the frontend slider.
        s.editor_line_height = (s.editor_line_height * 10.0).round() / 10.0;
    }
    if !s.ui_scale.is_finite() {
        s.ui_scale = default_ui_scale();
    } else {
        s.ui_scale = (s.ui_scale.clamp(0.5, 2.0) * 100.0).round() / 100.0;
    }
    const PERMS: &[&str] = &["restricted", "ask", "auto"];
    if !PERMS.contains(&s.agent_permission_mode.as_str()) {
        s.agent_permission_mode = default_permission_mode();
    }
    const AI_LANGS: &[&str] = &["auto", "en", "zh-CN"];
    if !AI_LANGS.contains(&s.ai_response_language.as_str()) {
        s.ai_response_language = default_ai_response_language();
    }

    s.pdf_ask.agent_id = s.pdf_ask.agent_id.trim().to_string();
    s.pdf_ask.model_id = s.pdf_ask.model_id.trim().to_string();
    s.paper_reader.agent_id = s.paper_reader.agent_id.trim().to_string();
    s.paper_reader.model_id = s.paper_reader.model_id.trim().to_string();

    // Keep trailing slashes on base_url (same reason as translate/layout configs):
    // normalize runs on every save and echoes back into the settings UI.
    s.embedding.base_url = s.embedding.base_url.trim().to_string();
    s.embedding.api_key = s.embedding.api_key.trim().to_string();
    s.embedding.model = s.embedding.model.trim().to_string();
    s.embedding.source = resolve_embedding_source(&s.embedding);

    normalize_translate_provider_configs(&mut s.translate.provider_configs);
    s.translate.agent_id = s.translate.agent_id.trim().to_string();
    s.translate.model_id = s.translate.model_id.trim().to_string();
    const TR_TARGETS: &[&str] = &["ui", "en", "zh-CN"];
    if !TR_TARGETS.contains(&s.translate.target_lang.as_str()) {
        s.translate.target_lang = default_translate_target();
    }
    if s.translate.source_lang != "auto" {
        s.translate.source_lang = default_translate_source();
    }
    // Cap hand-edited oversized prompts and drop unknown `{{…}}` tokens. The
    // value is echoed to a billed API on every request. No trim: leading
    // whitespace may be intentional (the settings UI trims on blur).
    s.translate.custom_prompt = cap_translate_template(&s.translate.custom_prompt);
    s.translate.custom_system = cap_translate_template(&s.translate.custom_system);
    s.translate.custom_user = cap_translate_template(&s.translate.custom_user);

    if !LAYOUT_BACKENDS.contains(&s.layout.backend.as_str()) {
        s.layout.backend = default_layout_backend();
    }
    // The whitelist is what makes a selection stick: normalize runs on every
    // save, so an unlisted parser backend is silently reset and persisted.
    if !PARSER_BACKENDS.contains(&s.layout.parser_backend.as_str()) {
        s.layout.parser_backend = default_parser_backend();
    }
    normalize_layout_provider_configs(&mut s.layout.provider_configs);
    s.dismissed_reminders =
        normalize_dismissed_reminders(std::mem::take(&mut s.dismissed_reminders));
}

/// Known config-reminder ids; anything else is dropped so a hand-edited file
/// cannot smuggle stale ids into the frontend.
const DISMISSED_REMINDER_IDS: &[&str] = &["layout-local-model", "network-proxy"];

fn normalize_dismissed_reminders(raw: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in raw {
        let id = id.trim();
        if id.is_empty() || !DISMISSED_REMINDER_IDS.contains(&id) || out.iter().any(|k| k == id) {
            continue;
        }
        out.push(id.to_string());
    }
    out
}

/// Migration rule for `EmbeddingSettings::source`: an explicit value wins,
/// otherwise any populated BYOK field (an all-`*` mask counts as populated)
/// implies a custom endpoint. An all-empty triple uses the built-in endpoint
/// only in builds that actually carry the compiled-in key; source builds without
/// that key fall back to `custom` so the settings UI does not show an unusable
/// built-in provider.
fn resolve_embedding_source(settings: &EmbeddingSettings) -> String {
    let explicit = settings.source.trim().to_ascii_lowercase();
    if explicit == EMBEDDING_SOURCE_BUILTIN || explicit == EMBEDDING_SOURCE_CUSTOM {
        return explicit;
    }
    let configured = !settings.base_url.trim().is_empty()
        || !settings.api_key.trim().is_empty()
        || !settings.model.trim().is_empty();
    if configured || !builtin::available() {
        EMBEDDING_SOURCE_CUSTOM.to_string()
    } else {
        EMBEDDING_SOURCE_BUILTIN.to_string()
    }
}

/// Anything but an explicit custom endpoint uses the built-in gateway — but
/// only when this build actually carries a key, so a build without one keeps
/// the stored-values behaviour (and `recommend.no_embedding`).
fn embedding_uses_builtin(settings: &EmbeddingSettings) -> bool {
    settings.source.trim() != EMBEDDING_SOURCE_CUSTOM && builtin::available()
}

fn normalize_layout_provider_configs(configs: &mut HashMap<String, LayoutProviderConfig>) {
    const PROVIDERS: &[&str] = &["paddle", "mineru", "llamaparse", "openaiCompatible"];
    configs.retain(|k, _| PROVIDERS.contains(&k.as_str()));
    for cfg in configs.values_mut() {
        cfg.api_key = cfg.api_key.trim().to_string();
        // Keep trailing slashes (same reason as translate configs): normalize
        // runs on every save and echoes back into the settings UI.
        cfg.base_url = cfg.base_url.trim().to_string();
        cfg.model = cfg.model.trim().to_string();
        cfg.prompt = cfg.prompt.trim().to_string();
        cfg.language = cfg.language.trim().to_string();
        if !MINERU_LANGUAGES.contains(&cfg.language.as_str()) {
            cfg.language = "ch".to_string();
        }
    }
}

fn normalize_translate_provider_configs(configs: &mut HashMap<String, TranslateProviderConfig>) {
    const COMMERCIAL: &[&str] = &["deepl", "openaiCompatible"];
    configs.retain(|k, _| COMMERCIAL.contains(&k.as_str()));
    for cfg in configs.values_mut() {
        cfg.api_key = cfg.api_key.trim().to_string();
        // Keep trailing slashes: this runs on every save and the result is
        // echoed back into the settings UI, so stripping "/" would make it
        // impossible to type paths like ".../v1". Endpoints trim on use.
        cfg.base_url = cfg.base_url.trim().to_string();
        cfg.model = cfg.model.trim().to_string();
        if cfg.concurrency < 1 || cfg.concurrency > MAX_TRANSLATE_CONCURRENCY {
            cfg.concurrency = default_translate_concurrency();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn captured_proxy_cookie_updates_only_matching_gateway() {
        use agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind::EzProxy;

        let dir = tempfile::tempdir().unwrap();
        let store = AppSettingsStore {
            inner: Mutex::new(AppSettings {
                institution_proxy_type: "ezproxy".into(),
                institution_proxy_prefix: "https://vpn.example.edu".into(),
                institution_proxy_cookie: "old=1".into(),
                theme: "dark".into(),
                ..AppSettings::default()
            }),
            path: dir.path().join("settings.json"),
            listeners: Mutex::new(Vec::new()),
        };
        assert!(store
            .update_institution_proxy_cookie(EzProxy, "https://other.example.edu", "wrong=1".into())
            .unwrap()
            .is_none());
        assert!(store.update_institution_proxy_cookie(
            agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind::Wengine,
            "https://vpn.example.edu", "wrong=1".into()
        ).unwrap().is_none());
        let redacted = store
            .update_institution_proxy_cookie(EzProxy, "https://vpn.example.edu", "fresh=1".into())
            .unwrap()
            .unwrap();
        assert_eq!(redacted.institution_proxy_cookie, "*******");
        let (saved, _) = read_file(&store.path);
        assert_eq!(saved.institution_proxy_cookie, "fresh=1");
        assert_eq!(saved.theme, "dark");

        let cleared = store.clear_institution_proxy_cookie(None).unwrap();
        assert_eq!(cleared.institution_proxy_cookie, "");
        assert!(cleared.institution_proxy_cookies.is_empty());
        assert_eq!(cleared.institution_proxy_prefix, "https://vpn.example.edu");
        assert_eq!(cleared.institution_proxy_type, "ezproxy");
        let (saved_after_clear, _) = read_file(&store.path);
        assert_eq!(saved_after_clear.institution_proxy_cookie, "");
        assert!(saved_after_clear.institution_proxy_cookies.is_empty());
        assert_eq!(
            saved_after_clear.institution_proxy_prefix,
            "https://vpn.example.edu"
        );
        assert_eq!(saved_after_clear.theme, "dark");
    }

    #[test]
    fn institution_proxy_cookies_persist_across_gateway_switches_and_clear_isolates_buckets() {
        use agentero_core::features::paper::import::institution_proxy::InstitutionProxyKind::{
            Carsi, Wengine,
        };

        let dir = tempfile::tempdir().unwrap();
        let store = AppSettingsStore {
            inner: Mutex::new(AppSettings {
                institution_proxy_type: "wengine".into(),
                institution_proxy_prefix: "https://webvpn.zju.edu.cn".into(),
                ..AppSettings::default()
            }),
            path: dir.path().join("settings.json"),
            listeners: Mutex::new(Vec::new()),
        };

        // 1. Log into institution A (ZJU).
        let after_a = store
            .update_institution_proxy_cookie(
                Wengine,
                "https://webvpn.zju.edu.cn",
                "wengine_vpn_ticket=zju-1".into(),
            )
            .unwrap()
            .unwrap();
        assert!(is_translate_api_key_mask(&after_a.institution_proxy_cookie));
        assert!(after_a
            .institution_proxy_cookies
            .get("https://webvpn.zju.edu.cn")
            .is_some_and(|v| is_translate_api_key_mask(v)));

        // 2. Switch to institution B (PKU) with empty incoming cookie -> B starts empty, A is kept.
        let mut to_b = after_a.clone();
        to_b.institution_proxy_prefix = "https://webvpn.pku.edu.cn/".into();
        to_b.institution_proxy_cookie.clear();
        let after_to_b = store.set(to_b).unwrap();
        assert_eq!(
            after_to_b.institution_proxy_prefix,
            "https://webvpn.pku.edu.cn"
        );
        assert_eq!(after_to_b.institution_proxy_cookie, "");
        assert!(after_to_b
            .institution_proxy_cookies
            .contains_key("https://webvpn.zju.edu.cn"));

        // Log into institution B (PKU).
        let after_b = store
            .update_institution_proxy_cookie(
                Wengine,
                "https://webvpn.pku.edu.cn",
                "wengine_vpn_ticket=pku-2".into(),
            )
            .unwrap()
            .unwrap();
        assert!(is_translate_api_key_mask(&after_b.institution_proxy_cookie));

        // 3. Switch back to institution A -> A's cookie is hydrated automatically.
        let mut back_to_a = after_b.clone();
        back_to_a.institution_proxy_prefix = "https://webvpn.zju.edu.cn".into();
        back_to_a.institution_proxy_cookie.clear();
        let hydrated_a = store.set(back_to_a).unwrap();
        assert_eq!(
            hydrated_a.institution_proxy_cookie,
            mask_translate_api_key("wengine_vpn_ticket=zju-1")
        );
        assert_eq!(
            store.institution_proxy(),
            Some((
                Wengine,
                "https://webvpn.zju.edu.cn".into(),
                "wengine_vpn_ticket=zju-1".into()
            ))
        );

        // 4. Switching auto <-> wengine on the same gateway preserves the cookie.
        let mut to_auto = hydrated_a.clone();
        to_auto.institution_proxy_type = "auto".into();
        let after_auto = store.set(to_auto).unwrap();
        assert_eq!(after_auto.institution_proxy_type, "auto");
        assert_eq!(
            after_auto.institution_proxy_cookie,
            mask_translate_api_key("wengine_vpn_ticket=zju-1")
        );
        assert_eq!(
            store.institution_proxy().map(|(_, _, cookie)| cookie),
            Some("wengine_vpn_ticket=zju-1".into())
        );

        // 5. Gateway <-> CARSI isolation: switching to CARSI does not leak ZJU's cookie.
        let mut to_carsi = after_auto.clone();
        to_carsi.institution_proxy_type = "carsi".into();
        // Even if the caller forgets to clear the masked gateway cookie, CARSI starts empty.
        let after_carsi = store.set(to_carsi).unwrap();
        assert_eq!(after_carsi.institution_proxy_type, "carsi");
        assert_eq!(after_carsi.institution_proxy_cookie, "");

        let mut carsi_acm = after_carsi.clone();
        carsi_acm.institution_proxy_prefix = "https://dl.acm.org/action/ssostart".into();
        store.set(carsi_acm).unwrap();
        let carsi_cookie = r#"{"dl.acm.org":"_shibsession_1=abc"}"#;
        store
            .update_institution_proxy_cookie(
                Carsi,
                "https://dl.acm.org/action/ssostart",
                carsi_cookie.into(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            store.institution_proxy_cookie_for(
                Carsi,
                "https://ieeexplore.ieee.org/servlet/wayf.jsp"
            ),
            carsi_cookie
        );

        // Switch back to ZJU -> ZJU cookie restored, CARSI preserved in map.
        let mut back_to_zju = store.get().unwrap().settings;
        back_to_zju.institution_proxy_type = "wengine".into();
        back_to_zju.institution_proxy_prefix = "https://webvpn.zju.edu.cn".into();
        back_to_zju.institution_proxy_cookie.clear();
        let restored_zju = store.set(back_to_zju).unwrap();
        assert_eq!(
            restored_zju.institution_proxy_cookie,
            mask_translate_api_key("wengine_vpn_ticket=zju-1")
        );
        assert_eq!(
            store.institution_proxy_cookie_for(Carsi, "https://dl.acm.org/action/ssostart"),
            carsi_cookie
        );

        // 6. Clear B while A is active: only B is removed, A and CARSI survive.
        let after_clear_b = store
            .clear_institution_proxy_cookie(Some("https://webvpn.pku.edu.cn"))
            .unwrap();
        assert!(!after_clear_b
            .institution_proxy_cookies
            .contains_key("https://webvpn.pku.edu.cn"));
        assert!(after_clear_b
            .institution_proxy_cookies
            .contains_key("https://webvpn.zju.edu.cn"));
        assert!(after_clear_b
            .institution_proxy_cookies
            .contains_key("carsi"));
        assert_eq!(
            store.institution_proxy().map(|(_, _, c)| c),
            Some("wengine_vpn_ticket=zju-1".into())
        );

        // Switch to USTC (unlogged) and clear active USTC: ZJU and CARSI still survive.
        let mut to_ustc = after_clear_b.clone();
        to_ustc.institution_proxy_prefix = "https://wvpn.ustc.edu.cn".into();
        to_ustc.institution_proxy_cookie.clear();
        store.set(to_ustc).unwrap();
        let after_clear_ustc = store
            .clear_institution_proxy_cookie(Some("https://wvpn.ustc.edu.cn"))
            .unwrap();
        assert_eq!(after_clear_ustc.institution_proxy_cookie, "");
        assert!(after_clear_ustc
            .institution_proxy_cookies
            .contains_key("https://webvpn.zju.edu.cn"));
        assert!(after_clear_ustc
            .institution_proxy_cookies
            .contains_key("carsi"));

        // Clear CARSI by switching to CARSI and passing None -> ZJU still survives.
        let mut to_carsi_again = after_clear_ustc.clone();
        to_carsi_again.institution_proxy_type = "carsi".into();
        to_carsi_again.institution_proxy_cookie.clear();
        let hydrated_carsi = store.set(to_carsi_again).unwrap();
        assert_eq!(
            hydrated_carsi.institution_proxy_cookie,
            mask_translate_api_key(carsi_cookie)
        );
        let after_clear_carsi = store.clear_institution_proxy_cookie(None).unwrap();
        assert_eq!(after_clear_carsi.institution_proxy_cookie, "");
        assert!(!after_clear_carsi
            .institution_proxy_cookies
            .contains_key("carsi"));
        assert!(after_clear_carsi
            .institution_proxy_cookies
            .contains_key("https://webvpn.zju.edu.cn"));
    }

    #[test]
    fn explicit_gateway_type_survives_leftover_carsi_prefix() {
        // #1374 symptom 3: switching CARSI -> WebVPN stored a gateway type
        // next to the leftover publisher SSO prefix, and the prefix check
        // popped the type back to `carsi`, silently disabling the gateway.
        let acm_sso = "https://dl.acm.org/action/ssostart";
        assert_eq!(
            normalize_institution_proxy_type("subdomain", acm_sso),
            "subdomain"
        );
        assert_eq!(
            normalize_institution_proxy_type("ezproxy", acm_sso),
            "ezproxy"
        );
        assert_eq!(normalize_institution_proxy_type("auto", acm_sso), "carsi");
        assert_eq!(normalize_institution_proxy_type("carsi", acm_sso), "carsi");
        // The inference still picks carsi up for `auto`, and keeps resolving
        // plain gateway prefixes to auto.
        assert_eq!(
            normalize_institution_proxy_type("auto", "https://webvpn.example.edu"),
            "auto"
        );
        assert_eq!(normalize_institution_proxy_type("", ""), "auto");
    }

    #[test]
    fn institution_proxy_cookies_redaction_roundtrip_and_legacy_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");

        // Legacy settings.json with only single `institutionProxyCookie` backfills the map on load.
        fs::write(
            &path,
            serde_json::json!({
                "institutionProxyType": "wengine",
                "institutionProxyPrefix": "https://webvpn.zju.edu.cn/",
                "institutionProxyCookie": "wengine_vpn_ticket=legacy-zju"
            })
            .to_string(),
        )
        .unwrap();
        let (loaded, existed) = read_file(&path);
        assert!(existed);
        assert_eq!(loaded.institution_proxy_prefix, "https://webvpn.zju.edu.cn");
        assert_eq!(
            loaded
                .institution_proxy_cookies
                .get("https://webvpn.zju.edu.cn")
                .map(String::as_str),
            Some("wengine_vpn_ticket=legacy-zju")
        );

        let store = AppSettingsStore {
            inner: Mutex::new(loaded),
            path: path.clone(),
            listeners: Mutex::new(Vec::new()),
        };

        // Sending redacted snapshot or an empty map from a partial client must never clobber saved cookies.
        let mut echoed = store.get().unwrap().settings;
        assert!(is_translate_api_key_mask(&echoed.institution_proxy_cookie));
        echoed.theme = "dark".into();
        store.set(echoed).unwrap();
        let (saved, _) = read_file(&path);
        assert_eq!(
            saved.institution_proxy_cookie,
            "wengine_vpn_ticket=legacy-zju"
        );
        assert_eq!(
            saved
                .institution_proxy_cookies
                .get("https://webvpn.zju.edu.cn")
                .map(String::as_str),
            Some("wengine_vpn_ticket=legacy-zju")
        );

        let mut empty_map_caller = store.get().unwrap().settings;
        empty_map_caller.institution_proxy_cookies.clear();
        empty_map_caller.institution_proxy_prefix = "https://webvpn.pku.edu.cn".into();
        empty_map_caller.institution_proxy_cookie = "wengine_vpn_ticket=fresh-pku".into();
        store.set(empty_map_caller).unwrap();
        let (saved_both, _) = read_file(&path);
        assert_eq!(
            saved_both.institution_proxy_cookie,
            "wengine_vpn_ticket=fresh-pku"
        );
        assert_eq!(
            saved_both
                .institution_proxy_cookies
                .get("https://webvpn.zju.edu.cn")
                .map(String::as_str),
            Some("wengine_vpn_ticket=legacy-zju")
        );
        assert_eq!(
            saved_both
                .institution_proxy_cookies
                .get("https://webvpn.pku.edu.cn")
                .map(String::as_str),
            Some("wengine_vpn_ticket=fresh-pku")
        );

        // Explicit empty cookie in the same bucket clears only the active bucket.
        let mut clear_pku = store.get().unwrap().settings;
        clear_pku.institution_proxy_cookie.clear();
        store.set(clear_pku).unwrap();
        let (after_clear_pku, _) = read_file(&path);
        assert_eq!(after_clear_pku.institution_proxy_cookie, "");
        assert!(!after_clear_pku
            .institution_proxy_cookies
            .contains_key("https://webvpn.pku.edu.cn"));
        assert_eq!(
            after_clear_pku
                .institution_proxy_cookies
                .get("https://webvpn.zju.edu.cn")
                .map(String::as_str),
            Some("wengine_vpn_ticket=legacy-zju")
        );
    }

    #[test]
    fn captured_openreview_cookie_is_masked_but_kept_across_echoes() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppSettingsStore {
            inner: Mutex::new(AppSettings {
                openreview_cookie: "old=1".into(),
                openreview_cookie_expires_at: 1,
                theme: "dark".into(),
                ..AppSettings::default()
            }),
            path: dir.path().join("settings.json"),
            listeners: Mutex::new(Vec::new()),
        };
        let snapshot = store
            .update_openreview_auth("openreview.clearanceToken=fresh".into(), 1_800_000_000)
            .unwrap()
            .expect("settings snapshot");
        // The WebView only sees the mask; the durable file keeps the cookie.
        assert!(is_translate_api_key_mask(&snapshot.openreview_cookie));
        assert_eq!(snapshot.openreview_cookie_expires_at, 1_800_000_000);
        let (saved, _) = read_file(&store.path);
        assert_eq!(saved.openreview_cookie, "openreview.clearanceToken=fresh");
        assert_eq!(saved.openreview_cookie_expires_at, 1_800_000_000);
        assert_eq!(saved.theme, "dark");

        // A later settings write echoes the mask; the real cookie must survive.
        let mut echoed = saved.clone();
        echoed.openreview_cookie = mask_translate_api_key("openreview.clearanceToken=fresh");
        store.set(echoed).unwrap();
        let (saved, _) = read_file(&store.path);
        assert_eq!(saved.openreview_cookie, "openreview.clearanceToken=fresh");
        assert_eq!(saved.openreview_cookie_expires_at, 1_800_000_000);
    }

    #[test]
    fn roundtrip_defaults() {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("agentero-settings-test-{n}"));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("settings.json");
        let s = AppSettings::default();
        persist(&path, &s).expect("write");
        let (loaded, existed) = read_file(&path);
        assert!(existed);
        assert_eq!(loaded.theme, "system");
        assert_eq!(loaded.auto_update_internal_links, "ask");
        assert_eq!(loaded.paper_note_mode, "standard");
        assert!(!loaded.vim_mode);
        assert!(!loaded.onboarding_done);
        assert!(!loaded.feature_tour_done);
        // Persisted wire shape is camelCase: the settings window sends
        // `vimMode` and expects it back, otherwise the switch snaps back on.
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(json["vimMode"], serde_json::json!(false));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shortcut_overrides_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut settings = AppSettings::default();
        settings.shortcut_overrides.insert(
            "workspace.search".into(),
            Some(ShortcutBinding {
                key: "K".into(),
                meta: Some(true),
                ctrl: Some(false),
                alt: Some(true),
                shift: Some(true),
            }),
        );
        settings
            .shortcut_overrides
            .insert("workspace.close".into(), None);
        settings.shortcut_overrides.insert(
            "future.command".into(),
            Some(ShortcutBinding {
                key: "F12".into(),
                ..Default::default()
            }),
        );
        persist(&path, &settings).expect("write");
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(json["shortcutOverrides"]["workspace.close"].is_null());
        assert_eq!(json["shortcutOverrides"]["workspace.search"]["ctrl"], false);
        assert_eq!(
            json["shortcutOverrides"]["future.command"],
            serde_json::json!({"key": "F12"})
        );
        let (loaded, existed) = read_file(&path);
        assert!(existed);
        assert_eq!(loaded.shortcut_overrides, settings.shortcut_overrides);
    }

    #[test]
    fn legacy_settings_default_to_empty_shortcut_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, r#"{"theme":"dark","locale":"zh-CN"}"#).unwrap();
        let (loaded, existed) = read_file(&path);
        assert!(existed);
        assert!(loaded.shortcut_overrides.is_empty());
        assert_eq!(loaded.theme, "dark");
        assert_eq!(loaded.locale, "zh-CN");
    }

    #[test]
    fn onboarding_flags_roundtrip() {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("agentero-settings-onboarding-{n}"));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("settings.json");
        let s = AppSettings {
            onboarding_done: true,
            feature_tour_done: true,
            ..AppSettings::default()
        };
        persist(&path, &s).expect("write");
        let raw = fs::read_to_string(&path).expect("read json");
        let json: serde_json::Value = serde_json::from_str(&raw).expect("parse json");
        assert_eq!(json["onboardingDone"], true);
        assert_eq!(json["featureTourDone"], true);
        let (loaded, existed) = read_file(&path);
        assert!(existed);
        assert!(loaded.onboarding_done);
        assert!(loaded.feature_tour_done);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_onboarding_flags_default_false() {
        let json = r#"{"theme":"dark"}"#;
        let s: AppSettings = serde_json::from_str(json).expect("deserialize");
        assert!(!s.onboarding_done);
        assert!(!s.feature_tour_done);
        assert_eq!(s.theme, "dark");
    }

    #[test]
    fn dismissed_reminders_whitelist() {
        let mut s = AppSettings {
            dismissed_reminders: vec![
                "layout-local-model".into(),
                "unknown".into(),
                "layout-local-model".into(),
                "  network-proxy ".into(),
            ],
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(
            s.dismissed_reminders,
            vec!["layout-local-model", "network-proxy"]
        );
    }

    #[test]
    fn redact_and_merge_api_keys() {
        let mut previous = AppSettings::default();
        previous.translate.provider_configs.insert(
            "deepl".into(),
            TranslateProviderConfig {
                api_key: "sk-secret".into(),
                ..Default::default()
            },
        );

        let redacted = redact_secrets(previous.clone());
        assert_eq!(
            redacted
                .translate
                .provider_configs
                .get("deepl")
                .map(|c| c.api_key.as_str()),
            Some("*********") // "sk-secret".chars().count()
        );
        assert!(is_translate_api_key_mask("*********"));
        assert!(!is_translate_api_key_mask("sk-secret"));

        let mut incoming = redacted;
        merge_secrets(&mut incoming, &previous);
        assert_eq!(
            incoming
                .translate
                .provider_configs
                .get("deepl")
                .map(|c| c.api_key.as_str()),
            Some("sk-secret")
        );

        // Explicit empty clears the secret.
        incoming
            .translate
            .provider_configs
            .get_mut("deepl")
            .unwrap()
            .api_key
            .clear();
        merge_secrets(&mut incoming, &previous);
        assert_eq!(
            incoming
                .translate
                .provider_configs
                .get("deepl")
                .map(|c| c.api_key.as_str()),
            Some("")
        );

        // MCP tunnel runtime key follows the same mask round-trip.
        let mut with_tunnel = AppSettings {
            mcp_tunnel_id: " Tunnel_ABC ".into(),
            mcp_tunnel_api_key: "  sk-tunnel-secret ".into(),
            ..AppSettings::default()
        };
        normalize(&mut with_tunnel);
        assert_eq!(with_tunnel.mcp_tunnel_id, "tunnel_abc");
        assert_eq!(with_tunnel.mcp_tunnel_api_key, "sk-tunnel-secret");

        let redacted_tunnel = redact_secrets(with_tunnel.clone());
        assert!(is_translate_api_key_mask(
            &redacted_tunnel.mcp_tunnel_api_key
        ));
        let mut echoed = redacted_tunnel;
        merge_secrets(&mut echoed, &with_tunnel);
        assert_eq!(echoed.mcp_tunnel_api_key, "sk-tunnel-secret");
    }

    #[test]
    fn translate_request_options_survive_settings_roundtrip() {
        let legacy: TranslateProviderConfig = serde_json::from_str(r#"{"model":"qwen3"}"#).unwrap();
        assert!(legacy.extra_request_body.is_empty());
        let mut settings = AppSettings::default();
        settings.translate.provider_configs.insert(
            "openaiCompatible".into(),
            TranslateProviderConfig {
                extra_request_body: r#"{"chat_template_kwargs":{"enable_thinking":false}}"#.into(),
                ..legacy
            },
        );
        normalize(&mut settings);
        let decoded: AppSettings =
            serde_json::from_str(&serde_json::to_string(&settings).unwrap()).unwrap();
        assert_eq!(
            decoded.translate.provider_configs,
            settings.translate.provider_configs
        );
    }

    #[test]
    fn commercial_provider_key_mapping() {
        assert_eq!(commercial_provider_settings_key("deepl"), Some("deepl"));
        assert_eq!(
            commercial_provider_settings_key("openaiCompatible"),
            Some("openaiCompatible")
        );
        assert_eq!(commercial_provider_settings_key("cnki"), None);
    }

    #[test]
    fn normalize_parser_backend_and_openai_compatible_config() {
        let mut s = AppSettings::default();
        s.layout.parser_backend = "bogus".into();
        s.layout.provider_configs.insert(
            "openaiCompatible".into(),
            LayoutProviderConfig {
                api_key: "  sk-x  ".into(),
                base_url: " https://api.siliconflow.cn/v1 ".into(),
                model: "  deepseek-ai/DeepSeek-OCR  ".into(),
                prompt: "  Convert to markdown.  ".into(),
                ..Default::default()
            },
        );
        s.layout
            .provider_configs
            .insert("unknown".into(), LayoutProviderConfig::default());
        normalize(&mut s);
        assert_eq!(s.layout.parser_backend, "local");
        assert!(!s.layout.provider_configs.contains_key("unknown"));
        let cfg = s.layout.provider_configs.get("openaiCompatible").unwrap();
        assert_eq!(cfg.api_key, "sk-x");
        assert_eq!(cfg.base_url, "https://api.siliconflow.cn/v1");
        assert_eq!(cfg.model, "deepseek-ai/DeepSeek-OCR");
        assert_eq!(cfg.prompt, "Convert to markdown.");

        let mut ok = AppSettings::default();
        ok.layout.parser_backend = "openaiCompatible".into();
        normalize(&mut ok);
        assert_eq!(ok.layout.parser_backend, "openaiCompatible");
    }

    #[test]
    fn layout_provider_key_accepts_openai_compatible() {
        assert_eq!(
            layout_provider_settings_key("OPENAICOMPATIBLE"),
            Some("openaiCompatible")
        );
        assert_eq!(
            layout_provider_settings_key("LlamaParse"),
            Some("llamaparse")
        );
    }

    #[test]
    fn normalize_and_redact_llamaparse_layout_and_parser_config() {
        let mut s = AppSettings::default();
        s.layout.backend = "llamaparse".into();
        s.layout.parser_backend = "llamaparse".into();
        s.layout.provider_configs.insert(
            "llamaparse".into(),
            LayoutProviderConfig {
                api_key: "  llx-secret-key  ".into(),
                base_url: " https://api.cloud.eu.llamaindex.ai ".into(),
                model: "  agentic  ".into(),
                ..Default::default()
            },
        );
        normalize(&mut s);
        assert_eq!(s.layout.backend, "llamaparse");
        assert_eq!(s.layout.parser_backend, "llamaparse");
        let cfg = s.layout.provider_configs.get("llamaparse").unwrap();
        assert_eq!(cfg.api_key, "llx-secret-key");
        assert_eq!(cfg.base_url, "https://api.cloud.eu.llamaindex.ai");
        assert_eq!(cfg.model, "agentic");

        let redacted = redact_secrets(s.clone());
        let masked = &redacted
            .layout
            .provider_configs
            .get("llamaparse")
            .unwrap()
            .api_key;
        assert!(is_translate_api_key_mask(masked));

        let mut echoed = redacted;
        merge_secrets(&mut echoed, &s);
        assert_eq!(
            echoed
                .layout
                .provider_configs
                .get("llamaparse")
                .unwrap()
                .api_key,
            "llx-secret-key"
        );
    }

    #[test]
    fn normalize_layout_language_whitelist() {
        let mut s = AppSettings::default();
        s.layout.provider_configs.insert(
            "mineru".into(),
            LayoutProviderConfig {
                language: " japan ".into(),
                ..Default::default()
            },
        );
        normalize(&mut s);
        assert_eq!(
            s.layout.provider_configs.get("mineru").unwrap().language,
            "japan"
        );

        // Unknown / legacy value resets to the Chinese-English default.
        let mut s = AppSettings::default();
        s.layout.provider_configs.insert(
            "mineru".into(),
            LayoutProviderConfig {
                language: "auto".into(),
                ..Default::default()
            },
        );
        normalize(&mut s);
        assert_eq!(
            s.layout.provider_configs.get("mineru").unwrap().language,
            "ch"
        );
    }

    #[test]
    fn normalize_rejects_unknown_internal_link_rename_policy() {
        let mut s = AppSettings {
            auto_update_internal_links: "unsafe".into(),
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.auto_update_internal_links, "ask");
    }

    #[test]
    fn normalize_caps_translate_custom_prompt() {
        // Hand-edited oversized prompt is capped; empty and normal values pass.
        let mut s = AppSettings {
            translate: TranslateSettings {
                custom_prompt: "x".repeat(9000),
                ..Default::default()
            },
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.translate.custom_prompt.chars().count(), 8000);

        let mut s = AppSettings {
            translate: TranslateSettings {
                custom_prompt: "keep me".into(),
                ..Default::default()
            },
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.translate.custom_prompt, "keep me");
    }

    #[test]
    fn normalize_strips_unknown_translate_placeholders() {
        let mut s = AppSettings {
            translate: TranslateSettings {
                custom_prompt: "{{audience}} only".into(),
                custom_system: "Style {{tone}} for {{targetLang}}.".into(),
                custom_user: "<<<{{text}}>>> {{mood}}".into(),
                ..Default::default()
            },
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.translate.custom_prompt, " only");
        assert_eq!(s.translate.custom_system, "Style  for {{targetLang}}.");
        assert_eq!(s.translate.custom_user, "<<<{{text}}>>> ");
    }

    #[test]
    fn normalize_rejects_unknown_paper_note_mode() {
        let mut s = AppSettings {
            paper_note_mode: "fancy".into(),
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.paper_note_mode, "standard");
    }

    #[test]
    fn normalize_rejects_unknown_pdf_reading_modes() {
        let mut s = AppSettings {
            pdf_scroll_strategy: "diagonal".into(),
            pdf_spread_mode: "triple".into(),
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.pdf_scroll_strategy, "vertical");
        assert_eq!(s.pdf_spread_mode, "none");
    }

    #[test]
    fn missing_pdf_sentence_hover_stays_on() {
        let mut value = serde_json::to_value(AppSettings::default()).unwrap();
        value.as_object_mut().unwrap().remove("pdfSentenceHover");
        let parsed: AppSettings = serde_json::from_value(value).unwrap();
        assert!(parsed.pdf_sentence_hover);

        let mut off = AppSettings {
            pdf_sentence_hover: false,
            ..AppSettings::default()
        };
        normalize(&mut off);
        assert!(!off.pdf_sentence_hover);
    }

    #[test]
    fn pdf_comment_display_falls_back_to_rail() {
        let mut value = serde_json::to_value(AppSettings::default()).unwrap();
        value.as_object_mut().unwrap().remove("pdfCommentDisplay");
        let parsed: AppSettings = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.pdf_comment_display, "rail");

        let mut s = AppSettings {
            pdf_comment_display: "margin".into(),
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.pdf_comment_display, "rail");

        let mut gutter = AppSettings {
            pdf_comment_display: "gutter".into(),
            ..AppSettings::default()
        };
        normalize(&mut gutter);
        assert_eq!(gutter.pdf_comment_display, "gutter");
    }

    #[test]
    fn normalize_preserves_paginated_pdf_mode() {
        let mut s = AppSettings {
            pdf_scroll_strategy: "paginated".into(),
            pdf_spread_mode: "odd".into(),
            ..AppSettings::default()
        };
        normalize(&mut s);
        assert_eq!(s.pdf_scroll_strategy, "paginated");
        assert_eq!(s.pdf_spread_mode, "odd");
    }

    #[test]
    fn normalize_reading_layout_prefs() {
        let mut invalid = AppSettings {
            wiki_embed_font_size: 99,
            markdown_max_width: 500,
            ..AppSettings::default()
        };
        normalize(&mut invalid);
        assert_eq!(invalid.wiki_embed_font_size, 13);
        assert_eq!(invalid.markdown_max_width, 0);

        let mut valid = AppSettings {
            wiki_embed_font_size: 18,
            markdown_max_width: 800,
            ..AppSettings::default()
        };
        normalize(&mut valid);
        assert_eq!(valid.wiki_embed_font_size, 18);
        assert_eq!(valid.markdown_max_width, 800);
    }

    #[test]
    fn set_fires_subscribers_with_redacted_snapshot() {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("agentero-settings-sub-test-{n}"));
        let _ = fs::create_dir_all(&dir);
        let store = AppSettingsStore {
            inner: Mutex::new(AppSettings::default()),
            path: dir.join("settings.json"),
            listeners: Mutex::new(Vec::new()),
        };
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let seen = Arc::clone(&seen);
            store.subscribe(move |s| {
                seen.lock().unwrap().push(
                    s.translate
                        .provider_configs
                        .get("deepl")
                        .map_or(String::new(), |c| c.api_key.clone()),
                );
            });
        }

        let mut incoming = AppSettings::default();
        incoming.translate.provider_configs.insert(
            "deepl".into(),
            TranslateProviderConfig {
                api_key: "sk-secret".into(),
                ..Default::default()
            },
        );
        let out = store.set(incoming).expect("set");

        // Listener fired exactly once with the redacted snapshot.
        assert_eq!(*seen.lock().unwrap(), vec!["*********".to_string()]);
        assert_eq!(
            out.translate
                .provider_configs
                .get("deepl")
                .map(|c| c.api_key.as_str()),
            Some("*********")
        );
        // The plaintext secret is what lands on disk.
        let (loaded, _) = read_file(&store.path);
        assert_eq!(
            loaded
                .translate
                .provider_configs
                .get("deepl")
                .map(|c| c.api_key.as_str()),
            Some("sk-secret")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn library_column_widths_roundtrip_and_normalize() {
        let old: LibraryColumnPref =
            serde_json::from_str(r#"{"key":"title","visible":true}"#).unwrap();
        assert_eq!(old.width_rem, None);
        let mut s = AppSettings::default();
        s.library_columns[0].width_rem = Some(25.5);
        s.library_columns[1].width_rem = Some(-2.0);
        s.library_columns[2].width_rem = Some(999.0);
        normalize(&mut s);
        let encoded = serde_json::to_string(&s).unwrap();
        let loaded: AppSettings = serde_json::from_str(&encoded).unwrap();
        assert_eq!(loaded.library_columns[0].width_rem, Some(25.5));
        assert_eq!(loaded.library_columns[1].width_rem, None);
        assert_eq!(loaded.library_columns[2].width_rem, Some(120.0));
    }

    #[test]
    fn normalize_reconciles_library_columns() {
        let mut s = AppSettings {
            library_columns: vec![
                LibraryColumnPref {
                    key: "bogus".into(),
                    width_rem: None,
                    visible: true,
                    date_format: Some("year".into()),
                },
                LibraryColumnPref {
                    key: "title".into(),
                    width_rem: None,
                    visible: false,
                    date_format: Some("year".into()),
                },
                LibraryColumnPref {
                    key: "year".into(),
                    width_rem: None,
                    visible: false,
                    date_format: Some("year".into()),
                },
                LibraryColumnPref {
                    key: "prop:test_prop".into(),
                    width_rem: Some(9.0),
                    visible: true,
                    date_format: None,
                },
            ],
            ..AppSettings::default()
        };
        normalize(&mut s);
        let keys: Vec<&str> = s.library_columns.iter().map(|c| c.key.as_str()).collect();
        // Unknown dropped; `year` renamed in place; custom prop kept; missing columns appended.
        assert_eq!(
            keys,
            vec![
                "title",
                "date",
                "prop:test_prop",
                "authors",
                "publication",
                "tags",
                "id",
                "citations",
                "addedAt"
            ]
        );
        // Title forced visible even though stored hidden; non-date drops date_format.
        let title = s.library_columns.iter().find(|c| c.key == "title").unwrap();
        assert!(title.visible);
        assert_eq!(title.date_format, None);
        // Non-title hidden preference and year-only date format preserved through the rename.
        let date = s.library_columns.iter().find(|c| c.key == "date").unwrap();
        assert!(!date.visible);
        assert_eq!(date.date_format.as_deref(), Some("year"));
        // Appended column defaults to visible.
        let authors = s
            .library_columns
            .iter()
            .find(|c| c.key == "authors")
            .unwrap();
        assert!(authors.visible);
    }

    #[test]
    fn library_column_date_format_roundtrip_and_normalize() {
        let old: LibraryColumnPref =
            serde_json::from_str(r#"{"key":"date","visible":true}"#).unwrap();
        assert_eq!(old.date_format, None);

        let mut s = AppSettings::default();
        let date_col = s
            .library_columns
            .iter_mut()
            .find(|c| c.key == "date")
            .unwrap();
        date_col.date_format = Some("year".into());
        normalize(&mut s);
        let encoded = serde_json::to_string(&s).unwrap();
        let loaded: AppSettings = serde_json::from_str(&encoded).unwrap();
        let loaded_date = loaded
            .library_columns
            .iter()
            .find(|c| c.key == "date")
            .unwrap();
        assert_eq!(loaded_date.date_format.as_deref(), Some("year"));

        // Default ("full") and unknown values normalize back to None (omitted on serialize).
        let mut s2 = loaded;
        let date_col2 = s2
            .library_columns
            .iter_mut()
            .find(|c| c.key == "date")
            .unwrap();
        date_col2.date_format = Some("full".into());
        normalize(&mut s2);
        let date_val =
            serde_json::to_value(s2.library_columns.iter().find(|c| c.key == "date").unwrap())
                .unwrap();
        assert!(date_val.get("dateFormat").is_none());
    }

    #[test]
    fn library_columns_added_date_persists_through_host_store() {
        let store = AppSettingsStore::for_tests(AppSettings::default());
        let mut legacy = AppSettings::default();
        legacy.library_columns.retain(|col| col.key != "addedAt");
        legacy.library_columns.reverse();
        legacy.library_columns[0].visible = false;
        let existing: Vec<_> = legacy
            .library_columns
            .iter()
            .map(|col| (col.key.clone(), col.visible))
            .collect();
        // Simulate an older settings.json, exercising the real disk load path.
        persist(&store.path, &legacy).expect("write legacy settings");
        let (mut loaded, existed) = read_file(&store.path);
        assert!(existed);
        let added = loaded.library_columns.last().unwrap();
        assert_eq!(added.key, "addedAt");
        assert!(!added.visible);
        assert_eq!(
            loaded.library_columns[..existing.len()]
                .iter()
                .map(|col| (col.key.clone(), col.visible))
                .collect::<Vec<_>>(),
            existing
        );

        // Enable and move the column, then save via the desktop Host store.
        let mut added = loaded.library_columns.pop().unwrap();
        added.visible = true;
        loaded.library_columns.insert(0, added);
        let expected = serde_json::to_value(&loaded.library_columns).unwrap();
        let returned = store.set(loaded).expect("save settings through Host");
        assert_eq!(
            serde_json::to_value(&returned.library_columns).unwrap(),
            expected
        );
        let (reloaded, _) = read_file(&store.path);
        assert_eq!(
            serde_json::to_value(&reloaded.library_columns).unwrap(),
            expected
        );
        fs::remove_file(&store.path).expect("remove test settings");
    }

    /// `agentero` is a parser (body-text) backend only. Layout analysis stays on
    /// the bundled offline PP-DocLayoutV3 model, so `LAYOUT_BACKENDS` must not
    /// grow the built-in id and `default_layout_backend` must not consult it.
    #[test]
    fn layout_backend_never_becomes_builtin() {
        assert_eq!(default_layout_backend(), "local");
        assert_eq!(AppSettings::default().layout.backend, "local");

        let mut s = AppSettings::default();
        s.layout.backend = BUILTIN_PROVIDER_ID.into();
        normalize(&mut s);
        assert_eq!(s.layout.backend, "local");
    }

    #[test]
    fn builtin_parser_backend_sticks_but_never_stores_a_key() {
        let mut s = AppSettings::default();
        s.layout.parser_backend = BUILTIN_PROVIDER_ID.into();
        s.layout.provider_configs.insert(
            BUILTIN_PROVIDER_ID.into(),
            LayoutProviderConfig {
                api_key: "sk-must-not-be-written".into(),
                base_url: "https://gateway.test/v1".into(),
                model: "some/ocr-model".into(),
                ..Default::default()
            },
        );
        normalize(&mut s);
        // Listed in PARSER_BACKENDS, so normalize does not reset it.
        assert_eq!(s.layout.parser_backend, BUILTIN_PROVIDER_ID);
        // Unlisted in the provider-config whitelist, so the card is dropped.
        assert!(s.layout.provider_configs.is_empty());

        let store = AppSettingsStore::for_tests(AppSettings::default());
        let mut incoming = AppSettings::default();
        incoming.layout.parser_backend = BUILTIN_PROVIDER_ID.into();
        incoming.layout.provider_configs.insert(
            BUILTIN_PROVIDER_ID.into(),
            LayoutProviderConfig {
                api_key: "sk-must-not-be-written".into(),
                ..Default::default()
            },
        );
        store.set(incoming).expect("set");
        let raw = fs::read_to_string(store.path()).expect("settings written");
        assert!(!raw.contains("sk-must-not-be-written"));
        // The secret that actually matters is the compiled-in one; guarded
        // because it exists only in a keyed build.
        if let Some(key) = builtin::api_key() {
            assert!(!raw.contains(key), "built-in key reached settings.json");
        }
        assert!(raw.contains(BUILTIN_PROVIDER_ID), "parserBackend kept");
        let (reloaded, existed) = read_file(store.path());
        assert!(existed);
        assert_eq!(reloaded.layout.parser_backend, BUILTIN_PROVIDER_ID);
        let _ = fs::remove_file(store.path());
    }

    #[test]
    fn layout_getters_resolve_builtin_without_a_provider_card() {
        let store = AppSettingsStore::for_tests(AppSettings::default());
        let status = builtin::status();
        assert_eq!(
            store.layout_base_url(BUILTIN_PROVIDER_ID).as_deref(),
            Some(status.base_url.as_str())
        );
        assert_eq!(
            store.layout_model(BUILTIN_PROVIDER_ID).as_deref(),
            Some(status.ocr_model.as_str())
        );
        assert_eq!(
            store.layout_api_key(BUILTIN_PROVIDER_ID).is_some(),
            builtin::available()
        );
        // Prompt/language/force-OCR stay unset: the VLM engine derives the
        // prompt from the model id, and the other two are MinerU-only.
        assert!(store.layout_prompt(BUILTIN_PROVIDER_ID).is_none());
        assert!(store.layout_language(BUILTIN_PROVIDER_ID).is_none());
        assert!(!store.layout_is_ocr(BUILTIN_PROVIDER_ID));
        assert_eq!(
            layout_provider_settings_key("Agentero"),
            Some(BUILTIN_PROVIDER_ID)
        );
    }

    #[test]
    fn embedding_source_is_inferred_only_when_unset() {
        let empty_default_source = if builtin::available() {
            "builtin"
        } else {
            "custom"
        };
        let mut fresh = AppSettings::default();
        normalize(&mut fresh);
        assert_eq!(fresh.embedding.source, empty_default_source);

        // Legacy file: BYOK fields populated, no `source` key at all.
        let mut legacy: AppSettings = serde_json::from_str(
            r#"{"embedding":{"baseUrl":"https://embed.test/v1","model":"bge-m3"}}"#,
        )
        .expect("deserialize");
        assert_eq!(legacy.embedding.source, "");
        normalize(&mut legacy);
        assert_eq!(legacy.embedding.source, "custom");

        // An explicit choice wins over inference from the other fields.
        let mut explicit = AppSettings::default();
        explicit.embedding.source = " BUILTIN ".into();
        explicit.embedding.model = "bge-m3".into();
        normalize(&mut explicit);
        assert_eq!(explicit.embedding.source, "builtin");

        // A `*` mask counts as configured, so a redacted round-trip stays custom.
        let mut masked = AppSettings::default();
        masked.embedding.api_key = "****".into();
        normalize(&mut masked);
        assert_eq!(masked.embedding.source, "custom");

        // Unknown values are re-inferred.
        let mut unknown = AppSettings::default();
        unknown.embedding.source = "gateway".into();
        normalize(&mut unknown);
        assert_eq!(unknown.embedding.source, empty_default_source);
    }

    #[test]
    fn embedding_config_prefers_builtin_unless_custom() {
        let status = builtin::status();
        let store = AppSettingsStore::for_tests(AppSettings::default());
        match store.embedding_config() {
            Some((base_url, api_key, model)) => {
                assert!(builtin::available(), "no key compiled in → no config");
                assert_eq!(base_url, status.base_url);
                assert_eq!(model, status.embedding_model);
                assert!(api_key.is_some());
            }
            None => {
                assert!(!builtin::available());
            }
        }

        let store = AppSettingsStore::for_tests(AppSettings {
            embedding: EmbeddingSettings {
                source: "custom".into(),
                base_url: "https://embed.test/v1".into(),
                api_key: "sk-custom-test".into(),
                model: "bge-m3".into(),
            },
            ..AppSettings::default()
        });
        assert_eq!(
            store.embedding_config(),
            Some((
                "https://embed.test/v1".into(),
                Some("sk-custom-test".into()),
                "bge-m3".into()
            ))
        );
    }

    #[test]
    fn embedding_is_builtin_tracks_the_resolved_endpoint() {
        // `probe_embedding` suppresses webview-supplied endpoint overrides
        // exactly when this is true; the two must never disagree.
        let store = AppSettingsStore::for_tests(AppSettings::default());
        assert_eq!(store.embedding_is_builtin(), builtin::available());

        let custom = AppSettingsStore::for_tests(AppSettings {
            embedding: EmbeddingSettings {
                source: "custom".into(),
                base_url: "https://embed.test/v1".into(),
                api_key: "sk-custom-test".into(),
                model: "bge-m3".into(),
            },
            ..AppSettings::default()
        });
        assert!(!custom.embedding_is_builtin());
        assert_eq!(
            custom.embedding_config().map(|(base, _, _)| base),
            Some("https://embed.test/v1".into())
        );
    }

    #[test]
    fn smart_highlight_limits_keep_supported_values() {
        let mut settings = AppSettings::default();
        assert_eq!(settings.decision.smart_highlight_concurrency, 16);
        assert_eq!(settings.decision.smart_highlight_timeout_secs, 120);

        settings.decision.smart_highlight_concurrency = 3;
        settings.decision.smart_highlight_timeout_secs = 9;
        normalize(&mut settings);
        assert_eq!(settings.decision.smart_highlight_concurrency, 16);
        assert_eq!(settings.decision.smart_highlight_timeout_secs, 30);

        settings.decision.smart_highlight_concurrency = 4;
        settings.decision.smart_highlight_timeout_secs = 300;
        normalize(&mut settings);
        assert_eq!(settings.decision.smart_highlight_concurrency, 4);
        assert_eq!(settings.decision.smart_highlight_timeout_secs, 300);

        settings.decision.smart_highlight_timeout_secs = 9_000;
        normalize(&mut settings);
        assert_eq!(settings.decision.smart_highlight_timeout_secs, 600);
    }

    #[test]
    fn decision_config_never_returns_masked_key() {
        let store = AppSettingsStore::for_tests(AppSettings {
            decision: DecisionSettings {
                provider: "jev".into(),
                api_key: "sk-jev-secret".into(),
                base_url: "https://jev.test/v1".into(),
                model: "jev-latest".into(),
                smart_highlight: false,
                smart_highlight_concurrency: 16,
                smart_highlight_question_limit: 64,
                smart_highlight_timeout_secs: 120,
            },
            ..AppSettings::default()
        });
        assert_eq!(
            store.decision_config(),
            Some(SystemOneCredentials {
                api_key: "sk-jev-secret".into(),
                base_url: "https://jev.test/v1".into(),
                model: "jev-latest".into(),
            })
        );

        // After redaction the getter must treat the mask as unset.
        let redacted = redact_secrets(AppSettings {
            decision: DecisionSettings {
                provider: "jev".into(),
                api_key: "sk-jev-secret".into(),
                base_url: "https://jev.test/v1".into(),
                model: "jev-latest".into(),
                smart_highlight: false,
                smart_highlight_concurrency: 16,
                smart_highlight_question_limit: 64,
                smart_highlight_timeout_secs: 120,
            },
            ..AppSettings::default()
        });
        let masked_store = AppSettingsStore::for_tests(redacted);
        assert!(masked_store.decision_config().is_none());
    }

    #[test]
    fn fresh_install_defaults_use_local_parser() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let (s, existed) = read_file(&path);
        assert!(!existed);
        assert_eq!(s.translate.provider, "indextranslate2b");
        assert_eq!(s.layout.parser_backend, "local");
        assert_eq!(s.layout.backend, "local");

        persist(&path, &s).expect("write");
        let (reloaded, existed) = read_file(&path);
        assert!(existed);
        assert_eq!(reloaded.layout, s.layout);
    }

    #[test]
    fn legacy_settings_without_parser_backend_use_local() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        for (json, layout_backend) in [
            (r#"{}"#, "local"),
            (r#"{"layout":{"backend":"paddle"}}"#, "paddle"),
        ] {
            fs::write(&path, json).unwrap();
            let (loaded, existed) = read_file(&path);
            assert!(existed);
            assert_eq!(loaded.layout.parser_backend, "local");
            assert_eq!(loaded.layout.backend, layout_backend);
        }
    }

    #[test]
    fn dictionary_modes_preserve_settings_and_default_legacy_values() {
        for (raw, expected) in [
            (serde_json::json!({}), "auto"),
            (
                serde_json::json!({"dictionary": {"mode": "unknown"}}),
                "auto",
            ),
            (
                serde_json::json!({"dictionary": {"mode": "offline-first"}}),
                "offline-first",
            ),
            (serde_json::json!({"dictionary": {"mode": "off"}}), "off"),
        ] {
            let mut app = AppSettings {
                translate: serde_json::from_value(raw).unwrap(),
                ..AppSettings::default()
            };
            normalize(&mut app);
            let settings = app.translate;
            assert_eq!(settings.dictionary.mode, expected);
            let encoded = serde_json::to_value(&settings).unwrap();
            let restored: TranslateSettings = serde_json::from_value(encoded).unwrap();
            assert_eq!(restored, settings);
        }
    }

    #[test]
    fn translate_default_survives_settings_roundtrip() {
        for raw in [
            None,
            Some("{}"),
            Some(r#"{"translate":{"targetLang":"en"}}"#),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            if let Some(raw) = raw {
                fs::write(&path, raw).unwrap();
            }
            let (settings, existed) = read_file(&path);
            assert_eq!(existed, raw.is_some());
            assert_eq!(settings.translate.provider, "indextranslate2b");
            persist(&path, &settings).unwrap();
            let (reloaded, existed) = read_file(&path);
            assert!(existed);
            assert_eq!(reloaded.translate, settings.translate);
        }
    }

    #[test]
    fn explicit_translate_provider_survives_settings_roundtrip() {
        for provider in [BUILTIN_PROVIDER_ID, "deepl"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            fs::write(
                &path,
                serde_json::json!({"translate": {"provider": provider}}).to_string(),
            )
            .unwrap();
            let (settings, existed) = read_file(&path);
            assert!(existed);
            assert_eq!(settings.translate.provider, provider);
            persist(&path, &settings).unwrap();
            let (reloaded, _) = read_file(&path);
            assert_eq!(reloaded.translate.provider, provider);
        }
    }
}

/// Tauri command shells for this feature.
pub mod commands;
