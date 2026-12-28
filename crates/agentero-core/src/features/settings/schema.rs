use crate::decision::DEFAULT_SYSTEM_ONE_MODEL;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

pub const DEFAULT_NETWORK_PROXY_URL: &str = "http://127.0.0.1:7890";
/// Default System One endpoint (TypeSafe jEV). Clef/OpenAI presets override it.
pub const DEFAULT_DECISION_BASE_URL: &str = "https://api.typesafe.ai/v1/systemone";
/// Default Zotero Connector port (must match the official extension default).
/// Owned here because the persisted `connectorPort` default must exist at
/// deserialize time; `features::connector` re-exports it.
pub const DEFAULT_CONNECTOR_PORT: u16 = 23119;
/// Default loopback port for the optional MCP HTTP server.
pub const DEFAULT_MCP_PORT: u16 = 8765;

/// Upper bound for `layout.remote_concurrency` (the settings UI offers 1–5;
/// higher values would hammer cloud OCR providers and consume upload budget).
pub const MAX_REMOTE_LAYOUT_CONCURRENCY: u32 = 5;

/// Upper bound for `auto_translate_import_concurrency` (the settings UI offers
/// 1–5; larger values would hammer translation providers and disk).
pub const MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY: u32 = 5;

/// Upper bound for the OpenAI-compatible full-document translation batch pool
/// (the settings UI offers 1–8; higher values trigger provider rate limits).
pub const MAX_TRANSLATE_CONCURRENCY: u32 = 8;

