//! Embedded terminal sessions backed by a real PTY.
//!
//! The webview renders the terminal with xterm.js; this module only owns the
//! shell side: one PTY per rail tab, a reader thread feeding a bounded channel
//! (so a flooding command cannot outrun the webview), and the write/resize/kill
//! commands. Session state never leaves the Host, so moving a Dockview panel
//! around does not restart the shell.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::core::error::{AppError, CommandError};
use crate::core::process::{appimage_library_env, AppImageEnvMode};

/// Upper bound on a single read; larger chunks make the webview's per-chunk
/// write callback coarse, smaller chunks add IPC overhead.
const READ_CHUNK_BYTES: usize = 16 * 1024;
/// ~1 MiB of buffered output before the PTY reader blocks. That is the
/// backpressure that keeps `yes` from pinning the webview.
const OUTPUT_QUEUE_CHUNKS: usize = 64;
const MIN_COLS: u16 = 20;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 5;
const MAX_ROWS: u16 = 300;
/// `child.wait()` can return before the PTY buffer reaches the reader; give the
/// reader a brief grace period so the last prompt/line is not lost.
const EXIT_DRAIN_GRACE: Duration = Duration::from_millis(40);

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSpawnArgs {
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSpawnResult {
    pub id: String,
    pub shell: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalChunk {
    /// Base64-encoded raw PTY bytes; empty when the shell has exited.
    pub data: String,
    /// True on the terminal's final chunk.
    pub exited: bool,
    /// Shell exit code when `exited`; `None` when the process was killed
    /// before it could report one.
    pub exit_code: Option<i32>,
}

struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    rx: tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>,
    exited: AtomicBool,
    exit_code: Mutex<Option<i32>>,
    exit_notify: tokio::sync::Notify,
    /// Window that spawned the session; closing that window kills its shells.
    window: String,
    shell: String,
    cwd: String,
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Session>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Session>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_sessions() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Session>>> {
    sessions().lock().unwrap_or_else(|error| error.into_inner())
}

fn lookup(id: &str) -> Result<Arc<Session>, AppError> {
    lock_sessions()
        .get(id)
        .cloned()
        .ok_or_else(|| AppError::domain("terminal_not_found", "the terminal session is gone"))
}

fn remove(id: &str) -> Option<Arc<Session>> {
    lock_sessions().remove(id)
}

/// Sanitize a renderer-supplied size so a bogus resize cannot allocate a huge
/// grid or make the PTY pathologically small.
fn clamp_size(cols: u16, rows: u16) -> (u16, u16) {
    (
        cols.clamp(MIN_COLS, MAX_COLS),
        rows.clamp(MIN_ROWS, MAX_ROWS),
    )
}

/// Resolve the initial working directory and require it to exist.
fn resolve_cwd(raw: Option<&str>) -> Result<PathBuf, AppError> {
    let path = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from(std::path::MAIN_SEPARATOR.to_string()));
    let metadata = std::fs::metadata(&path).map_err(|error| {
        AppError::message(format!(
            "terminal working directory not found ({}): {error}",
            path.display()
        ))
    })?;
    if !metadata.is_dir() {
        return Err(AppError::message(format!(
            "terminal working directory is not a folder: {}",
            path.display()
        )));
    }
    Ok(path)
}

struct ShellSpec {
    program: String,
    args: Vec<String>,
}

/// The user's interactive shell. The environment already comes from the login
/// shell (see `login_shell_env`), so this does not need `-l`: `.zshrc` /
/// `.bashrc` are read because the PTY makes the shell interactive.
fn resolve_shell() -> ShellSpec {
    #[cfg(windows)]
    {
        for program in ["pwsh.exe", "powershell.exe"] {
            if which::which(program).is_ok() {
                return ShellSpec {
                    program: program.to_string(),
                    args: vec!["-NoLogo".to_string()],
                };
            }
        }
        ShellSpec {
            program: "cmd.exe".to_string(),
            args: Vec::new(),
        }
    }
    #[cfg(not(windows))]
    {
        let preferred = std::env::var("SHELL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .filter(|value| Path::new(value).exists());
        let program = preferred.unwrap_or_else(|| {
            let fallback = if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/bash"
            };
            fallback.to_string()
        });
        ShellSpec {
            program,
            args: Vec::new(),
        }
    }
}

fn terminal_env() -> Vec<(String, String)> {
    // GUI apps on macOS/Linux do not inherit the login shell's PATH (or the
    // user's API keys); `login_shell_env` is the same bootstrap BYOA agents
    // use, so the terminal opens with the PATH the user sees in Terminal.app.
    let mut env: HashMap<String, String> = crate::core::process::discover::login_shell_env()
        .map(|snapshot| snapshot.as_ref().clone())
        .unwrap_or_else(|| std::env::vars().collect());
    appimage_library_env(&mut env, AppImageEnvMode::Remove);
    env.insert("TERM".to_string(), "xterm-256color".to_string());
    env.insert("COLORTERM".to_string(), "truecolor".to_string());
    env.insert("TERM_PROGRAM".to_string(), "Agentero".to_string());
    env.insert(
        "TERM_PROGRAM_VERSION".to_string(),
        env!("CARGO_PKG_VERSION").to_string(),
    );
    env.into_iter().collect()
}

/// Spawn a PTY and return the session id. `program`/`args` are split out so
/// tests can run a finite command instead of an interactive shell.
fn spawn_program(
    window: &str,
    program: &str,
    args: &[String],
    cwd: &Path,
    cols: u16,
    rows: u16,
) -> Result<TerminalSpawnResult, AppError> {
    let (cols, rows) = clamp_size(cols, rows);
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| AppError::message(format!("cannot open a pty: {error}")))?;

    let mut command = CommandBuilder::new(program);
    command.args(args);
    command.cwd(cwd);
    command.env_clear();
    for (key, value) in terminal_env() {
        command.env(key, value);
    }

    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| AppError::message(format!("cannot start {program}: {error}")))?;
    let killer = child.clone_killer();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| AppError::message(format!("cannot read the pty: {error}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| AppError::message(format!("cannot write the pty: {error}")))?;
    let master = pair.master;
    // A parent-side slave descriptor would keep the master from reporting EOF
    // after the shell exits.
    drop(pair.slave);

    let (tx, rx) = mpsc::channel::<Vec<u8>>(OUTPUT_QUEUE_CHUNKS);
    // The watcher keeps a sender alive so the channel only closes after the
    // exit code is stored; the reader's own sender closes when it hits EOF.
    let keep_alive = tx.clone();

    let session = Arc::new(Session {
        master: Mutex::new(master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
        rx: tokio::sync::Mutex::new(rx),
        exited: AtomicBool::new(false),
        exit_code: Mutex::new(None),
        exit_notify: tokio::sync::Notify::new(),
        window: window.to_string(),
        shell: program.to_string(),
        cwd: cwd.to_string_lossy().to_string(),
    });

    let id = uuid::Uuid::new_v4().to_string();
    lock_sessions().insert(id.clone(), Arc::clone(&session));

    let reader_thread = std::thread::Builder::new()
        .name("agentero-pty-read".to_string())
        .spawn(move || {
            let mut buffer = vec![0u8; READ_CHUNK_BYTES];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        // Blocks when the webview is behind; that is the
                        // backpressure that stops the shell from flooding IPC.
                        if tx.blocking_send(buffer[..read].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

    if let Err(error) = reader_thread {
        let _ = remove(&id);
        return Err(AppError::message(format!(
            "cannot start the pty reader: {error}"
        )));
    }

    let watcher_session = Arc::clone(&session);
    let watcher_id = id.clone();
    let watcher = std::thread::Builder::new()
        .name("agentero-pty-exit".to_string())
        .spawn(move || {
            let code = child.wait().ok().map(|status| status.exit_code() as i32);
            // Let the reader drain the final bytes before announcing the exit.
            std::thread::sleep(EXIT_DRAIN_GRACE);
            {
                let mut slot = watcher_session
                    .exit_code
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                *slot = code;
            }
            watcher_session.exited.store(true, Ordering::Release);
            watcher_session.exit_notify.notify_one();
            // Closing the last sender lets a waiting `read_next` finish even if
            // the reader is still blocked on a lingering background process.
            drop(keep_alive);
            // Nothing else owns the session once the shell is gone.
            remove(&watcher_id);
        });
    if let Err(error) = watcher {
        let _ = remove(&id);
        return Err(AppError::message(format!(
            "cannot watch the terminal process: {error}"
        )));
    }

    Ok(TerminalSpawnResult {
        id,
        shell: session.shell.clone(),
        cwd: session.cwd.clone(),
    })
}

/// Spawn the user's shell in `cwd`.
pub fn spawn(window: &str, args: TerminalSpawnArgs) -> Result<TerminalSpawnResult, AppError> {
    let cwd = resolve_cwd(args.cwd.as_deref())?;
    let shell = resolve_shell();
    spawn_program(
        window,
        &shell.program,
        &shell.args,
        &cwd,
        args.cols,
        args.rows,
    )
}

/// Wait for the next output chunk or the terminal's exit.
pub async fn read_next(id: &str) -> Result<TerminalChunk, AppError> {
    let session = match lookup(id) {
        Ok(session) => session,
        // The tab may close between kill and read; report a finished session
        // instead of an error the renderer has to special-case.
        Err(error) if error.code() == "terminal_not_found" => {
            return Ok(TerminalChunk {
                data: String::new(),
                exited: true,
                exit_code: None,
            });
        }
        Err(error) => return Err(error),
    };
    let mut rx = session.rx.lock().await;
    loop {
        match rx.try_recv() {
            Ok(bytes) => return Ok(data_chunk(bytes)),
            Err(mpsc::error::TryRecvError::Empty) => {
                if session.exited.load(Ordering::Acquire) {
                    return Ok(finish(id, &session));
                }
                tokio::select! {
                    biased;
                    message = rx.recv() => {
                        return Ok(match message {
                            Some(bytes) => data_chunk(bytes),
                            None => finish(id, &session),
                        });
                    }
                    _ = session.exit_notify.notified() => continue,
                }
            }
            Err(mpsc::error::TryRecvError::Disconnected) => return Ok(finish(id, &session)),
        }
    }
}

fn data_chunk(bytes: Vec<u8>) -> TerminalChunk {
    TerminalChunk {
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        exited: false,
        exit_code: None,
    }
}

fn finish(id: &str, session: &Session) -> TerminalChunk {
    let code = *session
        .exit_code
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    remove(id);
    TerminalChunk {
        data: String::new(),
        exited: true,
        exit_code: code,
    }
}

pub fn write(id: &str, data: &str) -> Result<(), AppError> {
    let session = lookup(id)?;
    let mut writer = session
        .writer
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    writer.write_all(data.as_bytes()).map_err(|error| {
        AppError::domain(
            "terminal_write_failed",
            format!("the terminal is no longer accepting input: {error}"),
        )
    })?;
    writer.flush().map_err(|error| {
        AppError::domain(
            "terminal_write_failed",
            format!("the terminal is no longer accepting input: {error}"),
        )
    })
}

pub fn resize(id: &str, cols: u16, rows: u16) -> Result<(), AppError> {
    let (cols, rows) = clamp_size(cols, rows);
    let session = lookup(id)?;
    let master = session
        .master
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| AppError::message(format!("cannot resize the terminal: {error}")))
}

pub fn kill(id: &str) -> Result<(), AppError> {
    let Ok(session) = lookup(id) else {
        // Closing a tab after the shell exited is not an error.
        return Ok(());
    };
    let mut killer = session
        .killer
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    // The exit watcher owns removal, so a pending `terminal_read` can still
    // deliver the final chunk instead of racing the map removal.
    match killer.kill() {
        Ok(()) => Ok(()),
        // The process may already be gone.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::message(format!(
            "cannot stop the terminal: {error}"
        ))),
    }
}

/// Kill every shell owned by a window (called when that window is destroyed).
pub fn close_window_sessions(window: &str) {
    let ids: Vec<String> = lock_sessions()
        .iter()
        .filter(|(_, session)| session.window == window)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        let _ = kill(&id);
    }
}

