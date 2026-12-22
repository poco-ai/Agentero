use serde::{Deserialize, Serialize};
use tauri::WebviewWindow;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum BrowserAnnotationMode {
    Element,
    Text,
    Region,
}

#[derive(Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAnnotationUi {
    pub primary: String,
    pub primary_foreground: String,
    pub types: std::collections::HashMap<String, String>,
}

#[derive(Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BrowserAnnotationCommand {
    Start { ui: BrowserAnnotationUi },
    Cancel,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, specta::Type)]
pub struct BrowserAnnotationRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, specta::Type)]
pub struct BrowserAnnotationViewport {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PageSelection {
    pub id: String,
    pub mode: BrowserAnnotationMode,
    pub text: String,
    pub element_type: String,
    pub selector: Option<String>,
    pub rect: BrowserAnnotationRect,
    pub viewport: BrowserAnnotationViewport,
    pub scroll_x: f64,
    pub scroll_y: f64,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAnnotationCapture {
    url: String,
    title: String,
    captured_at: String,
    mode: BrowserAnnotationMode,
    text: String,
    element_type: String,
    selector: Option<String>,
    rect: BrowserAnnotationRect,
    viewport: BrowserAnnotationViewport,
    image: crate::features::agent::models::PromptImage,
}

#[tauri::command]
pub async fn sidebar_browser_annotation_command(
    window: WebviewWindow,
    view_id: String,
    command: BrowserAnnotationCommand,
) -> Result<Option<BrowserAnnotationCapture>, crate::core::error::CommandError> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        desktop::execute(window, view_id, command)
            .await
            .map_err(Into::into)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (window, view_id, command);
        Err("Embedded browsing is available on desktop".into())
    }
}

pub(super) fn valid_selection(selection: &PageSelection) -> bool {
    let r = selection.rect;
    let v = selection.viewport;
    selection.text.chars().count() <= 4000
        && selection.element_type.len() <= 32
        && selection.selector.as_ref().is_none_or(|s| s.len() <= 1000)
        && [
            r.x,
            r.y,
            r.width,
            r.height,
            v.width,
            v.height,
            selection.scroll_x,
            selection.scroll_y,
        ]
        .iter()
        .all(|n| n.is_finite())
        && v.width > 0.0
        && v.width <= 32768.0
        && v.height > 0.0
        && v.height <= 32768.0
        && r.x >= 0.0
        && r.y >= 0.0
        && r.width >= 1.0
        && r.height >= 1.0
        && r.x + r.width <= v.width + 1.0
        && r.y + r.height <= v.height + 1.0
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod desktop {
    use super::*;
    use crate::app::sidebar_browser::{cookie_commands::desktop::on_main, native};
    use base64::Engine;
    use std::time::Duration;

    async fn verify_geometry(
        window: &WebviewWindow,
        view_id: &str,
        selection: &PageSelection,
    ) -> Result<(), String> {
        let label = window.label().to_owned();
        let view_id = view_id.to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        on_main(window, move || {
            native::annotation_geometry(&label, &view_id, tx)
        })
        .await?;
        let raw = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .map_err(|_| "Browser viewport changed; select again")?
            .map_err(|_| "Browser page was closed")?;
        let value: serde_json::Value =
            serde_json::from_str(&raw).map_err(|_| "Invalid browser viewport")?;
        let geometry: serde_json::Value = if let Some(raw) = value.as_str() {
            serde_json::from_str(raw).map_err(|_| "Invalid browser viewport")?
        } else {
            value
        };
        for (key, expected) in [
            ("width", selection.viewport.width),
            ("height", selection.viewport.height),
            ("scrollX", selection.scroll_x),
            ("scrollY", selection.scroll_y),
        ] {
            if !geometry
                .get(key)
                .and_then(|v| v.as_f64())
                .is_some_and(|actual| (actual - expected).abs() < 1.0)
            {
                return Err("Browser viewport changed; select again".into());
            }
        }
        for (key, expected) in [
            ("x", selection.rect.x),
            ("y", selection.rect.y),
            ("width", selection.rect.width),
            ("height", selection.rect.height),
        ] {
            if !geometry
                .get("rect")
                .and_then(|r| r.get(key))
                .and_then(|v| v.as_f64())
                .is_some_and(|actual| (actual - expected).abs() < 1.0)
            {
                return Err("Browser selection moved; select again".into());
            }
        }
        Ok(())
    }

    pub(super) async fn execute(
        window: WebviewWindow,
        view_id: String,
        command: BrowserAnnotationCommand,
    ) -> Result<Option<BrowserAnnotationCapture>, String> {
        let label = window.label().to_owned();
        if matches!(command, BrowserAnnotationCommand::Cancel) {
            on_main(&window, move || {
                native::cancel_annotation(&label, &view_id);
                Ok(())
            })
            .await?;
            return Ok(None);
        }
        let BrowserAnnotationCommand::Start { ui } = command else {
            unreachable!()
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        let request_label = label.clone();
        let request_view = view_id.clone();
        let stamp = on_main(&window, move || {
            native::start_annotation(&request_label, &request_view, ui, tx)
        })
        .await?;
        let selected = match tokio::time::timeout(Duration::from_secs(180), rx).await {
            Ok(Ok(result)) => result?,
            _ => {
                let _ = on_main(&window, move || {
                    native::cancel_annotation(&label, &view_id);
                    Ok(())
                })
                .await;
                return Err("Browser selection was interrupted".into());
            }
        };
        let Some(selected) = selected else {
            return Ok(None);
        };
        if !valid_selection(&selected) {
            return Err("Invalid browser selection".into());
        }
        verify_geometry(&window, &view_id, &selected).await?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let capture_label = label.clone();
        let capture_view = view_id.clone();
        let capture_stamp = stamp.clone();
        let (url, title) = on_main(&window, move || {
            native::capture_annotation(&capture_label, &capture_view, &capture_stamp, tx)
        })
        .await?;
        let image = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .map_err(|_| "Browser screenshot timed out")?
            .map_err(|_| "Browser screenshot was interrupted")??;
        verify_geometry(&window, &view_id, &selected).await?;
        on_main(&window, move || {
            native::validate_annotation(&label, &view_id, &stamp)
        })
        .await?;
        if image.len() > 16 * 1024 * 1024 {
            return Err("Browser screenshot is too large".into());
        }
        let mut url = url;
        url.set_query(None);
        url.set_fragment(None);
        Ok(Some(BrowserAnnotationCapture {
            url: url.to_string(),
            title,
            captured_at: chrono::Utc::now().to_rfc3339(),
            mode: selected.mode,
            text: selected.text,
            element_type: selected.element_type,
            selector: selected.selector,
            rect: selected.rect,
            viewport: selected.viewport,
            image: crate::features::agent::models::PromptImage {
                data: base64::engine::general_purpose::STANDARD.encode(image),
                mime_type: "image/png".into(),
            },
        }))
    }
}
