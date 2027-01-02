//! On-demand TinyTeX downloader and installer for macOS & Linux.
//!
//! Uses `crate::core::http::client_builder()` so explicit proxy settings and
//! OS system proxies (Windows HKCU, macOS `scutil`, Linux env) work out of the
//! box, streams directly to a same-filesystem staging file with cancellation
//! and `job:progress` updates, and unpacks via system `tar` into
//! `agentero_core::paths::agentero_data_dir()/tinytex` (guaranteed space-free).

use super::{collect_detected_engines, managed_tinytex_dir, LatexEngine};
use crate::core::error::{AppError, CommandError};
use crate::core::http;
use crate::core::process::SanitizeAppImageEnv;
use crate::features::jobs::cancel;
use agentero_core::features::paper::import::download::AssetDownloadProgress;
use serde::Serialize;
#[cfg(test)]
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const TARGET: &str = "agentero::compile::install";
const TINYTEX_DAILY_BASE: &str =
    "https://github.com/rstudio/tinytex-releases/releases/download/daily";
const TINYTEX_UNIX_SCRIPT: &str = "https://yihui.org/tinytex/install-bin-unix.sh";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const TLMGR_TIMEOUT: Duration = Duration::from_secs(60);
/// Reject HTML error pages / truncated downloads (TinyTeX archives are ~150-200 MB).
const MIN_ARCHIVE_BYTES: u64 = 20 * 1024 * 1024;
const PROGRESS_PHASE_DOWNLOAD: &str = "latex-runtime";
const PROGRESS_PHASE_EXTRACT: &str = "latex-extract";

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LatexInstallInfo {
    pub can_install: bool,
    pub installed_managed: bool,
    pub install_dir: String,
    pub download_url: Option<String>,
    pub manual_command: Option<String>,
    pub proxy_url: Option<String>,
}

fn tinytex_asset_name() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        return Some("TinyTeX-darwin.tar.xz");
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        return Some("TinyTeX-linux-x86_64.tar.xz");
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        return Some("TinyTeX-linux-arm64.tar.xz");
    }
    #[allow(unreachable_code)]
    None
}

fn tinytex_download_url() -> Option<String> {
    tinytex_asset_name().map(|asset| format!("{TINYTEX_DAILY_BASE}/{asset}"))
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn manual_install_command(proxy: Option<&str>) -> Option<String> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let base = format!("curl -fsSL {TINYTEX_UNIX_SCRIPT} | TINYTEX_INSTALLER=TinyTeX sh");
        if let Some(proxy_url) = proxy.map(str::trim).filter(|s| !s.is_empty()) {
            let q = shell_single_quote(proxy_url);
            return Some(format!(
                "HTTPS_PROXY={q} HTTP_PROXY={q} ALL_PROXY={q} sh -c {}",
                shell_single_quote(&base)
            ));
        }
        Some(base)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = proxy;
        None
    }
}

fn tinytex_relative_bin_dir(root: &Path, tool: &str) -> Option<PathBuf> {
    fs::read_dir(root.join("bin"))
        .ok()?
        .flatten()
        .map(|entry| Path::new("bin").join(entry.file_name()))
        .find(|dir| root.join(dir).join(tool).is_file())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const RTEX_BIN: &str = "rtex-bin";

/// rtex reads this path from the environment even when TinyTeX is installed
/// later in the same session. The archive determines the actual bin/<arch>.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn managed_rtex_bin_dir() -> Option<PathBuf> {
    tinytex_asset_name().map(|_| managed_tinytex_dir().join(RTEX_BIN))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stage_rtex_bin(root: &Path) -> Result<(), AppError> {
    if let Some(bin) = tinytex_relative_bin_dir(root, "lualatex") {
        // A relative link moves with the staged runtime, including on rollback.
        std::os::unix::fs::symlink(bin, root.join(RTEX_BIN))?;
    }
    Ok(())
}

fn install_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn cancel_error() -> AppError {
    AppError::message("background task cancelled")
}

fn check_cancelled(token: &CancellationToken) -> Result<(), AppError> {
    if token.is_cancelled() {
        return Err(cancel_error());
    }
    Ok(())
}

fn emit_progress(
    app: &AppHandle,
    task_id: Option<&str>,
    phase: &str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    progress: Option<u8>,
) {
    let Some(task_id) = task_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    crate::features::jobs::emit_job_progress(
        app,
        &AssetDownloadProgress {
            task_id: task_id.to_string(),
            phase: phase.to_string(),
            downloaded_bytes,
            total_bytes,
            progress,
            current_count: None,
            total_count: None,
        },
    );
}

pub(crate) fn apply_proxy_env(command: &mut Command, proxy: Option<&str>) {
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        command.env_remove(key);
    }
    let Some(proxy) = proxy.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        command.env(key, proxy);
    }
    let no_proxy = crate::features::agent::models::merge_no_proxy(
        std::env::var("NO_PROXY")
            .or_else(|_| std::env::var("no_proxy"))
            .ok()
            .as_ref(),
    );
    command.env("NO_PROXY", &no_proxy);
    command.env("no_proxy", &no_proxy);
}

