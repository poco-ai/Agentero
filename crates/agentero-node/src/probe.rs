//! Resource probe: GPU inventory, compute-process ownership, load and
//! interactive users.
//!
//! The probe is deliberately best-effort: a missing `nvidia-smi` means a
//! CPU-only node (no GPUs reported), unreadable `/proc` fields are skipped,
//! and every parser is pure over fixture strings so the hold logic stays
//! unit-testable without hardware. The busy rule prefers honesty over
//! precision: a card counts as busy when other users hold processes on it or
//! free memory is below the ask; the reason string names what was seen.

use agentero_core::error::AppError;
use agentero_core::features::tasks::ResourceReqs;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long a probe result stays fresh.
pub const PROBE_CACHE_SECS: u64 = 15;

/// One process occupying a GPU.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuProc {
    pub pid: u32,
    /// Owner of `pid` (empty when `ps` could not resolve it).
    pub user: String,
    pub mem_mb: u64,
}

/// One GPU as the probe sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub mem_total_mb: u64,
    pub mem_used_mb: u64,
    pub util_pct: u32,
    /// PCI bus id, e.g. `00000000:07:00.0`; matches compute-app rows.
    pub bus_id: String,
    pub procs: Vec<GpuProc>,
}

/// One filesystem of interest (the vault's disk).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub path: String,
    pub free_gb: u64,
    pub total_gb: u64,
}

/// Point-in-time node resources.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSnapshot {
    /// RFC 3339 probe time.
    pub at: String,
    /// GPUs in index order; empty on nodes without `nvidia-smi`.
    pub gpus: Vec<GpuInfo>,
    /// 1-minute load average when readable.
    pub load1: Option<f32>,
    /// Logical CPU count (0 when unavailable).
    #[serde(default)]
    pub cpus: u32,
    pub mem_total_mb: Option<u64>,
    pub mem_available_mb: Option<u64>,
    /// Login sessions other than the daemon's own user.
    pub interactive_users: Vec<String>,
    pub disks: Vec<DiskInfo>,
}

impl ResourceSnapshot {
    /// Cards usable by a new task: no other-user processes, and at least
    /// `gpu_mem_gb` free when the task asks for memory.
    pub fn free_gpus(&self, current_user: &str, gpu_mem_gb: u32) -> Vec<&GpuInfo> {
        self.gpus
            .iter()
            .filter(|gpu| {
                let foreign = gpu
                    .procs
                    .iter()
                    .any(|proc| !proc.user.is_empty() && proc.user != current_user);
                if foreign {
                    return false;
                }
                if gpu_mem_gb > 0 {
                    let need_mb = u64::from(gpu_mem_gb) * 1024;
                    if gpu.mem_total_mb.saturating_sub(gpu.mem_used_mb) < need_mb {
                        return false;
                    }
                }
                true
            })
            .collect()
    }

    /// `None` when the request can be admitted; otherwise a short human
    /// reason naming what is busy. CPU and memory requests are advisory in
    /// this stage: only GPUs gate admission.
    pub fn gpu_hold_reason(&self, reqs: &ResourceReqs, current_user: &str) -> Option<String> {
        if reqs.gpus == 0 {
            return None;
        }
        if self.gpus.is_empty() {
            return Some("no GPUs detected on this node".to_string());
        }
        let free = self.free_gpus(current_user, reqs.gpu_mem_gb);
        if free.len() as u32 >= reqs.gpus {
            return None;
        }
        let mut busy: Vec<String> = Vec::new();
        for gpu in &self.gpus {
            if free.iter().any(|free| free.index == gpu.index) {
                continue;
            }
            let others: Vec<&GpuProc> = gpu
                .procs
                .iter()
                .filter(|proc| !proc.user.is_empty() && proc.user != current_user)
                .collect();
            if !others.is_empty() {
                let users: Vec<String> = others.iter().map(|proc| proc.user.clone()).collect();
                let mem: u64 = others.iter().map(|proc| proc.mem_mb).sum();
                busy.push(format!(
                    "GPU {} in use by {} ({} MB)",
                    gpu.index,
                    users.join(", "),
                    mem
                ));
            } else {
                let free_mb = gpu.mem_total_mb.saturating_sub(gpu.mem_used_mb);
                busy.push(format!("GPU {} has only {} MB free", gpu.index, free_mb));
            }
        }
        Some(format!(
            "needs {} GPU(s), {} free; {}",
            reqs.gpus,
            free.len(),
            busy.join("; ")
        ))
    }

