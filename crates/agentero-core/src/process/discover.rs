#[cfg(not(windows))]
use super::ProcessSpec;
use crate::install_dirs;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(any(not(windows), test))]
use std::time::Duration;

/// Extra directories GUI apps often miss when launched outside a login shell.
/// Shares the candidate list with the remote SSH bootstrap (`core::install_dirs`).
fn extra_path_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        for d in install_dirs::HOME_BIN_DIRS {
            dirs.push(home.join(d));
        }
        dirs.push(home.join(install_dirs::LINUXBREW_HOME_BIN));
        dirs.extend(nvm_bin_dirs(&home));
    }
    // Windows: a GUI app often starts without the user's full PATH, and npm/pnpm
    // global bins plus package-manager shims (.cmd) live outside the default PATH.
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm")); // npm i -g shims
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            dirs.push(local.join("pnpm")); // pnpm global bin
            dirs.push(local.join("Microsoft").join("WinGet").join("Links")); // winget
        }
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join("scoop").join("shims")); // scoop
        }
        for d in install_dirs::WIN_ABS_BIN_DIRS {
            dirs.push(PathBuf::from(*d)); // chocolatey
        }
    }
    #[cfg(not(windows))]
    {
        for d in install_dirs::ABS_BIN_DIRS {
            dirs.push(PathBuf::from(*d));
        }
        dirs.push(PathBuf::from(install_dirs::LINUXBREW_ABS_BIN));
        dirs.push(PathBuf::from("/usr/bin"));
        dirs.push(PathBuf::from("/bin"));
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    dirs.extend(super::desktop_cli::path_dirs());
    dirs
}

/// Prefer the nvm version pinned by the default alias, then the rest newest-first.
fn nvm_bin_dirs(home: &Path) -> Vec<PathBuf> {
    let versions_dir = home.join(install_dirs::NVM_VERSIONS_DIR);
    let Ok(entries) = std::fs::read_dir(&versions_dir) else {
        return Vec::new();
    };
    let mut versions: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    versions.sort_by_key(|v| std::cmp::Reverse(version_key(v)));
    if let Ok(alias) = std::fs::read_to_string(home.join(install_dirs::NVM_DEFAULT_ALIAS_FILE)) {
        let alias = alias.trim();
        if let Some(pos) = versions
            .iter()
            .position(|v| v == alias || v.strip_prefix('v') == Some(alias))
        {
            let default = versions.remove(pos);
            versions.insert(0, default);
        }
    }
    versions
        .into_iter()
        .map(|v| versions_dir.join(v).join("bin"))
        .collect()
}

fn version_key(name: &str) -> Vec<u64> {
    name.trim_start_matches('v')
        .split('.')
        .map(|p| p.parse::<u64>().unwrap_or(0))
        .collect()
}

/// In-memory PATH additions registered at runtime (for example, after the
/// Windows installer adds the CLI shim dir to `HKCU\Environment\Path`).
/// Avoids mutating the process-global `PATH` environment variable in a live
/// multithreaded app (UB on POSIX and racy with concurrent child spawns).
static PATH_OVERLAY: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();

fn path_overlay_lock() -> &'static Mutex<Vec<PathBuf>> {
    PATH_OVERLAY.get_or_init(|| Mutex::new(Vec::new()))
}

