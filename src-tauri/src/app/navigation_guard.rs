//! Keep app UI windows on local application origins.
//!
//! External web pages open in the system browser (`tauri-plugin-opener`), in
//! the sidebar browser's `wry` child webview, or in dedicated external windows
//! (`carsi-fetch-*`, login popups, verification windows). App UI windows must
//! never navigate away to an external `http(s)` or `file://` URL, because that
//! replaces the entire desktop shell with no tabs or back button.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime, Url,
};

/// Internal hosts served by Tauri / WebView2 for bundled assets and custom
/// URI schemes on Windows and Android.
const INTERNAL_HTTP_HOSTS: &[&str] = &[
    "tauri.localhost",
    "asset.localhost",
    "agentero-arxiv.localhost",
    "agentero-model.localhost",
    "agentero-coolpapers.localhost",
    "agentero-pwc.localhost",
    "agentero-web.localhost",
    "agentero-html.localhost",
];

/// Window labels belonging to the React app UI. Mirrors
/// `src-tauri/capabilities/default.json` (`main`, `agentero-*`, `settings`,
/// `feature-*`, `doc-*`) so publisher fetch and login popups stay unrestricted.
pub(crate) fn is_app_window_label(label: &str) -> bool {
    label == "main"
        || label == "settings"
        || label.starts_with("agentero-")
        || label.starts_with("feature-")
        || label.starts_with("doc-")
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

pub(crate) fn is_allowed_app_navigation(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "http" | "https" => {
            if url.port().is_none()
                && url
                    .host_str()
                    .is_some_and(|host| INTERNAL_HTTP_HOSTS.contains(&host))
            {
                return true;
            }
            dev_url.is_some_and(|dev| same_origin(url, dev))
        }
        "file" => false,
        _ => true,
    }
}

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("app-navigation-guard")
        .on_navigation(|webview, url| {
            if !is_app_window_label(webview.label()) {
                return true;
            }
            let dev_url = if cfg!(dev) {
                webview.app_handle().config().build.dev_url.as_ref()
            } else {
                None
            };
            if is_allowed_app_navigation(url, dev_url) {
                return true;
            }
            log::warn!(
                target: "agentero::op",
                "blocked external navigation in app window label={} url={url}",
                webview.label()
            );
            false
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).expect("valid test url")
    }

    #[test]
    fn matches_only_app_ui_window_labels() {
        for label in ["main", "settings", "agentero-abc", "feature-agent", "doc-1"] {
            assert!(is_app_window_label(label), "expected app window: {label}");
        }
        for label in [
            "carsi-fetch-1",
            "institution-proxy-login-carsi",
            "openreview-account-login",
            "verify-123",
        ] {
            assert!(
                !is_app_window_label(label),
                "expected external window: {label}"
            );
        }
    }

    #[test]
    fn allows_internal_origins_and_blocks_external_and_file_navigations() {
        let dev = url("http://localhost:1420");
        for allowed in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
            "http://asset.localhost/foo",
            "agentero-html://localhost/t/tok/index.html",
            "http://agentero-html.localhost/t/tok/index.html",
            "http://agentero-web.localhost/p/1",
            "http://agentero-coolpapers.localhost/",
            "http://agentero-pwc.localhost/",
            "agentero-arxiv://localhost/",
            "agentero-model://localhost/",
            "about:blank",
            "about:srcdoc",
            "blob:tauri://localhost/abc",
            "data:text/html,hi",
        ] {
            assert!(
                is_allowed_app_navigation(&url(allowed), None),
                "should allow in release: {allowed}"
            );
        }

        assert!(is_allowed_app_navigation(
            &url("http://localhost:1420/index.html?window=settings"),
            Some(&dev)
        ));
        assert!(!is_allowed_app_navigation(
            &url("http://localhost:1420/index.html"),
            None
        ));
        assert!(!is_allowed_app_navigation(
            &url("http://localhost:3000/"),
            Some(&dev)
        ));

        for blocked in [
            "https://arxiv.org/abs/2510.13394",
            "http://example.com/",
            "https://tauri.localhost:8443/",
            "https://tauri.localhost.evil.com/",
            "file:///tmp/paper.pdf",
        ] {
            assert!(
                !is_allowed_app_navigation(&url(blocked), Some(&dev)),
                "should block: {blocked}"
            );
        }
    }
}
