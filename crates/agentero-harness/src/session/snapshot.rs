//! Isolated shadow-Git workspace file checkpointing for safe `/undo`.
//!
//! Snapshots store Git tree objects in a dedicated bare repository under
//! `<vault>/.agentero/agent/snapshots.git` (or `<session_dir>/snapshots/<id>.git`)
//! using explicit `GIT_DIR`, `GIT_WORK_TREE`, and `GIT_INDEX_FILE` environment
//! variables. The user's own `.git/` repository, branches, and staging index are
//! never read or modified.

use crate::session::Session;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const GIT_TIMEOUT: Duration = Duration::from_secs(10);

const BASE_EXCLUDES: &str = "\
.git/
.agentero/
node_modules/
target/
dist/
.venv/
venv/
__pycache__/
.trash/
*.pdf
*.pt
*.pth
*.ckpt
*.safetensors
*.onnx
*.bin
*.weights
*.npy
*.npz
*.h5
*.hdf5
*.parquet
*.arrow
*.feather
*.pkl
*.pickle
*.duckdb
*.duckdb.*
*.sqlite
*.sqlite3
*.db
*.db-wal
*.db-shm
*.zip
*.tar
*.tar.gz
*.tgz
*.gz
*.bz2
*.xz
*.7z
*.rar
*.mp4
*.mov
*.avi
*.mkv
*.wav
*.mp3
*.flac
*.iso
*.dmg
";

const MAX_DIFF_CHARS: usize = 12_000;

/// Summary of workspace changes reverted by [`restore_snapshot`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoreSummary {
    /// Files restored to their pre-turn content (modified or deleted during the turn).
    pub restored: Vec<String>,
    /// Newly created files removed during rollback.
    pub removed: Vec<String>,
}

/// Choose the isolated shadow-git directory for `session`, returning `None`
/// for ephemeral in-memory subagent sessions.
pub fn shadow_git_dir(session: &Session) -> Option<PathBuf> {
    if session.path().as_os_str().is_empty() {
        return None;
    }
    if let Some(vault) = &session.vault {
        return Some(vault.join(".agentero").join("agent").join("snapshots.git"));
    }
    session
        .path()
        .parent()
        .map(|dir| dir.join("snapshots").join(format!("{}.git", session.id)))
}