fn path_entry_eq(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .eq_ignore_ascii_case(b.to_string_lossy().trim_end_matches(['\\', '/']))
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Prepend `dir` to the in-memory PATH overlay consulted by [`path_entries`]
/// and [`resolve_command`]. Safe to call from multithreaded code.
pub fn prepend_path_overlay(dir: PathBuf) {
    if dir.as_os_str().is_empty() {
        return;
    }
    let mut overlay = path_overlay_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    overlay.retain(|entry| !path_entry_eq(entry, &dir));
    overlay.insert(0, dir);
}

/// Remove `dir` from the in-memory PATH overlay. Returns whether an entry was
/// removed.
pub fn remove_path_overlay(dir: &Path) -> bool {
    let mut overlay = path_overlay_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let before = overlay.len();
    overlay.retain(|entry| !path_entry_eq(entry, dir));
    overlay.len() != before
}

/// Snapshot the current in-memory PATH overlay in priority order.
pub fn path_overlay_entries() -> Vec<PathBuf> {
    path_overlay_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

pub fn path_entries() -> Vec<PathBuf> {
    let mut entries: Vec<PathBuf> = Vec::new();
    for entry in path_overlay_entries() {
        if !entries.iter().any(|e| path_entry_eq(e, &entry)) {
            entries.push(entry);
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for part in std::env::split_paths(&path) {
            if !part.as_os_str().is_empty() && !entries.iter().any(|e| path_entry_eq(e, &part)) {
                entries.push(part);
            }
        }
    }
    for extra in extra_path_dirs() {
        if !entries.iter().any(|e| path_entry_eq(e, &extra)) {
            entries.push(extra);
        }
    }
    entries
}

pub(super) fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        if path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
        {
            return has_pe_magic(path);
        }
        true
    }
}

#[cfg(windows)]
fn has_pe_magic(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut magic = [0_u8; 2];
    file.read_exact(&mut magic).is_ok() && magic == *b"MZ"
}

/// Resolve `command` against an explicit ordered list of directories.
pub fn resolve_command_in_paths(command: &str, paths: &[PathBuf]) -> Option<PathBuf> {
    command_candidates_in_paths(command, paths)
        .into_iter()
        .next()
}

/// Every executable candidate for `command` in `paths`, in resolution order
/// (directory order, then `PATHEXT` order on Windows).
///
/// [`resolve_command_in_paths`] stops at the first directory entry that exists,
/// which is all a shell needs. Callers that must *spawn* the result need more:
/// a leftover npm shim (`.cmd`) whose package was removed still shadows a
/// working native binary later on PATH. Such callers walk this list and keep
/// the first candidate they can actually use.
pub fn command_candidates_in_paths(command: &str, paths: &[PathBuf]) -> Vec<PathBuf> {
    let path = Path::new(command);
    if path.is_absolute() || command.contains('/') || command.contains('\\') {
        return if is_executable(path) {
            vec![path.to_path_buf()]
        } else {
            Vec::new()
        };
    }

    let mut candidates = Vec::new();
    for dir in paths {
        // On Windows, `npm i -g` drops BOTH a bare shell script (for Git Bash)
        // and a `.cmd`/`.exe` shim of the same name. The bare file is not a valid
        // Win32 executable, yet `is_executable` treats any file as runnable, so we
        // must probe the real Windows entrypoints (PATHEXT-style) FIRST — otherwise
        // we'd hand the sh script to CreateProcess and the ACP spawn/probe fails
        // (e.g. `codex-acp`, `claude-agent-acp`).
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat", "ps1"] {
            let with_ext = dir.join(format!("{command}.{ext}"));
            if is_executable(&with_ext) {
                candidates.push(with_ext);
            }
        }
        let candidate = dir.join(command);
        if is_executable(&candidate) {
            candidates.push(candidate);
        }
    }
    candidates
}

/// Resolve `command` on PATH (and common extra dirs). Absolute paths are checked as-is.
pub fn resolve_command(command: &str) -> Option<PathBuf> {
    let path = Path::new(command);
    if path.is_absolute() || command.contains('/') || command.contains('\\') {
        return resolve_command_in_paths(command, &[]);
    }

    // Consult the runtime PATH overlay first so newly installed CLIs shadow
    // older PATH entries without mutating process-global `PATH`.
    let overlay = path_overlay_entries();
    if !overlay.is_empty() {
        if let Some(found) = resolve_command_in_paths(command, &overlay) {
            return Some(found);
        }
    }

    // Prefer `which` with current PATH first.
    if let Ok(found) = which::which(command) {
        // `which` only checks that a directory entry exists. Re-apply our
        // platform executable validation so a text file renamed to `.exe`
        // cannot trigger Windows' misleading 16-bit application dialog.
        if is_executable(&found) {
            return Some(found);
        }
    }

    resolve_command_in_paths(command, &path_entries())
}