    /// Compact probe summary for events and logs.
    pub fn summary(&self) -> serde_json::Value {
        serde_json::json!({
            "gpus": self.gpus.len(),
            "load1": self.load1,
            "memAvailableMb": self.mem_available_mb,
            "interactiveUsers": self.interactive_users.len(),
        })
    }
}

/// Cached snapshot: fresh within [`PROBE_CACHE_SECS`], re-probed otherwise.
///
/// The lock is a plain mutex: it is never held across an await (the probe
/// runs between lock scopes), so sync callers can seed it from tests.
#[derive(Default)]
pub struct SnapshotCache {
    inner: std::sync::Mutex<Option<(Instant, ResourceSnapshot)>>,
}

impl SnapshotCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace the cached snapshot unconditionally.
    pub fn replace(&self, snapshot: ResourceSnapshot) {
        *self.lock_inner() = Some((Instant::now(), snapshot));
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, Option<(Instant, ResourceSnapshot)>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The current snapshot, re-probing when stale. `vault` feeds the disk
    /// probe.
    pub async fn fresh(&self, vault: &Path) -> Result<ResourceSnapshot, AppError> {
        {
            let guard = self.lock_inner();
            if let Some((at, snapshot)) = guard.as_ref() {
                if at.elapsed() < Duration::from_secs(PROBE_CACHE_SECS) {
                    return Ok(snapshot.clone());
                }
            }
        }
        let snapshot = probe_once(vault).await;
        self.replace(snapshot.clone());
        Ok(snapshot)
    }
}

/// Probe the local node once. Never fails: missing tools and unreadable files
/// degrade to absent fields.
pub async fn probe_once(vault: &Path) -> ResourceSnapshot {
    let user = daemon_user().await;
    let gpu_csv = command_output(
        "nvidia-smi",
        &[
            "--query-gpu=index,name,memory.total,memory.used,utilization.gpu,pci.bus_id",
            "--format=csv,noheader,nounits",
        ],
    )
    .await;
    let apps_csv = command_output(
        "nvidia-smi",
        &[
            "--query-compute-apps=gpu_bus_id,pid,used_memory",
            "--format=csv,noheader,nounits",
        ],
    )
    .await;
    let who = command_output("who", &[]).await;
    let mut gpus = parse_query_gpu_csv(gpu_csv.as_deref().unwrap_or_default());
    let procs = parse_compute_apps_csv(apps_csv.as_deref().unwrap_or_default());
    if !gpus.is_empty() {
        let users = pid_users(&procs).await;
        attach_procs(&mut gpus, &procs, &users);
    }
    ResourceSnapshot {
        at: agentero_core::time::now_rfc3339_millis(),
        gpus,
        load1: read_loadavg(),
        cpus: std::thread::available_parallelism()
            .map(|count| count.get() as u32)
            .unwrap_or(0),
        mem_total_mb: read_mem_total_mb(),
        mem_available_mb: read_mem_available_mb(),
        interactive_users: parse_interactive_users(who.as_deref().unwrap_or_default(), &user),
        disks: vec![disk_info(vault).await],
    }
}