fn find_extracted_tinytex_root(extract_dir: &Path) -> Result<PathBuf, AppError> {
    if extract_dir.join("bin").is_dir() {
        return Ok(extract_dir.to_path_buf());
    }
    let entries = fs::read_dir(extract_dir)?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.join("bin").is_dir() {
            return Ok(path);
        }
    }
    Err(AppError::message(
        "extracted TinyTeX archive does not contain a bin directory",
    ))
}

async fn download_archive(
    url: &str,
    dest: &Path,
    app: &AppHandle,
    task_id: Option<&str>,
    cancel: &CancellationToken,
) -> Result<(), AppError> {
    let client = http::client_builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .user_agent(http::USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| AppError::message(format!("http client error: {e}")))?;

    emit_progress(app, task_id, PROGRESS_PHASE_DOWNLOAD, 0, None, Some(0));

    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(cancel_error()),
        res = client.get(url).header("Accept", "application/octet-stream,*/*").send() => {
            res.map_err(|e| AppError::message(format!("failed to download TinyTeX ({}): {}", url, e.without_url())))?
        }
    };

    if !response.status().is_success() {
        return Err(AppError::message(format!(
            "TinyTeX download failed with HTTP {}",
            response.status()
        )));
    }

    let total = response.content_length();
    let mut file = fs::File::create(dest)?;
    let mut response = response;
    let mut written: u64 = 0;
    let mut last_emit: u64 = 0;

    loop {
        let chunk = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancel_error()),
            next = response.chunk() => {
                next.map_err(|e| AppError::message(format!("TinyTeX download stream error: {}", e.without_url())))?
            }
        };
        let Some(chunk) = chunk else {
            break;
        };
        file.write_all(&chunk)?;
        written = written.saturating_add(chunk.len() as u64);

        if written.saturating_sub(last_emit) >= 256 * 1024 || total == Some(written) {
            // Reserve 90..100 for archive extraction so the bar advances smoothly.
            let pct = total.and_then(|t| {
                written
                    .saturating_mul(90)
                    .checked_div(t)
                    .map(|p| p.min(90) as u8)
            });
            emit_progress(app, task_id, PROGRESS_PHASE_DOWNLOAD, written, total, pct);
            last_emit = written;
        }
    }

    file.flush()?;
    if written < MIN_ARCHIVE_BYTES {
        return Err(AppError::message(format!(
            "downloaded TinyTeX archive is unexpectedly small ({written} bytes)"
        )));
    }
    Ok(())
}

const EXTRACT_ARCHIVE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