pub fn probe_command(command: &str) -> Result<PathBuf, String> {
    resolve_command(command).ok_or_else(|| {
        format!("command `{command}` not found on PATH (or common install locations)")
    })
}

#[cfg(not(windows))]
const LOGIN_SHELL_ENV_TIMEOUT: Duration = Duration::from_secs(5);

/// Cached login-shell environment variables.
///
/// GUI apps on macOS/Linux are often launched by `launchd`/`systemd` and do not
/// inherit the user's interactive shell configuration (`.zshrc`, `.bashrc`, etc.).
/// BYOA agents like `codex-acp` expect variables such as `OPENAI_API_KEY` and
/// `OPENAI_BASE_URL` to be present, so we bootstrap them from the login shell.
#[derive(Default)]
struct LoginShellEnvCache {
    loaded: bool,
    generation: u64,
    values: Option<Arc<HashMap<String, String>>>,
}

static LOGIN_SHELL_ENV: OnceLock<Mutex<LoginShellEnvCache>> = OnceLock::new();

impl LoginShellEnvCache {
    /// Read from `lock` without holding the mutex while `read` executes.
    ///
    /// A hung or slow user shell rc file must never deadlock unrelated
    /// discovery threads waiting on the cache. `generation` prevents an
    /// in-flight probe from clobbering a concurrent invalidation.
    fn read_unlocked(
        lock: &Mutex<Self>,
        refresh: bool,
        read: impl FnOnce() -> Option<HashMap<String, String>>,
    ) -> Option<Arc<HashMap<String, String>>> {
        let seen_generation = {
            let cache = lock.lock().unwrap_or_else(|error| error.into_inner());
            if !refresh && cache.loaded {
                return cache.values.clone();
            }
            cache.generation
        };

        let fresh = read().map(Arc::new);

        let mut cache = lock.lock().unwrap_or_else(|error| error.into_inner());
        if cache.generation == seen_generation {
            cache.values = fresh.clone();
            cache.loaded = true;
            cache.generation = cache.generation.wrapping_add(1);
        }
        fresh
    }

    fn invalidate(&mut self) {
        self.loaded = false;
        self.values = None;
        self.generation = self.generation.wrapping_add(1);
    }
}

/// Parse `env -0` output (null-separated `key=value` entries).
// Only the unix `login_shell_env` calls this; Windows keeps it compiled for
// the cross-platform unit tests.
#[cfg_attr(windows, allow(dead_code))]
fn parse_env_zero(output: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for chunk in output.split(|&b| b == 0) {
        if chunk.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(chunk);
        if let Some((key, value)) = line.split_once('=') {
            map.insert(key.to_string(), value.to_string());
        }
    }
    map
}

/// Read the cached login-shell environment. Snapshots remain valid while an
/// installer refreshes the cache; neither the values nor failures are logged.
pub fn login_shell_env() -> Option<Arc<HashMap<String, String>>> {
    login_shell_env_snapshot(false)
}

/// Installers need a fresh PATH before running, then invalidate after completion
/// because installers may edit shell startup files even on partial failure.
pub fn refresh_login_shell_env() -> Option<Arc<HashMap<String, String>>> {
    login_shell_env_snapshot(true)
}

pub fn invalidate_login_shell_env() {
    if let Some(cache) = LOGIN_SHELL_ENV.get() {
        cache
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .invalidate();
    }
}

fn login_shell_env_snapshot(refresh: bool) -> Option<Arc<HashMap<String, String>>> {
    let lock = LOGIN_SHELL_ENV.get_or_init(Default::default);
    LoginShellEnvCache::read_unlocked(lock, refresh, read_login_shell_env)
}

#[cfg(not(windows))]
fn read_login_shell_env() -> Option<HashMap<String, String>> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    read_login_shell_env_with(&shell, &["-lic", "env -0"], LOGIN_SHELL_ENV_TIMEOUT)
}