fn git_cmd(git_dir: &Path, work_tree: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.env("GIT_DIR", git_dir)
        .env("GIT_WORK_TREE", work_tree)
        .env("GIT_INDEX_FILE", git_dir.join("index"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

async fn run_git(mut cmd: Command) -> Result<Vec<u8>, String> {
    let output = tokio::time::timeout(GIT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "git snapshot command timed out".to_string())?
        .map_err(|e| format!("failed to invoke git: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git failed ({}): {}", output.status, stderr.trim()));
    }
    Ok(output.stdout)
}

async fn ensure_shadow_repo(
    git_dir: &Path,
    work_tree: &Path,
    extra_exclude_dir: Option<&Path>,
) -> Result<(), String> {
    if !git_dir.join("HEAD").is_file() {
        std::fs::create_dir_all(git_dir)
            .map_err(|e| format!("create shadow git dir {}: {e}", git_dir.display()))?;
        let mut init = Command::new("git");
        init.arg("init")
            .arg("--bare")
            .arg(git_dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        run_git(init).await?;

        for (k, v) in [("core.autocrlf", "false"), ("core.quotepath", "false")] {
            let mut cfg = Command::new("git");
            cfg.arg("--git-dir")
                .arg(git_dir)
                .args(["config", k, v])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let _ = run_git(cfg).await;
        }
    }

    // Always refresh `info/exclude` so internal agent dirs (and any test `.sessions/` dir
    // nested inside `work_tree`) are never snapshotted or wiped on rollback.
    let mut excludes = String::from(BASE_EXCLUDES);
    for candidate in [Some(git_dir), extra_exclude_dir].into_iter().flatten() {
        if let Ok(rel) = candidate.strip_prefix(work_tree) {
            let s = rel.to_string_lossy().replace('\\', "/");
            let trimmed = s.trim_matches('/');
            if !trimmed.is_empty() {
                excludes.push_str(trimmed);
                excludes.push_str("/\n");
            }
        }
    }
    let exclude_path = git_dir.join("info").join("exclude");
    if let Some(parent) = exclude_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(exclude_path, excludes);
    Ok(())
}

/// Capture a pre-turn workspace tree snapshot. Best-effort: returns `None` if
/// `git` is unavailable or `work_tree` cannot be indexed quickly.
pub async fn capture_snapshot(
    git_dir: &Path,
    work_tree: &Path,
    extra_exclude_dir: Option<&Path>,
) -> Option<String> {
    if !work_tree.is_dir() {
        return None;
    }
    if let Err(e) = ensure_shadow_repo(git_dir, work_tree, extra_exclude_dir).await {
        log::debug!(target: "agentero::agent", "shadow snapshot init skipped: {e}");
        return None;
    }
    let mut add = git_cmd(git_dir, work_tree);
    add.args(["add", "-A", "--", "."]);
    if let Err(e) = run_git(add).await {
        log::debug!(target: "agentero::agent", "shadow snapshot add skipped: {e}");
        return None;
    }
    let mut write_tree = git_cmd(git_dir, work_tree);
    write_tree.arg("write-tree");
    let stdout = match run_git(write_tree).await {
        Ok(b) => b,
        Err(e) => {
            log::debug!(target: "agentero::agent", "shadow snapshot write-tree skipped: {e}");
            return None;
        }
    };
    let oid = String::from_utf8_lossy(&stdout).trim().to_string();
    if oid.len() >= 40 && oid.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(oid)
    } else {
        None
    }
}

/// Capture a snapshot for `session` before its first mutating tool call in a turn.
pub async fn capture_for_session(
    session: &Session,
    work_tree: &Path,
) -> Option<(String, PathBuf, PathBuf)> {
    let git_dir = shadow_git_dir(session)?;
    let session_parent = session.path().parent();
    let tree_oid = capture_snapshot(&git_dir, work_tree, session_parent).await?;
    Some((tree_oid, git_dir, work_tree.to_path_buf()))
}

fn is_safe_relative(rel: &str) -> bool {
    if rel.is_empty() || rel == ".git" || rel.starts_with(".git/") {
        return false;
    }
    Path::new(rel)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
}

/// Restore `work_tree` to `tree_oid`, reverting modified/deleted files and
/// removing files newly created after the snapshot. Never touches `.git/`.
pub async fn restore_snapshot(
    git_dir: &Path,
    work_tree: &Path,
    tree_oid: &str,
) -> Result<RestoreSummary, String> {
    if !git_dir.join("HEAD").is_file() {
        return Err(format!(
            "snapshot repository missing at {}",
            git_dir.display()
        ));
    }
    // Stage current workspace state into the shadow index so we can diff cleanly against `tree_oid`.
    let mut add = git_cmd(git_dir, work_tree);
    add.args(["add", "-A", "--", "."]);
    run_git(add).await?;

    let mut diff = git_cmd(git_dir, work_tree);
    diff.args(["diff", "--cached", "--name-status", "-z", tree_oid]);
    let raw = run_git(diff).await?;

    let mut summary = RestoreSummary::default();
    let parts: Vec<&[u8]> = raw.split(|b| *b == 0).filter(|p| !p.is_empty()).collect();
    let mut idx = 0usize;
    while idx + 1 < parts.len() {
        let status = String::from_utf8_lossy(parts[idx]);
        if status.starts_with('R') || status.starts_with('C') {
            if idx + 2 < parts.len() {
                let old_path = String::from_utf8_lossy(parts[idx + 1]).into_owned();
                let new_path = String::from_utf8_lossy(parts[idx + 2]).into_owned();
                if is_safe_relative(&old_path) {
                    summary.restored.push(old_path);
                }
                if is_safe_relative(&new_path) {
                    summary.removed.push(new_path);
                }
                idx += 3;
                continue;
            }
            break;
        }
        let path = String::from_utf8_lossy(parts[idx + 1]).into_owned();
        if is_safe_relative(&path) {
            if status == "A" {
                summary.removed.push(path);
            } else {
                summary.restored.push(path);
            }
        }
        idx += 2;
    }

    // Remove newly created files from the undone turn.
    for rel in &summary.removed {
        let full = work_tree.join(rel);
        if full.is_file() || full.is_symlink() {
            let _ = std::fs::remove_file(&full);
        }
        // Prune empty intermediate directories up to `work_tree`.
        let mut parent = full.parent();
        while let Some(dir) = parent {
            if dir == work_tree {
                break;
            }
            if std::fs::remove_dir(dir).is_err() {
                break;
            }
            parent = dir.parent();
        }
    }

    // Reset shadow index to `tree_oid` and check out all tracked snapshot files.
    let mut read_tree = git_cmd(git_dir, work_tree);
    read_tree.args(["read-tree", tree_oid]);
    run_git(read_tree).await?;

    let mut checkout = git_cmd(git_dir, work_tree);
    checkout.args(["checkout-index", "-a", "-f"]);
    run_git(checkout).await?;

    summary.restored.sort();
    summary.restored.dedup();
    summary.removed.sort();
    summary.removed.dedup();
    Ok(summary)
}

/// Produce a human-readable stat + unified diff between `tree_oid` and the
/// current editable workspace state (used by zero-LLM `/diff`).
pub async fn diff_snapshot(
    git_dir: &Path,
    work_tree: &Path,
    tree_oid: &str,
) -> Result<String, String> {
    if !git_dir.join("HEAD").is_file() {
        return Err(format!(
            "snapshot repository missing at {}",
            git_dir.display()
        ));
    }
    let mut add = git_cmd(git_dir, work_tree);
    add.args(["add", "-A", "--", "."]);
    run_git(add).await?;

    let mut stat_cmd = git_cmd(git_dir, work_tree);
    stat_cmd.args(["diff", "--cached", "--stat", tree_oid]);
    let stat_bytes = run_git(stat_cmd).await?;
    let stat = String::from_utf8_lossy(&stat_bytes).trim().to_string();
    if stat.is_empty() {
        return Ok("No editable workspace changes since the last snapshot.".into());
    }

    let mut patch_cmd = git_cmd(git_dir, work_tree);
    patch_cmd.args(["diff", "--cached", "--unified=3", tree_oid]);
    let patch_bytes = run_git(patch_cmd).await?;
    let mut patch = String::from_utf8_lossy(&patch_bytes).trim().to_string();
    if patch.chars().count() > MAX_DIFF_CHARS {
        let head: String = patch.chars().take(MAX_DIFF_CHARS).collect();
        patch = format!("{head}\n… [diff truncated at {MAX_DIFF_CHARS} chars]");
    }
    Ok(format!(
        "**Workspace Changes Since Last Snapshot**\n\n```text\n{stat}\n```\n\n```diff\n{patch}\n```"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn captures_and_restores_workspace_without_touching_user_git() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("workspace");
        let git_dir = dir.path().join("snapshots.git");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("draft.tex"), "Original intro\n").unwrap();
        std::fs::write(work.join("refs.bib"), "@article{a, title={A}}\n").unwrap();
        // Large scientific binary / PDF files must be excluded from snapshots so
        // captures stay fast and `/undo` never deletes newly imported papers.
        std::fs::write(work.join("paper.pdf"), b"%PDF-1.4 original").unwrap();

        // Simulate a user's own `.git/HEAD` marker to guarantee shadow git never touches it.
        std::fs::create_dir_all(work.join(".git")).unwrap();
        std::fs::write(work.join(".git/HEAD"), "ref: refs/heads/my-paper\n").unwrap();

        let Some(oid) = capture_snapshot(&git_dir, &work, None).await else {
            // Skip cleanly only if `git` is absent in the test environment.
            return;
        };

        // Simulate agent edits: modify draft.tex, delete refs.bib, create scratch/notes.md,
        // and import a new PDF + checkpoint binary.
        std::fs::write(work.join("draft.tex"), "Rewritten intro\n").unwrap();
        std::fs::remove_file(work.join("refs.bib")).unwrap();
        std::fs::create_dir_all(work.join("scratch")).unwrap();
        std::fs::write(work.join("scratch/notes.md"), "temp\n").unwrap();
        std::fs::write(work.join("imported_paper.pdf"), b"%PDF-1.4 new").unwrap();
        std::fs::write(work.join("model.pt"), b"binary weights").unwrap();

        let diff_text = diff_snapshot(&git_dir, &work, &oid).await.unwrap();
        assert!(diff_text.contains("draft.tex"), "{diff_text}");
        assert!(diff_text.contains("+Rewritten intro"), "{diff_text}");
        assert!(!diff_text.contains("imported_paper.pdf"), "{diff_text}");

        let summary = restore_snapshot(&git_dir, &work, &oid).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(work.join("draft.tex")).unwrap(),
            "Original intro\n"
        );
        assert_eq!(
            std::fs::read_to_string(work.join("refs.bib")).unwrap(),
            "@article{a, title={A}}\n"
        );
        assert!(!work.join("scratch/notes.md").exists());
        // Excluded PDFs and weights survive `/undo` untouched!
        assert!(work.join("imported_paper.pdf").exists());
        assert!(work.join("model.pt").exists());
        assert_eq!(
            std::fs::read_to_string(work.join(".git/HEAD")).unwrap(),
            "ref: refs/heads/my-paper\n"
        );
        assert!(summary.restored.contains(&"draft.tex".to_string()));
        assert!(summary.restored.contains(&"refs.bib".to_string()));
        assert!(summary.removed.contains(&"scratch/notes.md".to_string()));
    }
}