/// The daemon user, best-effort (`id -un`, then `$USER`).
pub async fn daemon_user() -> String {
    if let Some(out) = command_output("id", &["-un"]).await {
        let trimmed = out.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    std::env::var("USER").unwrap_or_default()
}

async fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let out = tokio::process::Command::new(program)
        .args(args)
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

/// Parse `--query-gpu=index,name,memory.total,memory.used,utilization.gpu,pci.bus_id`
/// CSV. The device name may itself contain commas, so the middle fields are
/// re-joined.
pub fn parse_query_gpu_csv(text: &str) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        if fields.len() < 6 {
            continue;
        }
        let index = match fields[0].parse::<u32>() {
            Ok(index) => index,
            Err(_) => continue,
        };
        let bus_id = fields[fields.len() - 1].to_string();
        let util_pct = fields[fields.len() - 2].parse::<u32>().unwrap_or(0);
        let mem_used_mb = fields[fields.len() - 3].parse::<u64>().unwrap_or(0);
        let mem_total_mb = fields[fields.len() - 4].parse::<u64>().unwrap_or(0);
        let name = fields[1..fields.len() - 4].join(",");
        gpus.push(GpuInfo {
            index,
            name,
            mem_total_mb,
            mem_used_mb,
            util_pct,
            bus_id,
            procs: Vec::new(),
        });
    }
    gpus
}

/// Parse `--query-compute-apps=gpu_bus_id,pid,used_memory` CSV rows into
/// `(bus_id, pid, mem_mb)`; unparseable rows are skipped.
pub fn parse_compute_apps_csv(text: &str) -> Vec<(String, u32, u64)> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        if fields.len() < 3 {
            continue;
        }
        let bus_id = fields[0].to_string();
        let pid = match fields[1].parse::<u32>() {
            Ok(pid) => pid,
            Err(_) => continue,
        };
        let mem_mb = fields[2].parse::<u64>().unwrap_or(0);
        rows.push((bus_id, pid, mem_mb));
    }
    rows
}

/// `ps -o user= -p a,b,c` output lines (one user per pid, possibly repeated).
pub fn parse_ps_users(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

/// Unique login users from `who` output, excluding the daemon's own user.
pub fn parse_interactive_users(who: &str, current_user: &str) -> Vec<String> {
    let mut users: Vec<String> = Vec::new();
    for line in who.lines() {
        let name = line.split_whitespace().next().unwrap_or_default();
        if name.is_empty() || name == current_user || users.iter().any(|u| u == name) {
            continue;
        }
        users.push(name.to_string());
    }
    users
}

/// Resolve owners for `pids` with one `ps` call; missing rows map to `""`.
async fn pid_users(pids: &[(String, u32, u64)]) -> HashMap<u32, String> {
    let unique: Vec<u32> = {
        let mut seen: Vec<u32> = Vec::new();
        for (_, pid, _) in pids {
            if !seen.contains(pid) {
                seen.push(*pid);
            }
        }
        seen
    };
    if unique.is_empty() {
        return HashMap::new();
    }
    let list = unique
        .iter()
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let out = command_output("ps", &["-o", "user=", "-p", &list])
        .await
        .unwrap_or_default();
    let names = parse_ps_users(&out);
    unique
        .into_iter()
        .zip(names)
        .collect::<HashMap<u32, String>>()
}

/// Attach compute processes to their GPUs by bus id.
fn attach_procs(gpus: &mut [GpuInfo], rows: &[(String, u32, u64)], users: &HashMap<u32, String>) {
    for (bus_id, pid, mem_mb) in rows {
        let user = users.get(pid).cloned().unwrap_or_default();
        for gpu in gpus.iter_mut() {
            if gpu.bus_id == *bus_id {
                gpu.procs.push(GpuProc {
                    pid: *pid,
                    user: user.clone(),
                    mem_mb: *mem_mb,
                });
            }
        }
    }
}

fn read_loadavg() -> Option<f32> {
    if let Ok(text) = std::fs::read_to_string("/proc/loadavg") {
        if let Some(first) = text.split_whitespace().next() {
            if let Ok(value) = first.parse::<f32>() {
                return Some(value);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("sysctl")
            .arg("-n")
            .arg("vm.loadavg")
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        text.split_whitespace().find_map(|part| {
            part.trim_matches(|c: char| !c.is_ascii_digit() && c != '.')
                .parse::<f32>()
                .ok()
        })
    }
    #[cfg(not(target_os = "macos"))]
    None
}

#[cfg(target_os = "macos")]
fn sysctl_u64(key: &str) -> Option<u64> {
    let out = std::process::Command::new("sysctl")
        .arg("-n")
        .arg(key)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

fn read_mem_total_mb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        sysctl_u64("hw.memsize").map(|bytes| bytes / 1024 / 1024)
    }
    #[cfg(not(target_os = "macos"))]
    {
        read_meminfo("MemTotal")
    }
}

fn read_mem_available_mb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        // Free + inactive + speculative approximates what a new process can use.
        let page_size = sysctl_u64("hw.pagesize")?;
        let out = std::process::Command::new("vm_stat").output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let pages = |key: &str| -> Option<u64> {
            text.lines()
                .find(|line| line.starts_with(key))
                .and_then(|line| line.split(':').nth(1))
                .and_then(|value| value.trim().trim_end_matches('.').parse::<u64>().ok())
        };
        let free = pages("Pages free")?;
        let inactive = pages("Pages inactive").unwrap_or(0);
        let speculative = pages("Pages speculative").unwrap_or(0);
        Some((free + inactive + speculative) * page_size / 1024 / 1024)
    }
    #[cfg(not(target_os = "macos"))]
    {
        read_meminfo("MemAvailable")
    }
}