#[cfg(not(windows))]
fn read_login_shell_env_with(
    shell: &str,
    args: &[&str],
    timeout: Duration,
) -> Option<HashMap<String, String>> {
    // Interactive startup files may scan their cwd; never let them start at
    // the LaunchServices `/` (#1119). `ProcessSpec` also strips AppImage loader
    // overrides (#1002), closes stdin, and kills the entire shell process group
    // on timeout so hung rc prompts never deadlock discovery.
    let output = ProcessSpec::new(shell)
        .args(args)
        .in_agent_scratch_dir()
        .timeout(timeout)
        .run_output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let map = parse_env_zero(&output.stdout);
    (!map.is_empty()).then_some(map)
}

/// Windows GUI apps inherit Explorer's environment; there is no login shell.
#[cfg(windows)]
fn read_login_shell_env() -> Option<HashMap<String, String>> {
    None
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;

    #[cfg(unix)]
    #[test]
    fn finds_sh_on_unix() {
        let p = resolve_command("sh");
        assert!(p.is_some());
    }

    #[test]
    fn version_key_sorts_numerically() {
        let mut v = vec!["v9.11.2", "v24.3.0", "v10.0.0"];
        v.sort_by_key(|b| std::cmp::Reverse(super::version_key(b)));
        assert_eq!(v, vec!["v24.3.0", "v10.0.0", "v9.11.2"]);
    }

    #[test]
    fn parse_env_zero_handles_null_separated_pairs() {
        let bytes = b"OPENAI_API_KEY=sk-abc\0OPENAI_BASE_URL=https://example/v1\0PATH=/usr/bin\0";
        let map = super::parse_env_zero(bytes);
        assert_eq!(map.get("OPENAI_API_KEY"), Some(&"sk-abc".to_string()));
        assert_eq!(
            map.get("OPENAI_BASE_URL"),
            Some(&"https://example/v1".to_string())
        );
        assert_eq!(map.get("PATH"), Some(&"/usr/bin".to_string()));
    }

    #[test]
    fn parse_env_zero_skips_empty_and_malformed_entries() {
        let bytes = b"FOO=bar\0BAD_NO_EQUAL\0\0BAZ=qux\0";
        let map = super::parse_env_zero(bytes);
        assert_eq!(map.get("FOO"), Some(&"bar".to_string()));
        assert_eq!(map.get("BAZ"), Some(&"qux".to_string()));
        assert!(!map.contains_key("BAD_NO_EQUAL"));
    }

    #[test]
    fn command_candidates_keep_walking_past_the_first_hit() {
        let root =
            std::env::temp_dir().join(format!("agentero-candidates-{}", uuid::Uuid::new_v4()));
        let first = root.join("first");
        let second = root.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let name = if cfg!(windows) { "tool.cmd" } else { "tool" };
        for dir in [&first, &second] {
            let file = dir.join(name);
            std::fs::write(&file, "stub").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        let candidates =
            super::command_candidates_in_paths("tool", &[first.clone(), second.clone()]);
        assert_eq!(candidates, vec![first.join(name), second.join(name)]);
        // The plain resolver still stops at the first hit: only spawn-aware
        // callers need the full candidate list.
        assert_eq!(
            super::resolve_command_in_paths("tool", &[first.clone(), second]),
            Some(first.join(name))
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn shell_cache_refreshes_without_invalidating_existing_snapshots() {
        let lock = Mutex::new(super::LoginShellEnvCache::default());
        let original = super::LoginShellEnvCache::read_unlocked(&lock, false, || {
            Some([("PATH".into(), "/old/bin".into())].into())
        })
        .unwrap();
        let cached = super::LoginShellEnvCache::read_unlocked(&lock, false, || {
            panic!("must reuse the snapshot")
        })
        .unwrap();
        assert!(std::sync::Arc::ptr_eq(&original, &cached));
        let refreshed = super::LoginShellEnvCache::read_unlocked(&lock, true, || {
            Some([("PATH".into(), "/new/bin".into())].into())
        })
        .unwrap();
        assert_eq!(original["PATH"], "/old/bin");
        assert_eq!(refreshed["PATH"], "/new/bin");
    }

    #[test]
    fn shell_cache_can_recover_after_an_unavailable_shell() {
        let lock = Mutex::new(super::LoginShellEnvCache::default());
        assert!(super::LoginShellEnvCache::read_unlocked(&lock, false, || None).is_none());
        assert!(
            super::LoginShellEnvCache::read_unlocked(&lock, false, || panic!("cache failures too"))
                .is_none()
        );
        assert!(
            super::LoginShellEnvCache::read_unlocked(&lock, true, || Some(Default::default()))
                .is_some()
        );
    }

    #[test]
    fn shell_cache_releases_mutex_during_probe_so_concurrent_callers_do_not_block() {
        use std::sync::mpsc;

        let lock = Arc::new(Mutex::new(super::LoginShellEnvCache::default()));
        let _ = super::LoginShellEnvCache::read_unlocked(&lock, false, || {
            Some([("PATH".into(), "/initial".into())].into())
        });

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let lock_bg = Arc::clone(&lock);
        let refresh_thread = std::thread::spawn(move || {
            super::LoginShellEnvCache::read_unlocked(&lock_bg, true, move || {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
                Some([("PATH".into(), "/refreshed".into())].into())
            })
        });

        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("refresh probe must start");

        // While refresh is blocked in its shell probe, a concurrent cached read
        // must immediately acquire the lock and return the existing snapshot.
        let started = std::time::Instant::now();
        let concurrent = super::LoginShellEnvCache::read_unlocked(&lock, false, || {
            panic!("cached read must not spawn while snapshot is loaded")
        })
        .unwrap();
        assert_eq!(concurrent["PATH"], "/initial");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "concurrent caller blocked on slow shell probe"
        );

        let _ = release_tx.send(());
        let refreshed = refresh_thread.join().unwrap().unwrap();
        assert_eq!(refreshed["PATH"], "/refreshed");
    }

    #[cfg(unix)]
    #[test]
    fn hung_login_shell_probe_times_out_and_kills_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("hung_shell.pid");
        let script = format!("sleep 60 & echo $! > '{}' && wait", pid_file.display());

        let started = std::time::Instant::now();
        let result = super::read_login_shell_env_with(
            "/bin/sh",
            &["-c", &script],
            Duration::from_millis(250),
        );
        assert!(result.is_none());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "hung shell probe took too long: {:?}",
            started.elapsed()
        );

        let pid_text = std::fs::read_to_string(&pid_file).expect("grandchild pid written");
        let grandchild: libc::pid_t = pid_text.trim().parse().expect("valid pid");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut dead = false;
        while std::time::Instant::now() < deadline {
            // SAFETY: `kill(pid, 0)` only probes process existence.
            if unsafe { libc::kill(grandchild, 0) } != 0
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                dead = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            dead,
            "hung login-shell grandchild pid {grandchild} survived timeout"
        );
    }

    #[test]
    fn path_overlay_prepends_resolves_and_removes_without_mutating_env_path() {
        let before_env = std::env::var_os("PATH");
        let dir = tempfile::tempdir().unwrap();
        let bin_name = format!("agentero-overlay-probe-{}", uuid::Uuid::new_v4());
        let exe_name = if cfg!(windows) {
            format!("{bin_name}.exe")
        } else {
            bin_name.clone()
        };
        let exe = dir.path().join(&exe_name);
        if cfg!(windows) {
            std::fs::write(&exe, b"MZ").unwrap();
        } else {
            std::fs::write(&exe, "#!/bin/sh\nexit 0\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        prepend_path_overlay(dir.path().to_path_buf());
        // Calling prepend twice must keep the entry once at the front.
        prepend_path_overlay(dir.path().to_path_buf());
        let entries = path_entries();
        assert_eq!(entries.first().map(PathBuf::as_path), Some(dir.path()));
        assert_eq!(
            entries
                .iter()
                .filter(|p| super::path_entry_eq(p, dir.path()))
                .count(),
            1
        );
        assert_eq!(resolve_command(&bin_name).as_deref(), Some(exe.as_path()));
        assert!(remove_path_overlay(dir.path()));
        assert!(!remove_path_overlay(dir.path()));
        assert!(resolve_command(&bin_name).is_none());
        assert_eq!(std::env::var_os("PATH"), before_env);
    }
}