async fn extract_archive(
    archive: &Path,
    extract_dir: &Path,
    cancel: &CancellationToken,
) -> Result<(), AppError> {
    let mut cmd = Command::new("tar");
    cmd.arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(extract_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    cmd.sanitize_appimage_env();
    crate::core::process::hide_console_window_tokio(&mut cmd);

    let child = crate::core::process::ProcessTree::spawn(&mut cmd)
        .map_err(|e| AppError::message(format!("failed to run tar: {e}")))?;

    let output = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(cancel_error()),
        res = tokio::time::timeout(EXTRACT_ARCHIVE_TIMEOUT, child.wait_with_output()) => {
            match res {
                Ok(Ok(out)) => out,
                Ok(Err(e)) => return Err(AppError::message(format!("tar extraction failed: {e}"))),
                Err(_) => return Err(AppError::message(format!(
                    "tar extraction timed out after {}s",
                    EXTRACT_ARCHIVE_TIMEOUT.as_secs()
                ))),
            }
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let tail: String = stderr.chars().take(600).collect();
        let mut msg = if tail.is_empty() {
            format!("tar exited with {}", output.status)
        } else {
            format!("tar extraction failed: {tail}")
        };
        if cfg!(target_os = "linux")
            && (tail.contains("xz") || tail.contains("Cannot exec") || tail.contains("not found"))
        {
            msg.push_str(" (install xz-utils / xz if missing)");
        }
        return Err(AppError::message(msg));
    }
    Ok(())
}

async fn run_postinstall_tlmgr(dest: &Path) {
    let Some(bin_dir) = fs::read_dir(dest.join("bin"))
        .ok()
        .and_then(|entries| entries.flatten().map(|e| e.path()).find(|p| p.is_dir()))
    else {
        return;
    };
    let tlmgr = bin_dir.join("tlmgr");
    if !tlmgr.is_file() {
        return;
    }

    let mut cmd = Command::new(&tlmgr);
    cmd.args(["postaction", "install", "script", "xetex"]);
    cmd.sanitize_appimage_env();
    crate::core::process::hide_console_window_tokio(&mut cmd);

    let mut paths = vec![bin_dir];
    paths.extend(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    ));
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
    }
    let proxy = http::effective_proxy_url();
    apply_proxy_env(&mut cmd, proxy.as_deref());

    match tokio::time::timeout(
        TLMGR_TIMEOUT,
        crate::core::process::command_output(&mut cmd),
    )
    .await
    {
        Ok(Ok(out)) if out.status.success() => {
            log::debug!(target: TARGET, "tlmgr postaction install script xetex succeeded");
        }
        Ok(Ok(out)) => {
            log::warn!(
                target: TARGET,
                "tlmgr postaction exited with {}: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(Err(e)) => {
            log::warn!(target: TARGET, "tlmgr postaction failed to run: {e}");
        }
        Err(_) => {
            log::warn!(target: TARGET, "tlmgr postaction timed out");
        }
    }
}

#[tauri::command]
pub async fn latex_install_info() -> Result<LatexInstallInfo, CommandError> {
    let proxy_url = http::effective_proxy_url();
    Ok(LatexInstallInfo {
        can_install: tinytex_asset_name().is_some(),
        installed_managed: tinytex_relative_bin_dir(&managed_tinytex_dir(), "latexmk").is_some(),
        install_dir: managed_tinytex_dir().to_string_lossy().into_owned(),
        download_url: tinytex_download_url(),
        manual_command: manual_install_command(proxy_url.as_deref()),
        proxy_url,
    })
}

#[tauri::command]
pub fn cancel_latex_install(task_id: String) -> Result<bool, CommandError> {
    Ok(cancel::cancel_task(&format!(
        "latex-install:{}",
        task_id.trim()
    )))
}

#[tauri::command]
pub async fn install_latex_runtime(
    app: AppHandle,
    task_id: Option<String>,
) -> Result<Vec<LatexEngine>, CommandError> {
    use crate::features::jobs::{JobCenter, JobKind, RunOutcome};
    JobCenter::run_command(
        app,
        JobKind::LatexInstall,
        "",
        move |_, app, started| async move {
            let cancel = started.cancel_token;
            let _legacy = task_id.as_deref().map(|id| {
                cancel::TaskCancelRegistration::new(
                    &format!("latex-install:{}", id.trim()),
                    &cancel,
                )
            });
            let engines = install_managed_runtime(app, Some(started.snapshot.id), cancel).await?;
            Ok((engines, RunOutcome::Succeeded))
        },
    )
    .await
}

