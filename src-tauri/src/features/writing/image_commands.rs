//! Desktop-only credential access and a cancellable, typed image job.
//! The job snapshot never carries the manuscript, images, or key.
use crate::core::{blocking::run_blocking, error::CommandError, vault_session::VaultHolders};
use crate::features::jobs::{self, cancel::TaskCancelRegistration, JobCenter, JobKind, RunOutcome};
use agentero_core::features::writing::image::{self, WritingImageRequest};
use tauri::{AppHandle, Manager, WebviewWindow};

#[derive(Clone, Copy, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum WritingImageCredential {
    Missing,
    Session,
    Stored,
}

static SESSION: tokio::sync::Mutex<Option<(String, WritingImageCredential)>> =
    tokio::sync::Mutex::const_new(None);

fn locked() -> CommandError {
    CommandError::new("image_keyring", "System credential store unavailable")
}

fn workspace(window: &WebviewWindow) -> Result<(), CommandError> {
    let holders = window.state::<VaultHolders>();
    if holders
        .vault_keys()
        .iter()
        .any(|key| holders.holds(key, window.label()))
    {
        return Ok(());
    }
    Err(CommandError::message("Open a workspace first"))
}

/// None queries status, an empty string forgets the saved token. Never return the token.
#[tauri::command]
pub async fn writing_image_credential(
    window: WebviewWindow,
    api_key: Option<String>,
    remember: bool,
) -> Result<WritingImageCredential, CommandError> {
    workspace(&window)?;
    let mut session = SESSION.lock().await;
    if api_key.is_none() {
        if let Some((_, status)) = session.as_ref() {
            return Ok(*status);
        }
    }
    // Forgetting a temporary key must also work without a platform keyring.
    if api_key
        .as_deref()
        .is_some_and(|value| value.trim().is_empty())
        && matches!(*session, Some((_, WritingImageCredential::Session)))
    {
        *session = None;
        return Ok(WritingImageCredential::Missing);
    }
    let service = format!("{}.writing", window.config().identifier);
    let result = run_blocking(move || {
        let entry = || keyring::Entry::new(&service, "siliconflow").map_err(|_| locked());
        if let Some(value) = api_key {
            let key = value.trim();
            if key.is_empty() {
                return match entry()?.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => Ok(None),
                    Err(_) => Err(locked()),
                };
            }
            if key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(CommandError::new("image_key", "Invalid API key"));
            }
            if remember {
                entry()?.set_password(key).map_err(|_| locked())?;
                return Ok(Some((key.to_owned(), WritingImageCredential::Stored)));
            }
            return Ok(Some((key.to_owned(), WritingImageCredential::Session)));
        }
        Ok(entry()
            .ok()
            .and_then(|e| e.get_password().ok())
            .map(|s| (s, WritingImageCredential::Stored)))
    })
    .await?;
    *session = result;
    Ok(session
        .as_ref()
        .map_or(WritingImageCredential::Missing, |(_, status)| *status))
}

#[tauri::command]
pub async fn writing_image_cancel(request_id: String) -> Result<bool, CommandError> {
    Ok(jobs::cancel_task(&format!("writing-image:{request_id}")))
}

#[tauri::command]
pub async fn writing_image_generate(
    app: AppHandle,
    window: WebviewWindow,
    vault_path: String,
    request_id: String,
    request: WritingImageRequest,
) -> Result<String, CommandError> {
    let registration = TaskCancelRegistration::register(&format!("writing-image:{request_id}"));
    let vault = jobs::canonicalize_async(&crate::core::fs::resolve_vault(&vault_path)?).await;
    if !app
        .state::<VaultHolders>()
        .holds(&vault.to_string_lossy(), window.label())
    {
        return Err(CommandError::message("Workspace closed"));
    }
    let key = SESSION
        .lock()
        .await
        .as_ref()
        .map(|(key, _)| key.clone())
        .ok_or_else(|| CommandError::new("image_key", "Connect SiliconFlow first"))?;
    JobCenter::run_command(
        app,
        JobKind::WritingImage,
        vault,
        move |_, _, started| async move {
            let cancel = started.cancel_token;
            tokio::select! {
                biased;
                _ = registration.token().cancelled() => {
                    cancel.cancel();
                    Err(CommandError::message("Image request cancelled"))
                },
                _ = cancel.cancelled() => Err(CommandError::message("Image request cancelled")),
                result = image::generate(request, &key) => Ok((result?, RunOutcome::Succeeded)),
            }
        },
    )
    .await
}
