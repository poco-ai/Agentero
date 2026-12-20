//! Tauri command shell for remote layout providers: resolves credentials
//! from settings, wraps the Tauri handle as a core [`AppHandle`] for progress
//! events, and dispatches to the engine registry owned by `agentero_core`.
//!
//! [`AppHandle`]: crate::core::app_handle::AppHandle

use super::MAX_PDF_BYTES;
use crate::core::error::{AppError, CommandError};
use crate::features::jobs::cancel::{cancel_task, TaskCancelRegistration};
use crate::features::paper::analyze::layout::hosted::engine::{
    engine_for, HostedProviderCredentials, LayoutAnalyzeContext,
};
use crate::features::paper::analyze::layout::hosted::{
    LayoutRemoteAnalyzePdfArgs, LayoutRemoteAnalyzePdfResult, LayoutRemoteProbeArgs,
    LayoutRemoteProbeResult,
};
use crate::features::system::settings::{is_translate_api_key_mask, AppSettingsStore};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

const DEFAULT_REMOTE_PROVIDER: &str = "paddle";
const REMOTE_LAYOUT_CANCELLED: &str = "layout analysis cancelled";

struct RemoteLayoutRun {
    request_id: String,
    registration: Arc<TaskCancelRegistration>,
}

impl RemoteLayoutRun {
    fn register(request_id: String) -> Self {
        let registration = TaskCancelRegistration::register(&request_id);
        Self {
            request_id,
            registration,
        }
    }
}

/// Inject the stored provider access token before any `.await`
/// (managed state must not be held across await).
fn inject_provider_credentials(
    app: &AppHandle,
    provider: &str,
    api_key: &mut Option<String>,
) -> HostedProviderCredentials {
    let store = app.state::<AppSettingsStore>();
    let needs_stored_key = api_key
        .as_deref()
        .map(|k| {
            let t = k.trim();
            t.is_empty() || is_translate_api_key_mask(t)
        })
        .unwrap_or(true);
    if needs_stored_key {
        if let Some(key) = store.layout_api_key(provider) {
            *api_key = Some(key);
        } else if api_key.as_deref().is_some_and(is_translate_api_key_mask) {
            *api_key = None;
        }
    }
    // Move the key out of args so the plaintext never lingers in the
    // Debug-derivable args struct; engines read credentials only.
    HostedProviderCredentials {
        api_key: api_key.take(),
        base_url: store.layout_base_url(provider),
        model: store.layout_model(provider),
        language: store.layout_language(provider),
        is_ocr: store.layout_is_ocr(provider),
        self_hosted: store.layout_self_hosted(provider),
    }
}

fn unknown_provider(provider: &str) -> AppError {
    AppError::message(format!("layout_remote: unknown provider: {provider}"))
}

#[derive(serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPdfSource {
    pub path: String,
    pub identity: String,
}

// Global LCM(1, 2, 3) = 6 permits across all remote layout providers and
// WebViews so `remoteConcurrency` changes apply cleanly without swapping the
// Semaphore out from under in-flight runs.
const MIB: usize = 1024 * 1024;
const PROVIDER_SLOT_LCM: usize = 6;
static UPLOAD_BUDGET: Semaphore = Semaphore::const_new(96);
static REMOTE_LAYOUT_SLOTS: Semaphore = Semaphore::const_new(PROVIDER_SLOT_LCM);

fn provider_slot_permits(cap: usize) -> u32 {
    match cap.clamp(1, 3) {
        1 => 6,
        2 => 3,
        _ => 2,
    }
}

fn budget_units(bytes: usize) -> Result<u32, AppError> {
    if bytes == 0 || bytes > MAX_PDF_BYTES {
        return Err(AppError::message("layout_remote: invalid PDF size"));
    }
    Ok(bytes.div_ceil(MIB) as u32)
}

fn open_paper_pdf(
    app: &AppHandle,
    label: &str,
    source: LayoutPdfSource,
) -> Result<(std::fs::File, String, usize, String), AppError> {
    let denied = || AppError::message("layout_remote: invalid paper PDF");
    let path = PathBuf::from(source.path).canonicalize()?;
    let dir = path.parent().ok_or_else(denied)?;
    if !app.fs_scope().is_allowed(&path)
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        return Err(denied());
    }
    let holders = app.state::<crate::core::vault_session::VaultHolders>();
    let vault = holders
        .vault_keys()
        .into_iter()
        .find(|key| {
            holders.holds(key, label)
                && dir.strip_prefix(key).is_ok_and(|rel| {
                    agentero_core::features::paper::analyze::refs::is_paper_scope(
                        Path::new(key),
                        &rel.to_string_lossy(),
                    )
                })
        })
        .ok_or_else(denied)?;
    agentero_core::features::paper::with_paper_target(dir, Some(&source.identity), |_| {
        let file = std::fs::File::open(&path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(denied());
        }
        let size = usize::try_from(meta.len()).map_err(|_| denied())?;
        Ok((
            file,
            path.file_name()
                .ok_or_else(denied)?
                .to_string_lossy()
                .into_owned(),
            size,
            vault,
        ))
    })
}

