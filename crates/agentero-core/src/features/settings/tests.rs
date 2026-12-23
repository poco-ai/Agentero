use super::normalize::*;
use super::schema::*;
use super::store::*;
use crate::decision::SystemOneCredentials;
use crate::features::builtin;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn captured_proxy_cookie_updates_only_matching_gateway() {
    use crate::features::paper::import::institution_proxy::InstitutionProxyKind::EzProxy;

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
    assert!(store
        .update_institution_proxy_cookie(
            crate::features::paper::import::institution_proxy::InstitutionProxyKind::Wengine,
            "https://vpn.example.edu",
            "wrong=1".into()
        )
        .unwrap()
        .is_none());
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
    use crate::features::paper::import::institution_proxy::InstitutionProxyKind::{Carsi, Wengine};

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
        store.institution_proxy_cookie_for(Carsi, "https://ieeexplore.ieee.org/servlet/wayf.jsp"),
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
    let old: LibraryColumnPref = serde_json::from_str(r#"{"key":"title","visible":true}"#).unwrap();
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
                show_text: None,
            },
            LibraryColumnPref {
                key: "title".into(),
                width_rem: None,
                visible: false,
                date_format: Some("year".into()),
                show_text: None,
            },
            LibraryColumnPref {
                key: "year".into(),
                width_rem: None,
                visible: false,
                date_format: Some("year".into()),
                show_text: None,
            },
            LibraryColumnPref {
                key: "prop:test_prop".into(),
                width_rem: Some(9.0),
                visible: true,
                date_format: None,
                show_text: None,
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
            "progress",
            "title",
            "date",
            "prop:test_prop",
            "authors",
            "publication",
            "tags",
            "id",
            "citations",
            "addedAt",
            "remark"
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
    let old: LibraryColumnPref = serde_json::from_str(r#"{"key":"date","visible":true}"#).unwrap();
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
        serde_json::to_value(s2.library_columns.iter().find(|c| c.key == "date").unwrap()).unwrap();
    assert!(date_val.get("dateFormat").is_none());
}

#[test]
fn library_column_progress_show_text_roundtrip_and_normalize() {
    let old: LibraryColumnPref =
        serde_json::from_str(r#"{"key":"progress","visible":true}"#).unwrap();
    assert_eq!(old.show_text, None);

    let mut s = AppSettings::default();
    let progress = s
        .library_columns
        .iter_mut()
        .find(|c| c.key == "progress")
        .unwrap();
    progress.show_text = Some(true);
    normalize(&mut s);
    let encoded = serde_json::to_string(&s).unwrap();
    let loaded: AppSettings = serde_json::from_str(&encoded).unwrap();
    let loaded_progress = loaded
        .library_columns
        .iter()
        .find(|c| c.key == "progress")
        .unwrap();
    assert_eq!(loaded_progress.show_text, Some(true));
    assert_eq!(loaded.library_columns[0].key, "progress");

    let mut s2 = loaded;
    let progress2 = s2
        .library_columns
        .iter_mut()
        .find(|c| c.key == "progress")
        .unwrap();
    progress2.show_text = Some(false);
    s2.library_columns
        .iter_mut()
        .find(|c| c.key == "title")
        .unwrap()
        .show_text = Some(true);
    normalize(&mut s2);
    let progress_val = serde_json::to_value(
        s2.library_columns
            .iter()
            .find(|c| c.key == "progress")
            .unwrap(),
    )
    .unwrap();
    assert!(progress_val.get("showText").is_none());
    let title_val = serde_json::to_value(
        s2.library_columns
            .iter()
            .find(|c| c.key == "title")
            .unwrap(),
    )
    .unwrap();
    assert!(title_val.get("showText").is_none());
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
    assert_eq!(loaded.library_columns[0].key, "progress");
    let mut expected_existing = existing.clone();
    if let Some(index) = expected_existing
        .iter()
        .position(|(key, _)| key == "progress")
    {
        let progress = expected_existing.remove(index);
        expected_existing.insert(0, progress);
    }
    assert_eq!(
        loaded.library_columns[..expected_existing.len()]
            .iter()
            .map(|col| (col.key.clone(), col.visible))
            .collect::<Vec<_>>(),
        expected_existing
    );

    // Enable and move the column, then save via the desktop Host store.
    let mut added = loaded.library_columns.pop().unwrap();
    added.visible = true;
    loaded.library_columns.insert(1, added);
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
fn layout_remote_concurrency_and_auto_failover_normalize() {
    let mut s = AppSettings::default();
    assert_eq!(s.layout.remote_concurrency, 5);
    assert!(!s.layout.auto_failover);

    s.layout.remote_concurrency = 0;
    normalize(&mut s);
    assert_eq!(s.layout.remote_concurrency, 5);

    s.layout.remote_concurrency = 9;
    normalize(&mut s);
    assert_eq!(s.layout.remote_concurrency, 5);

    s.layout.remote_concurrency = 3;
    s.layout.auto_failover = true;
    normalize(&mut s);
    assert_eq!(s.layout.remote_concurrency, 3);
    assert!(s.layout.auto_failover);

    let store = AppSettingsStore::for_tests(s);
    assert_eq!(store.layout_remote_concurrency(), 3);
    assert!(store.get().unwrap().settings.layout.auto_failover);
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
fn embedding_custom_fields_preserve_partial_stored_values_and_filter_masks() {
    let partial = AppSettingsStore::for_tests(AppSettings {
        embedding: EmbeddingSettings {
            source: "custom".into(),
            base_url: String::new(),
            api_key: "sk-stored-only".into(),
            model: String::new(),
        },
        ..AppSettings::default()
    });
    assert!(partial.embedding_config().is_none());
    assert_eq!(
        partial.embedding_custom_fields(),
        (String::new(), Some("sk-stored-only".into()), String::new())
    );

    let masked = AppSettingsStore::for_tests(AppSettings {
        embedding: EmbeddingSettings {
            source: "custom".into(),
            base_url: " https://embed.test/v1 ".into(),
            api_key: "********".into(),
            model: String::new(),
        },
        ..AppSettings::default()
    });
    assert_eq!(
        masked.embedding_custom_fields(),
        ("https://embed.test/v1".into(), None, String::new())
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
