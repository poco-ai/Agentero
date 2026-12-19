/// Emit a typed event globally to all windows.
pub fn emit_global<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    event: &E,
) -> tauri::Result<()> {
    let res = event.emit(app);
    if let Err(ref err) = res {
        log::debug!(
            target: "agentero::events",
            "emit_global `{}` failed: {err}",
            E::NAME
        );
    }
    res
}

/// Emit a typed event to a single webview window by label.
pub fn emit_window<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    label: &str,
    event: &E,
) -> tauri::Result<()> {
    let res = event.emit_to(app, tauri::EventTarget::webview_window(label));
    if let Err(ref err) = res {
        log::debug!(
            target: "agentero::events",
            "emit_window `{}` -> `{label}` failed: {err}",
            E::NAME
        );
    }
    res
}

/// Emit a typed event to a list of webview windows by label.
/// Returns `Ok(())` when at least one window received the event (or the list is
/// empty); otherwise returns the last delivery error.
pub fn emit_windows<R: tauri::Runtime, E: tauri_specta::Event + serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    labels: impl IntoIterator<Item = String>,
    event: &E,
) -> Result<(), String> {
    let mut had_any = false;
    let mut delivered = false;
    let mut last_error = None;
    for label in labels {
        had_any = true;
        match emit_window(app, &label, event) {
            Ok(()) => delivered = true,
            Err(error) => last_error = Some(error.to_string()),
        }
    }
    if !had_any || delivered {
        Ok(())
    } else {
        Err(last_error.unwrap_or_else(|| format!("failed to emit `{}`", E::NAME)))
    }
}