#[tauri::command]
pub async fn layout_remote_analyze_pdf(
    app: AppHandle,
    window: tauri::WebviewWindow,
    mut args: LayoutRemoteAnalyzePdfArgs,
    source: Option<LayoutPdfSource>,
) -> Result<LayoutRemoteAnalyzePdfResult, CommandError> {
    use crate::core::log_util::OpTimer;

    let request_id = args
        .request_id
        .take()
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    args.request_id = Some(request_id.clone());
    let run = RemoteLayoutRun::register(request_id);

    let provider = args
        .provider
        .clone()
        .unwrap_or_else(|| DEFAULT_REMOTE_PROVIDER.to_string());
    let Some(engine) = engine_for(&provider) else {
        return Err(CommandError::from(unknown_provider(&provider)));
    };

    // Host keeps the real access token; the WebView sends a `*`-mask or nothing.
    let credentials = inject_provider_credentials(&app, engine.id(), &mut args.api_key);

    let cancel = run.registration.token();
    let slot_permits =
        provider_slot_permits(app.state::<AppSettingsStore>().layout_remote_concurrency());
    let _provider = tokio::select! {
        _ = cancel.cancelled() => return Err(AppError::message(REMOTE_LAYOUT_CANCELLED).into()),
        slot = REMOTE_LAYOUT_SLOTS.acquire_many(slot_permits) => slot.expect("permanent semaphore"),
    };
    let label = window.label().to_owned();
    let local = if let Some(source) = source {
        let app = app.clone();
        let owner = label.clone();
        Some(
            tokio::task::spawn_blocking(move || open_paper_pdf(&app, &owner, source))
                .await
                .map_err(|e| AppError::message(e.to_string()))??,
        )
    } else {
        None
    };
    let bytes = local.as_ref().map_or_else(
        || args.pdf_base64.len().div_ceil(4) * 3,
        |(_, _, bytes, _)| *bytes,
    );
    let units = budget_units(bytes)?;
    let _budget = tokio::select! {
        _ = cancel.cancelled() => return Err(AppError::message(REMOTE_LAYOUT_CANCELLED).into()),
        slot = UPLOAD_BUDGET.acquire_many(units) => slot.expect("permanent semaphore"),
    };
    let pdf_bytes = if let Some((file, name, size, vault)) = local {
        let mut file = tokio::fs::File::from_std(file).take(size as u64 + 1);
        let mut data = Vec::with_capacity(size + 1);
        tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::message(REMOTE_LAYOUT_CANCELLED).into()),
            read = file.read_to_end(&mut data) => {read.map_err(AppError::from)?;}
        };
        if data.len() != size
            || !data.starts_with(b"%PDF-")
            || !app
                .state::<crate::core::vault_session::VaultHolders>()
                .holds(&vault, &label)
        {
            return Err(AppError::message("layout_remote: PDF changed or vault closed").into());
        }
        args.file_name = Some(name);
        Some(data)
    } else {
        None
    };

    let op = OpTimer::start_with(
        "layout_remote_analyze_pdf",
        format!(
            "provider={provider} request_id={} pdf_bytes={}",
            run.request_id, bytes
        ),
    );
    let ctx = LayoutAnalyzeContext {
        pdf_bytes,
        // Progress events reach the WebView through the desktop HostHooks.
        app: crate::features::host_hooks::wrap(&app),
        credentials,
        args,
    };
    let result = tokio::select! {
        result = engine.analyze_pdf(ctx) => result,
        _ = run.registration.token().cancelled() => Err(AppError::message(REMOTE_LAYOUT_CANCELLED)),
    };
    match result {
        Ok(r) => {
            op.finish_ok();
            Ok(r)
        }
        Err(e) => {
            op.finish_err(&e);
            Err(CommandError::from(e))
        }
    }
}

/// Cancel one in-flight remote layout analyze command. Unknown or already
/// settled request ids are a no-op so unmount cleanup can fire unconditionally.
#[tauri::command]
pub fn layout_remote_cancel(request_id: String) -> Result<bool, CommandError> {
    Ok(cancel_task(&request_id))
}

#[tauri::command]
pub async fn layout_remote_probe(
    app: AppHandle,
    mut args: LayoutRemoteProbeArgs,
) -> Result<LayoutRemoteProbeResult, CommandError> {
    use crate::core::log_util::OpTimer;

    let provider = args
        .provider
        .clone()
        .unwrap_or_else(|| DEFAULT_REMOTE_PROVIDER.to_string());
    let Some(engine) = engine_for(&provider) else {
        return Err(CommandError::from(unknown_provider(&provider)));
    };

    let credentials = inject_provider_credentials(&app, engine.id(), &mut args.api_key);

    let op = OpTimer::start("layout_remote_probe");
    match engine.probe(&credentials, args).await {
        Ok(r) => {
            op.finish_ok();
            Ok(r)
        }
        Err(e) => {
            op.finish_err(&e);
            Err(CommandError::from(e))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_reaches_the_registered_run_and_registration_is_removed_on_drop() {
        let first = RemoteLayoutRun::register("layout-remote-test-a".into());
        let token = first.registration.token().clone();
        let cancelled = layout_remote_cancel("layout-remote-test-a".into());
        assert_eq!(cancelled.ok(), Some(true));
        assert!(token.is_cancelled());
        drop(first);
        let settled = layout_remote_cancel("layout-remote-test-a".into());
        assert_eq!(settled.ok(), Some(false));
    }

    #[test]
    fn stale_registration_drop_keeps_a_reused_request_id_active() {
        let stale = RemoteLayoutRun::register("layout-remote-test-b".into());
        let active = RemoteLayoutRun::register("layout-remote-test-b".into());
        drop(stale);
        let cancelled = layout_remote_cancel("layout-remote-test-b".into());
        assert_eq!(cancelled.ok(), Some(true));
        assert!(active.registration.is_cancelled());
    }

    #[test]
    fn provider_slot_permits_scales_lcm_across_supported_caps() {
        assert_eq!(provider_slot_permits(0), 6);
        assert_eq!(provider_slot_permits(1), 6);
        assert_eq!(provider_slot_permits(2), 3);
        assert_eq!(provider_slot_permits(3), 2);
        assert_eq!(provider_slot_permits(9), 2);
    }
}