#[cfg(not(target_os = "macos"))]
fn read_meminfo(key: &str) -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        if parts.next()? == key {
            let kb: u64 = parts.next()?.parse().ok()?;
            return Some(kb / 1024);
        }
    }
    None
}

/// `df -k` on the vault's filesystem, degraded to zeros when unavailable.
async fn disk_info(vault: &Path) -> DiskInfo {
    let canonical: PathBuf = vault.to_path_buf();
    let out = command_output("df", &["-k", &canonical.to_string_lossy()])
        .await
        .unwrap_or_default();
    // Last line: filesystem, 1024-blocks, used, available, capacity, ...,
    // mount point.
    if let Some(line) = out.lines().rev().find(|line| !line.trim().is_empty()) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() >= 4 {
            let total_kb: u64 = fields[1].parse().unwrap_or(0);
            let free_kb: u64 = fields[3].parse().unwrap_or(0);
            return DiskInfo {
                path: canonical.to_string_lossy().to_string(),
                free_gb: free_kb / 1_048_576,
                total_gb: total_kb / 1_048_576,
            };
        }
    }
    DiskInfo {
        path: canonical.to_string_lossy().to_string(),
        free_gb: 0,
        total_gb: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpu(index: u32, total: u64, used: u64, procs: Vec<GpuProc>) -> GpuInfo {
        GpuInfo {
            index,
            name: "NVIDIA A100".into(),
            mem_total_mb: total,
            mem_used_mb: used,
            util_pct: 0,
            bus_id: format!("00000000:0{index}:00.0"),
            procs,
        }
    }

    fn proc(user: &str, mem_mb: u64) -> GpuProc {
        GpuProc {
            pid: 4242,
            user: user.into(),
            mem_mb,
        }
    }

    fn snapshot(gpus: Vec<GpuInfo>) -> ResourceSnapshot {
        ResourceSnapshot {
            at: "2026-12-03T00:00:00.000Z".into(),
            gpus,
            load1: Some(0.5),
            cpus: 8,
            mem_total_mb: Some(65536),
            mem_available_mb: Some(32768),
            interactive_users: Vec::new(),
            disks: Vec::new(),
        }
    }

    #[test]
    fn parses_query_gpu_csv_with_comma_names_and_units() {
        let text = "0, NVIDIA A100-SXM4-40GB, 40960, 1024, 3, 00000000:07:00.0\n\
                    1, Tesla T4, 15360, 15360, 97, 00000000:08:00.0\n";
        let gpus = parse_query_gpu_csv(text);
        assert_eq!(gpus.len(), 2);
        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].name, "NVIDIA A100-SXM4-40GB");
        assert_eq!(gpus[0].mem_total_mb, 40960);
        assert_eq!(gpus[0].mem_used_mb, 1024);
        assert_eq!(gpus[0].bus_id, "00000000:07:00.0");
        assert_eq!(gpus[1].util_pct, 97);

        assert!(parse_query_gpu_csv("not a csv").is_empty());
        assert!(parse_query_gpu_csv("").is_empty());
    }

    #[test]
    fn parses_compute_apps_and_attaches_by_bus_id() {
        let apps = "00000000:07:00.0, 12345, 2048\n00000000:07:00.0, 12346, 512\n";
        let rows = parse_compute_apps_csv(apps);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], ("00000000:07:00.0".into(), 12345, 2048));

        let mut gpus = parse_query_gpu_csv("0, NVIDIA A100, 40960, 4096, 3, 00000000:07:00.0\n");
        let users: HashMap<u32, String> =
            vec![(12345, "alice".to_string()), (12346, "qychen".to_string())]
                .into_iter()
                .collect();
        attach_procs(&mut gpus, &rows, &users);
        assert_eq!(gpus[0].procs.len(), 2);
        assert_eq!(gpus[0].procs[0].user, "alice");
        assert_eq!(gpus[0].procs[1].user, "qychen");

        assert!(parse_compute_apps_csv("00000000:07:00.0, [N/A], 2048\n").is_empty());
    }

    #[test]
    fn parses_ps_and_interactive_users() {
        let users = parse_ps_users("alice\nbob\nalice\n");
        assert_eq!(users, vec!["alice", "bob", "alice"]);

        let who = "alice pts/0 2026-12-03 10:00 (10.0.0.5)\n\
                   qychen pts/1 2026-12-03 11:00 (10.0.0.6)\n\
                   alice pts/2 2026-12-03 12:00 (10.0.0.5)\n";
        assert_eq!(
            parse_interactive_users(who, "qychen"),
            vec!["alice".to_string()]
        );
        assert!(parse_interactive_users(who, "root").contains(&"qychen".to_string()));
    }

    #[test]
    fn hold_reasons_cover_free_foreign_and_memory_cases() {
        let me = "qychen";
        let reqs = |gpus: u32, mem: u32| ResourceReqs {
            gpus,
            gpu_mem_gb: mem,
            cpus: 0,
            mem_gb: 0,
        };

        // No GPU request: never held.
        assert_eq!(
            snapshot(vec![gpu(0, 40960, 0, vec![])]).gpu_hold_reason(&reqs(0, 0), me),
            None
        );

        // Fully free node.
        assert_eq!(
            snapshot(vec![gpu(0, 40960, 0, vec![])]).gpu_hold_reason(&reqs(1, 0), me),
            None
        );

        // Other user's process holds GPU 1.
        let busy = snapshot(vec![
            gpu(0, 40960, 0, vec![]),
            gpu(1, 40960, 21000, vec![proc("alice", 21000)]),
        ]);
        assert_eq!(
            busy.gpu_hold_reason(&reqs(2, 0), me).unwrap(),
            "needs 2 GPU(s), 1 free; GPU 1 in use by alice (21000 MB)"
        );
        // Own processes do not block.
        let own = snapshot(vec![gpu(0, 40960, 21000, vec![proc("qychen", 21000)])]);
        assert_eq!(own.gpu_hold_reason(&reqs(1, 0), me), None);

        // Memory ask above what is free.
        let low_mem = snapshot(vec![gpu(0, 40960, 40000, vec![])]);
        assert!(low_mem
            .gpu_hold_reason(&reqs(1, 4), me)
            .unwrap()
            .contains("has only 960 MB free"));

        // No GPUs detected.
        assert_eq!(
            snapshot(vec![]).gpu_hold_reason(&reqs(1, 0), me).unwrap(),
            "no GPUs detected on this node"
        );
    }

    #[test]
    fn summary_counts_gpus_and_users() {
        let snap = ResourceSnapshot {
            at: "2026-12-03T00:00:00.000Z".into(),
            gpus: vec![gpu(0, 40960, 0, vec![])],
            load1: Some(1.25),
            cpus: 8,
            mem_total_mb: Some(65536),
            mem_available_mb: Some(32768),
            interactive_users: vec!["alice".into()],
            disks: Vec::new(),
        };
        let summary = snap.summary();
        assert_eq!(summary["gpus"], 1);
        assert_eq!(summary["load1"], 1.25);
        assert_eq!(summary["interactiveUsers"], 1);
    }
}