/// Kill every shell (called on app exit so no child outlives the Host).
pub fn shutdown_all() {
    let ids: Vec<String> = lock_sessions().keys().cloned().collect();
    for id in ids {
        let _ = kill(&id);
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

fn ensure_main_window(window: &tauri::WebviewWindow) -> Result<(), AppError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(AppError::domain(
            "terminal_forbidden",
            "the embedded terminal is only available in the main window",
        ))
    }
}

#[tauri::command]
pub async fn terminal_spawn(
    window: tauri::WebviewWindow,
    args: TerminalSpawnArgs,
) -> Result<TerminalSpawnResult, CommandError> {
    if let Err(error) = ensure_main_window(&window) {
        return Err(CommandError::from(error));
    }
    match spawn(window.label(), args) {
        Ok(result) => Ok(result),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub async fn terminal_read(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<TerminalChunk, CommandError> {
    if let Err(error) = ensure_main_window(&window) {
        return Err(CommandError::from(error));
    }
    match read_next(&id).await {
        Ok(chunk) => Ok(chunk),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub async fn terminal_write(
    window: tauri::WebviewWindow,
    id: String,
    data: String,
) -> Result<(), CommandError> {
    if let Err(error) = ensure_main_window(&window) {
        return Err(CommandError::from(error));
    }
    match write(&id, &data) {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub async fn terminal_resize(
    window: tauri::WebviewWindow,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), CommandError> {
    if let Err(error) = ensure_main_window(&window) {
        return Err(CommandError::from(error));
    }
    match resize(&id, cols, rows) {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}

#[tauri::command]
pub async fn terminal_kill(window: tauri::WebviewWindow, id: String) -> Result<(), CommandError> {
    if let Err(error) = ensure_main_window(&window) {
        return Err(CommandError::from(error));
    }
    match kill(&id) {
        Ok(()) => Ok(()),
        Err(error) => Err(CommandError::from(error)),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_absurd_sizes() {
        assert_eq!(clamp_size(0, 0), (MIN_COLS, MIN_ROWS));
        assert_eq!(clamp_size(u16::MAX, u16::MAX), (MAX_COLS, MAX_ROWS));
        assert_eq!(clamp_size(120, 40), (120, 40));
    }

    #[test]
    fn rejects_missing_cwd() {
        let error = resolve_cwd(Some("/definitely/not/a/real/dir")).unwrap_err();
        assert!(error.to_string().contains("not found"));
    }

    #[test]
    fn shell_program_is_not_empty() {
        assert!(!resolve_shell().program.trim().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streams_output_and_exit_code() {
        let cwd = std::env::temp_dir();
        let result = spawn_program(
            "test-window",
            "/bin/sh",
            &["-c".to_string(), "printf 'pty-hello'; exit 3".to_string()],
            &cwd,
            80,
            24,
        )
        .expect("spawn pty");

        let mut output = String::new();
        let mut exit = None;
        for _ in 0..64 {
            let chunk = read_next(&result.id).await.expect("read chunk");
            if !chunk.data.is_empty() {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(chunk.data)
                    .expect("decode chunk");
                output.push_str(&String::from_utf8_lossy(&bytes));
            }
            if chunk.exited {
                exit = chunk.exit_code;
                break;
            }
        }
        assert!(output.contains("pty-hello"), "output was {output:?}");
        assert_eq!(exit, Some(3));
        assert!(lookup(&result.id).is_err(), "session should be released");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_releases_a_running_shell() {
        let cwd = std::env::temp_dir();
        let result = spawn_program(
            "test-window",
            "/bin/sh",
            &["-c".to_string(), "sleep 30".to_string()],
            &cwd,
            80,
            24,
        )
        .expect("spawn pty");
        kill(&result.id).expect("kill pty");
        let chunk = read_next(&result.id).await.expect("read exit");
        assert!(chunk.exited);
        assert!(lookup(&result.id).is_err());
    }
}