async fn install_managed_runtime(
    app: AppHandle,
    task_id: Option<String>,
    cancel: CancellationToken,
) -> Result<Vec<LatexEngine>, CommandError> {
    let Some(url) = tinytex_download_url() else {
        return Err(AppError::message(
            "automatic LaTeX install is only supported on macOS and Linux",
        )
        .into());
    };
    let Some(asset) = tinytex_asset_name() else {
        return Err(AppError::message(
            "automatic LaTeX install is not supported on this architecture",
        )
        .into());
    };

    if let Err(err) = check_cancelled(&cancel) {
        return Err(err.into());
    }

    let _lock = install_lock().lock().await;
    if let Err(err) = check_cancelled(&cancel) {
        return Err(err.into());
    }

    let data_dir = agentero_core::paths::agentero_data_dir();
    if let Err(err) = fs::create_dir_all(&data_dir) {
        return Err(err.into());
    }
    let staging = match tempfile::tempdir_in(&data_dir) {
        Ok(dir) => dir,
        Err(err) => return Err(err.into()),
    };
    let archive_path = staging.path().join(asset);
    let extract_dir = staging.path().join("extract");
    if let Err(err) = fs::create_dir_all(&extract_dir) {
        return Err(err.into());
    }

    log::info!(target: TARGET, "downloading TinyTeX from {url}");
    if let Err(err) = download_archive(&url, &archive_path, &app, task_id.as_deref(), &cancel).await
    {
        return Err(err.into());
    }

    emit_progress(
        &app,
        task_id.as_deref(),
        PROGRESS_PHASE_EXTRACT,
        0,
        None,
        Some(92),
    );
    if let Err(err) = extract_archive(&archive_path, &extract_dir, &cancel).await {
        return Err(err.into());
    }

    let extracted_root = match find_extracted_tinytex_root(&extract_dir) {
        Ok(path) => path,
        Err(err) => return Err(err.into()),
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    stage_rtex_bin(&extracted_root)?;

    let dest = managed_tinytex_dir();
    // Commit the staged runtime atomically, without interrupting rollback.
    check_cancelled(&cancel)?;
    let backup = staging.path().join("previous");
    let had_previous = dest.exists();
    if had_previous {
        if let Err(err) = fs::rename(&dest, &backup) {
            return Err(AppError::message(format!(
                "failed to stage previous TinyTeX directory: {err}"
            ))
            .into());
        }
    }
    if let Err(err) = fs::rename(&extracted_root, &dest) {
        if had_previous {
            let _ = fs::rename(&backup, &dest);
        }
        return Err(AppError::message(format!(
            "failed to install TinyTeX into {}: {err}",
            dest.display()
        ))
        .into());
    }

    run_postinstall_tlmgr(&dest).await;

    let engines = collect_detected_engines();
    if engines.is_empty() {
        return Err(AppError::message(
            "TinyTeX was extracted, but no usable LaTeX engines were found",
        )
        .into());
    }
    log::info!(
        target: TARGET,
        "TinyTeX ready at {} ({} engines)",
        dest.display(),
        engines.len()
    );
    Ok(engines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn manual_command_without_proxy_is_plain_unix_script() {
        let cmd = manual_install_command(None).unwrap();
        assert_eq!(
            cmd,
            "curl -fsSL https://yihui.org/tinytex/install-bin-unix.sh | TINYTEX_INSTALLER=TinyTeX sh"
        );
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn manual_command_with_proxy_quotes_url_safely() {
        let cmd = manual_install_command(Some("http://127.0.0.1:7890")).unwrap();
        assert!(cmd.contains("HTTPS_PROXY='http://127.0.0.1:7890'"));
        assert!(cmd.contains("HTTP_PROXY='http://127.0.0.1:7890'"));
        assert!(cmd.contains("ALL_PROXY='http://127.0.0.1:7890'"));

        let quoted = manual_install_command(Some("http://user:p'w@127.0.0.1:7890")).unwrap();
        assert!(quoted.contains("HTTPS_PROXY='http://user:p'\\''w@127.0.0.1:7890'"));
    }

    #[test]
    fn finds_extracted_root_for_macos_and_linux_layouts() {
        let mac_tmp = tempfile::tempdir().unwrap();
        let mac_bin = mac_tmp
            .path()
            .join("TinyTeX")
            .join("bin")
            .join("universal-darwin");
        fs::create_dir_all(&mac_bin).unwrap();
        assert_eq!(
            find_extracted_tinytex_root(mac_tmp.path()).unwrap(),
            mac_tmp.path().join("TinyTeX")
        );

        let linux_tmp = tempfile::tempdir().unwrap();
        let linux_bin = linux_tmp
            .path()
            .join(".TinyTeX")
            .join("bin")
            .join("x86_64-linux");
        fs::create_dir_all(&linux_bin).unwrap();
        assert_eq!(
            find_extracted_tinytex_root(linux_tmp.path()).unwrap(),
            linux_tmp.path().join(".TinyTeX")
        );
    }

    #[test]
    fn apply_proxy_env_sets_proxy_and_loopback_bypass() {
        let mut cmd = Command::new("tlmgr");
        apply_proxy_env(&mut cmd, Some("http://127.0.0.1:7890"));
        // Windows coalesces differently cased names into one environment entry.
        // On Unix each spelling must be present independently.
        let env_key = |key: &str| {
            if cfg!(windows) {
                key.to_ascii_uppercase()
            } else {
                key.to_owned()
            }
        };
        let envs: HashMap<String, Option<String>> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    env_key(&k.to_string_lossy()),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            assert_eq!(
                envs.get(&env_key(key)).and_then(|v| v.as_deref()),
                Some("http://127.0.0.1:7890"),
                "missing {key}"
            );
        }
        for key in ["NO_PROXY", "no_proxy"] {
            let bypass = envs.get(&env_key(key)).and_then(|v| v.as_deref()).unwrap();
            assert!(bypass.contains("127.0.0.1"));
            assert!(bypass.contains("localhost"));
        }
    }
}
