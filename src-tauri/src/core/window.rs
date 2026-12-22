/// Bring an existing singleton window back to the front, restoring it if the
/// user minimized it.
///
/// `set_focus` alone is not enough on Windows: tao only calls
/// `SetForegroundWindow` for a window that is visible and not minimized, so a
/// minimized Settings / feature / document window silently ignores the click.
/// `unminimize` and `show` are queued onto the event loop when called from an
/// async command, so a `set_focus` right after them would still read the stale
/// minimized state. Run the sequence on the main thread, where each call is
/// applied to the window state before the next one reads it. macOS and Linux
/// keep plain `set_focus` — their implementations already deminiaturize and
/// raise the window.
pub(crate) fn raise_existing_window(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        });
    }
    #[cfg(not(windows))]
    let _ = window.set_focus();
}
