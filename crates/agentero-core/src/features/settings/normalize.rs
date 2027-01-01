use super::schema::*;
use crate::features::builtin;
use std::collections::{BTreeMap, HashMap};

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

pub(super) fn normalize_institution_proxy_prefix(prefix: &str) -> String {
    prefix.trim().trim_end_matches('/').to_string()
}

pub(super) fn normalize_institution_proxy_type(
    raw_type: &str,
    normalized_prefix: &str,
) -> &'static str {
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
    } else if crate::features::paper::import::institution_proxy::is_carsi_sso_prefix(
        normalized_prefix,
    ) {
        "carsi"
    } else {
        "auto"
    }
}

pub(super) fn resolved_institution_proxy_kind(
    raw_type: &str,
    prefix: &str,
) -> crate::features::paper::import::institution_proxy::InstitutionProxyKind {
    let normalized_prefix = normalize_institution_proxy_prefix(prefix);
    let normalized_type = normalize_institution_proxy_type(raw_type, &normalized_prefix);
    crate::features::paper::import::institution_proxy::InstitutionProxyKind::from_setting(
        normalized_type,
    )
}

pub(super) fn institution_proxy_cookie_bucket(
    kind: crate::features::paper::import::institution_proxy::InstitutionProxyKind,
    prefix: &str,
) -> Option<String> {
    use crate::features::paper::import::institution_proxy::InstitutionProxyKind;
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

pub(super) fn normalize_institution_proxy_cookie_bucket_key(raw: &str) -> String {
    let normalized = normalize_institution_proxy_prefix(raw);
    if normalized.is_empty() {
        return String::new();
    }
    if normalized.eq_ignore_ascii_case(CARSI_COOKIE_BUCKET)
        || crate::features::paper::import::institution_proxy::is_carsi_sso_prefix(&normalized)
    {
        CARSI_COOKIE_BUCKET.to_string()
    } else {
        normalized
    }
}

pub(super) fn target_clear_bucket(
    active_kind: crate::features::paper::import::institution_proxy::InstitutionProxyKind,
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
pub(super) fn redact_secrets(mut settings: AppSettings) -> AppSettings {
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
pub(super) fn merge_secrets(incoming: &mut AppSettings, previous: &AppSettings) {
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
pub(super) fn cap_translate_template(raw: &str) -> String {
    crate::features::translate::strip_unknown_translate_placeholders(raw)
        .chars()
        .take(MAX_TRANSLATE_TEMPLATE_CHARS)
        .collect()
}

pub(super) fn normalize(s: &mut AppSettings) {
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
    let kind =
        crate::features::paper::import::institution_proxy::InstitutionProxyKind::from_setting(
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
    crate::features::paper::import::institution_proxy::set_institution_proxy(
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
    s.openreview_cookie =
        crate::features::paper::import::openreview::verification_cookies(&s.openreview_cookie);
    s.openreview_cookie_expires_at = if s.openreview_cookie.is_empty() {
        0
    } else {
        s.openreview_cookie_expires_at.max(0)
    };
    crate::features::paper::import::openreview::set_openreview_cookie(&s.openreview_cookie);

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
    if !matches!(s.browser_link_target.as_str(), "external" | "sidebar") {
        s.browser_link_target = default_browser_link_target();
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
    if !["default", "zotero", "accessible", "extended"].contains(&s.pdf_highlight_palette.as_str())
    {
        s.pdf_highlight_palette = default_pdf_highlight_palette();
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
        let show_text = if key == "progress" {
            col.show_text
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
            show_text,
        });
    }
    for fallback in default_library_columns() {
        if !seen.iter().any(|key| key == &fallback.key) {
            if fallback.key == "resources" {
                let index = cols
                    .iter()
                    .position(|col| col.key == "title")
                    .map_or(cols.len(), |i| i + 1);
                cols.insert(index, fallback);
            } else {
                cols.push(fallback);
            }
        }
    }
    for col in cols.iter_mut() {
        if col.key == "title" {
            col.visible = true;
        }
    }
    // Reading status stays the leading column, like a GitHub issue list.
    if let Some(index) = cols.iter().position(|col| col.key == "progress") {
        if index != 0 {
            let progress = cols.remove(index);
            cols.insert(0, progress);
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
    if s.layout.remote_concurrency < 1
        || s.layout.remote_concurrency > MAX_REMOTE_LAYOUT_CONCURRENCY
    {
        s.layout.remote_concurrency = default_remote_layout_concurrency();
    }
    normalize_layout_provider_configs(&mut s.layout.provider_configs);
    s.dismissed_reminders =
        normalize_dismissed_reminders(std::mem::take(&mut s.dismissed_reminders));
}

/// Known config-reminder ids; anything else is dropped so a hand-edited file
/// cannot smuggle stale ids into the frontend.
const DISMISSED_REMINDER_IDS: &[&str] = &["layout-local-model", "network-proxy"];

pub(super) fn normalize_dismissed_reminders(raw: Vec<String>) -> Vec<String> {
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
pub(super) fn resolve_embedding_source(settings: &EmbeddingSettings) -> String {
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
pub(super) fn embedding_uses_builtin(settings: &EmbeddingSettings) -> bool {
    settings.source.trim() != EMBEDDING_SOURCE_CUSTOM && builtin::available()
}

pub(super) fn normalize_layout_provider_configs(
    configs: &mut HashMap<String, LayoutProviderConfig>,
) {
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

pub(super) fn normalize_translate_provider_configs(
    configs: &mut HashMap<String, TranslateProviderConfig>,
) {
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
