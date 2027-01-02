//! Institution gateway support: gateway kinds, pure rewrites, cookie-aware
//! session fetches, custom-prefix detection, the PDF probe/fetch, and the
//! built-in school registry.
//!
//! Keep app-specific orchestration (settings UI, login webview, asset paths)
//! outside this module so the adapter boundary stays extractable.

mod carsi;
mod detect;
mod kind;
mod probe;
mod registry;
mod rewrite;
mod session;

pub use carsi::{
    carsi_seed_domain, carsi_seed_entries, completes_on_publisher_landing, cookie_for_url,
    has_institutional_auth_cookie, is_carsi_publisher_host, is_carsi_sso_prefix,
    is_sso_or_wayf_url, merge_carsi_cookie_map, publisher_direct_pdf_targets,
    publisher_probe_target, CARSI_PUBLISHER_ORIGINS,
};
pub use detect::{detect_institution_proxy_kind, resolve_institution_proxy_kind};
pub use kind::{
    is_configured, load_institution_proxy_from_settings, set_institution_proxy, status_summary,
    InstitutionProxyKind, InstitutionProxyStatus,
};
pub use probe::{
    fetch_pdf, fetch_pdf_with_hints, probe_institution_proxy, InstitutionProxyProbe,
    ProxyFailureKind, ProxyPdfOutcome,
};
pub use registry::{preset_login_url, presets, InstitutionProxyPreset};
pub use session::{install_browser_pdf_fetcher, install_browser_pdf_probe};