pub(super) const LAYOUT_BACKENDS: &[&str] = &["local", "paddle", "mineru", "llamaparse"];
pub(super) const PARSER_BACKENDS: &[&str] = &[
    "local",
    BUILTIN_PROVIDER_ID,
    "paddle",
    "mineru",
    "llamaparse",
    "openaiCompatible",
];
// MinerU `language` vocabulary (API v4); anything else resets to the
// Chinese-English default so the request never carries an unknown pack id.
pub(super) const MINERU_LANGUAGES: &[&str] = &[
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

pub(super) const MAX_TRANSLATE_TEMPLATE_CHARS: usize = 8000;

// A small data-only export keeps settings usable without loading Tauri (web,
// workers and tests). Only compile-time defaults, never a user's credentials.
pub fn frontend_settings() -> serde_json::Value {
    serde_json::json!({
        "layout": LayoutSettings::default(),
        "layoutBackends": LAYOUT_BACKENDS,
        "parserBackends": PARSER_BACKENDS,
        "mineruLanguages": MINERU_LANGUAGES,
        "translate": TranslateSettings::default(),
        "translateConcurrency": default_translate_concurrency(),
        "maxTranslateConcurrency": MAX_TRANSLATE_CONCURRENCY,
        "maxImportConcurrency": MAX_AUTO_TRANSLATE_IMPORT_CONCURRENCY,
        "maxRemoteConcurrency": MAX_REMOTE_LAYOUT_CONCURRENCY,
        "maxTemplateChars": MAX_TRANSLATE_TEMPLATE_CHARS,
    })
}

/// Built-in provider id, re-exported so the Host never re-types the literal.
pub use crate::features::translate::BUILTIN_PROVIDER_ID;

/// `EmbeddingSettings::source` vocabulary. Empty means "unset" and is resolved
/// from the stored BYOK fields by [`normalize`], so a legacy `settings.json`
/// with a populated endpoint keeps working without a `source` key.
pub(super) const EMBEDDING_SOURCE_BUILTIN: &str = "builtin";
pub(super) const EMBEDDING_SOURCE_CUSTOM: &str = "custom";

/// Whether `provider` names the built-in provider (credentials come from the
/// build, never from `providerConfigs`).
pub(super) fn is_builtin_provider(provider: &str) -> bool {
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
    #[serde(default)]
    pub revision: u32,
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
    /// PDF highlight palette group: `default` | `zotero` | `accessible` | `extended`.
    #[serde(default = "default_pdf_highlight_palette")]
    pub pdf_highlight_palette: String,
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
    /// Opt-in: bind sidebar focused/mentioned files into a strict read-only
    /// `AGENTERO_CONTEXT_GRANT` sandbox. Off by default so regular Agent turns
    /// keep full workspace/CLI/network tools while Quick Chat stays read-only.
    #[serde(default)]
    pub agent_strict_context_scope: bool,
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

pub(super) const SMART_HIGHLIGHT_CONCURRENCY_CHOICES: &[u32] = &[1, 2, 4, 16];
pub(super) const SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES: &[u32] = &[8, 16, 32, 64];
pub(super) const SMART_HIGHLIGHT_TIMEOUT_MIN_SECS: u32 = 30;
pub(super) const SMART_HIGHLIGHT_TIMEOUT_MAX_SECS: u32 = 600;

pub(super) fn default_smart_highlight_concurrency() -> u32 {
    16
}

pub(super) fn default_smart_highlight_question_limit() -> u32 {
    64
}

pub(super) fn default_smart_highlight_timeout_secs() -> u32 {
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
    /// Progress column only: show the reading-state label beside the icon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_text: Option<bool>,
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

pub(super) fn default_dictionary_mode() -> String {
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
    /// Shared remote layout and body jobs (1–5, default 5). Local ONNX
    /// stays serial at 1.
    #[serde(default = "default_remote_layout_concurrency")]
    pub remote_concurrency: u32,
    /// Try each remaining ready cloud provider once when the selected remote
    /// layout provider is unavailable (default off: cross-provider upload &
    /// billing; excludes self-hosted MinerU).
    #[serde(default)]
    pub auto_failover: bool,
    /// Separate consent to send body parsing jobs to configured cloud backups.
    #[serde(default)]
    pub body_auto_failover: bool,
    #[serde(default)]
    pub provider_configs: HashMap<String, LayoutProviderConfig>,
}

impl Default for LayoutSettings {
    fn default() -> Self {
        Self {
            backend: default_layout_backend(),
            parser_backend: default_parser_backend(),
            remote_concurrency: default_remote_layout_concurrency(),
            auto_failover: false,
            body_auto_failover: false,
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
            revision: 0,
            shortcut_overrides: HashMap::new(),
            easy_scholar_key: String::new(),
            easy_scholar_ranks: default_easy_scholar_ranks(),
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
            sound_enabled: true,
            system_notifications_enabled: false,
            pdf_spread_mode: default_pdf_spread_mode(),
            pdf_translate_tab: default_pdf_translate_tab(),
            pdf_sentence_hover: true,
            pdf_comment_display: default_pdf_comment_display(),
            pdf_highlight_palette: default_pdf_highlight_palette(),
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
            agent_strict_context_scope: false,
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

pub(super) fn default_true() -> bool {
    true
}
pub(super) fn default_network_proxy_url() -> String {
    DEFAULT_NETWORK_PROXY_URL.to_string()
}
/// Default EasyScholar rank systems shown in the Library and Paper Info.
/// Additional built-in systems in `EASY_SCHOLAR_RANK_IDS` start disabled so
/// existing libraries keep a compact badge set until the user enables them.
pub const DEFAULT_EASY_SCHOLAR_RANK_IDS: &[&str] = &[
    "if", "if5", "jci", "sci", "ssci", "eii", "cssci", "pku", "ccf", "fms", "utd24",
];
/// Selectable EasyScholar rank-system ids. Keep in sync with the renderer
/// registry (`src/lib/settings/easy-scholar-ranks.ts`) and the Host tag
/// projection in `features/paper/scholar_api/sources/easy_scholar.rs`.
pub const EASY_SCHOLAR_RANK_IDS: &[&str] = &[
    "if",
    "if5",
    "jci",
    "sci",
    "ssci",
    "eii",
    "cssci",
    "pku",
    "ccf",
    "fms",
    "utd24",
    "sciup",
    "sciupsmall",
    "sciuptop",
    "scibase",
    "sciwarn",
    "ahci",
    "esci",
    "cscd",
    "ft50",
    "ajg",
    "abdc",
];
pub(super) fn default_easy_scholar_ranks() -> Vec<String> {
    DEFAULT_EASY_SCHOLAR_RANK_IDS
        .iter()
        .map(|id| (*id).to_string())
        .collect()
}
/// Trim, drop unknown ids, and dedupe while keeping the configured order.
/// An empty input stays empty: the user chose to hide every rank metric.
pub(super) fn normalize_easy_scholar_ranks(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw_id in raw {
        let id = raw_id.trim().to_ascii_lowercase();
        if EASY_SCHOLAR_RANK_IDS.contains(&id.as_str()) && !out.contains(&id) {
            out.push(id);
        }
    }
    out
}
pub(super) fn default_decision_provider() -> String {
    "jev".to_string()
}
pub(super) fn default_decision_base_url() -> String {
    DEFAULT_DECISION_BASE_URL.to_string()
}
pub(super) fn default_decision_model() -> String {
    DEFAULT_SYSTEM_ONE_MODEL.to_string()
}
pub(super) fn default_paper_tree_label_mode() -> String {
    "title-author".into()
}
pub(super) fn default_paper_tree_sort_mode() -> String {
    "folder".into()
}
pub(super) fn default_paper_note_mode() -> String {
    "standard".into()
}
pub(super) fn default_auto_update_internal_links() -> String {
    "ask".into()
}
pub(super) fn default_pdf_scroll_strategy() -> String {
    "vertical".into()
}
pub(super) fn default_pdf_spread_mode() -> String {
    "none".into()
}
pub(super) fn default_pdf_translate_tab() -> String {
    "hover".into()
}
pub(super) fn default_pdf_comment_display() -> String {
    "rail".into()
}
pub(super) fn default_pdf_highlight_palette() -> String {
    "default".into()
}
/// Canonical papers-Library column keys, in default order.
pub(super) const LIBRARY_COLUMN_KEYS: &[&str] = &[
    "progress",
    "title",
    "authors",
    "date",
    "publication",
    "tags",
    "id",
    "citations",
    "addedAt",
];
pub(super) fn default_library_columns() -> Vec<LibraryColumnPref> {
    LIBRARY_COLUMN_KEYS
        .iter()
        .map(|&key| LibraryColumnPref {
            key: key.to_string(),
            visible: key != "addedAt",
            width_rem: None,
            date_format: None,
            show_text: None,
        })
        .collect()
}
pub(super) fn default_theme() -> String {
    "system".into()
}
/// tweakcn preset name; the theme list lives in the frontend bundle, so the
/// Host only guarantees a non-empty value.
pub(super) fn default_ui_theme() -> String {
    "default".into()
}
pub(super) fn default_locale() -> String {
    "system".into()
}
pub(super) fn default_editor_font_size() -> u32 {
    14
}
pub(super) fn default_editor_line_height() -> f64 {
    1.6
}
pub(super) fn default_wiki_embed_font_size() -> u32 {
    13
}
pub(super) fn default_markdown_max_width() -> u32 {
    0
}
pub(super) fn normalize_markdown_max_width(value: u32) -> u32 {
    const ALLOWED: &[u32] = &[0, 640, 720, 800, 960, 1120];
    if ALLOWED.contains(&value) {
        value
    } else {
        default_markdown_max_width()
    }
}

pub(super) fn normalize_font_family_value(raw: &str) -> String {
    let v = raw.trim();
    if v.is_empty() || v == "default" {
        return String::new();
    }
    v.chars().take(120).collect()
}
pub(super) fn default_ui_scale() -> f64 {
    1.0
}
pub(super) fn default_permission_mode() -> String {
    "restricted".into()
}
pub(super) fn default_ai_response_language() -> String {
    "auto".into()
}
pub(super) fn default_translate_provider() -> String {
    "indextranslate2b".into()
}
pub(super) fn default_connector_port() -> u16 {
    DEFAULT_CONNECTOR_PORT
}
pub(super) fn default_mcp_port() -> u16 {
    DEFAULT_MCP_PORT
}
pub(super) fn default_batch_import_concurrency() -> u32 {
    5
}
pub(super) fn default_auto_translate_import_concurrency() -> u32 {
    1
}
pub(super) fn default_remote_layout_concurrency() -> u32 {
    default_batch_import_concurrency()
}
pub(super) fn default_translate_concurrency() -> u32 {
    2
}
pub(super) fn default_translate_target() -> String {
    "ui".into()
}
pub(super) fn default_translate_source() -> String {
    "auto".into()
}
/// Layout analysis stays on the bundled offline PP-DocLayoutV3 model: it is
/// free, local, and a cloud backend would bill every PDF for no gain. The
/// built-in provider is a *parser* (body-text) backend only.
pub(super) fn default_layout_backend() -> String {
    "local".into()
}
pub(super) fn default_parser_backend() -> String {
    "local".into()
}
