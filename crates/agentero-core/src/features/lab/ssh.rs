//! Pure-SSH ControlMaster and local command execution + resource probing.

use super::machines::{GpuInfo, MachineConfig, MachineKind, MachineProbe};
use crate::error::AppError;
use crate::time::now_rfc3339_millis;
use serde::{Deserialize, Serialize};
// Hashing is only needed on unix (ControlMaster socket paths).
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExecOutput {
    pub machine_id: String,
    pub workdir: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub location_header: String,
}

/// Strict POSIX single-quote escaping (`'...'` with `'\''`).
pub fn shell_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".to_string();
    }
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Format a shell `cd` argument preserving leading `~` or `~/` expansion.
pub fn cd_target_expr(dir: &str) -> String {
    let trimmed = dir.trim();
    if trimmed == "~" {
        "~".to_string()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        format!("~/{}", shell_quote(rest))
    } else {
        shell_quote(trimmed)
    }
}

fn expand_local_home(path: &str) -> String {
    let trimmed = path.trim();
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    if trimmed == "~" {
        return home.display().to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        return home.join(rest).display().to_string();
    }
    trimmed.to_string()
}

#[cfg(unix)]
fn control_socket_path(machine: &MachineConfig) -> Option<PathBuf> {
    let dest = machine.ssh_host.as_deref()?;
    let dir = std::env::temp_dir().join("agentero-ssh");
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let mut hasher = Sha256::new();
    hasher.update(dest.as_bytes());
    if let Some(p) = machine.port {
        hasher.update(format!(":{p}").as_bytes());
    }
    if let Some(j) = machine.proxy_jump.as_deref() {
        hasher.update(format!("@{j}").as_bytes());
    }
    let hash = hex::encode(hasher.finalize());
    Some(dir.join(format!("cm-{}.sock", &hash[..16])))
}

pub fn build_ssh_args(machine: &MachineConfig) -> Result<(String, Vec<String>), AppError> {
    let dest = machine
        .ssh_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::domain(
                "machine_invalid",
                format!("Machine '{}' is missing sshHost", machine.id),
            )
        })?
        .to_string();

    let mut args = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=15".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=30".to_string(),
    ];

    #[cfg(unix)]
    if let Some(sock) = control_socket_path(machine) {
        args.extend([
            "-o".to_string(),
            "ControlMaster=auto".to_string(),
            "-o".to_string(),
            format!("ControlPath={}", sock.display()),
            "-o".to_string(),
            "ControlPersist=600".to_string(),
        ]);
    }

    if let Some(port) = machine.port.filter(|&p| p > 0) {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(identity) = machine
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("-i".to_string());
        args.push(expand_local_home(identity));
    }
    if let Some(jump) = machine
        .proxy_jump
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("-J".to_string());
        args.push(jump.to_string());
    }
    Ok((dest, args))
}

fn wrap_shell_script(workdir: Option<&str>, env_cmd: Option<&str>, command: &str) -> String {
    let mut parts = Vec::new();
    if let Some(dir) = workdir.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("cd {} || exit 1", cd_target_expr(dir)));
    }
    if let Some(env) = env_cmd.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("{{ {env}; }} || exit 1"));
    }
    parts.push(command.to_string());
    parts.join("\n")
}

pub async fn run_raw_shell(
    machine: &MachineConfig,
    script: &str,
    timeout_secs: u64,
) -> Result<(i32, String, String), AppError> {
    let timeout = Duration::from_secs(timeout_secs.clamp(5, 3600));
    let mut cmd = match machine.kind {
        MachineKind::Local => {
            let mut c = Command::new("sh");
            c.arg("-c").arg(script);
            c
        }
        MachineKind::Ssh => {
            let (dest, ssh_args) = build_ssh_args(machine)?;
            let mut c = Command::new("ssh");
            c.args(ssh_args);
            c.arg(dest);
            c.arg(script);
            c
        }
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| {
            AppError::domain(
                "ssh_timeout",
                format!("Command timed out after {timeout_secs}s on {}", machine.id),
            )
        })?
        .map_err(AppError::Io)?;

    let exit_code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok((exit_code, stdout, stderr))
}

pub async fn exec_command(
    machine: &MachineConfig,
    workdir_override: Option<&str>,
    env_override: Option<&str>,
    command: &str,
    timeout_secs: u64,
) -> Result<ExecOutput, AppError> {
    let workdir = workdir_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(machine
            .default_workdir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()));
    let env_cmd = env_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(machine
            .env_cmd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()));
    let script = wrap_shell_script(workdir, env_cmd, command);
    let (exit_code, stdout, stderr) = run_raw_shell(machine, &script, timeout_secs).await?;
    let shown_dir = workdir.unwrap_or("~").to_string();
    let location_header = format!("[{} | {}]", machine.id, shown_dir);
    Ok(ExecOutput {
        machine_id: machine.id.clone(),
        workdir: shown_dir,
        exit_code,
        stdout,
        stderr,
        location_header,
    })
}

pub async fn probe_machine(machine: &MachineConfig) -> MachineProbe {
    let workdir_expr = machine
        .default_workdir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(cd_target_expr)
        .unwrap_or_else(|| "~".to_string());
    let script = format!(
        r#"printf '__AG_PROBE__\n'
printf '__GPUS__\n'
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null || true
fi
printf '__SYS__\n'
uname -s 2>/dev/null || true
nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo ''
cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null || echo ''
awk '/MemTotal|MemAvailable/{{print $1,$2}}' /proc/meminfo 2>/dev/null || true
printf '__DISK__\n'
df -k {workdir_expr} 2>/dev/null | tail -n 1 || df -k . 2>/dev/null | tail -n 1 || true
printf '__END_PROBE__\n'"#
    );
    let at = now_rfc3339_millis();
    match run_raw_shell(machine, &script, 12).await {
        Ok((code, stdout, _stderr)) if code == 0 && stdout.contains("__AG_PROBE__") => {
            parse_probe_output(&machine.id, at, &stdout)
        }
        Ok((code, _stdout, stderr)) => MachineProbe {
            machine_id: machine.id.clone(),
            online: false,
            at,
            gpus: Vec::new(),
            load1: None,
            cpus: None,
            mem_total_mb: None,
            mem_available_mb: None,
            disk_free_gb: None,
            disk_total_gb: None,
            error: Some(if stderr.trim().is_empty() {
                format!("probe exited with code {code}")
            } else {
                stderr.trim().to_string()
            }),
        },
        Err(err) => MachineProbe {
            machine_id: machine.id.clone(),
            online: false,
            at,
            gpus: Vec::new(),
            load1: None,
            cpus: None,
            mem_total_mb: None,
            mem_available_mb: None,
            disk_free_gb: None,
            disk_total_gb: None,
            error: Some(err.to_string()),
        },
    }
}

fn parse_probe_output(machine_id: &str, at: String, raw: &str) -> MachineProbe {
    let body = raw
        .split_once("__AG_PROBE__")
        .map(|(_, rest)| rest)
        .unwrap_or(raw);
    let body = body
        .split_once("__END_PROBE__")
        .map(|(head, _)| head)
        .unwrap_or(body);

    let gpus_sec = section_between(body, "__GPUS__", "__SYS__");
    let sys_sec = section_between(body, "__SYS__", "__DISK__");
    let disk_sec = body
        .split_once("__DISK__")
        .map(|(_, s)| s)
        .unwrap_or_default();

    let mut gpus = Vec::new();
    for line in gpus_sec.lines() {
        let cols: Vec<&str> = line.split(',').map(str::trim).collect();
        if cols.len() >= 5 {
            if let (Ok(index), Ok(mem_total_mb), Ok(mem_used_mb), Ok(util_pct)) = (
                cols[0].parse::<u32>(),
                cols[2].parse::<u64>(),
                cols[3].parse::<u64>(),
                cols[4].parse::<u32>(),
            ) {
                gpus.push(GpuInfo {
                    index,
                    name: cols[1].to_string(),
                    mem_total_mb,
                    mem_used_mb,
                    util_pct,
                });
            }
        }
    }

    let mut sys_lines = sys_sec.lines().map(str::trim).filter(|l| !l.is_empty());
    let _os = sys_lines.next();
    let cpus = sys_lines.next().and_then(|s| s.parse::<u32>().ok());
    let load1 = sys_lines.next().and_then(|line| {
        let cleaned = line.trim_start_matches('{').trim();
        cleaned
            .split_whitespace()
            .next()
            .and_then(|v| v.parse::<f64>().ok())
    });

    let mut mem_total_mb = None;
    let mut mem_available_mb = None;
    for line in sys_lines {
        if let Some(kb_str) = line.strip_prefix("MemTotal:") {
            if let Ok(kb) = kb_str.trim().parse::<u64>() {
                mem_total_mb = Some(kb / 1024);
            }
        } else if let Some(kb_str) = line.strip_prefix("MemAvailable:") {
            if let Ok(kb) = kb_str.trim().parse::<u64>() {
                mem_available_mb = Some(kb / 1024);
            }
        }
    }

    let mut disk_free_gb = None;
    let mut disk_total_gb = None;
    if let Some(line) = disk_sec.lines().map(str::trim).find(|l| !l.is_empty()) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 4 {
            if let (Ok(total_k), Ok(avail_k)) = (cols[1].parse::<f64>(), cols[3].parse::<f64>()) {
                disk_total_gb = Some((total_k / 1024.0 / 1024.0 * 10.0).round() / 10.0);
                disk_free_gb = Some((avail_k / 1024.0 / 1024.0 * 10.0).round() / 10.0);
            }
        }
    }

    MachineProbe {
        machine_id: machine_id.to_string(),
        online: true,
        at,
        gpus,
        load1,
        cpus,
        mem_total_mb,
        mem_available_mb,
        disk_free_gb,
        disk_total_gb,
        error: None,
    }
}

fn section_between<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let after = text.split_once(start).map(|(_, s)| s).unwrap_or("");
    after.split_once(end).map(|(s, _)| s).unwrap_or(after)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_quotes_safely() {
        assert_eq!(shell_quote(""), "''");
        assert_eq!(shell_quote("abc"), "'abc'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
        assert_eq!(cd_target_expr("~/work/my proj"), "~/'work/my proj'");
        assert_eq!(cd_target_expr("~"), "~");
    }

    #[test]
    fn parses_nvidia_smi_probe() {
        let raw = "MOTD noise\n__AG_PROBE__\n__GPUS__\n0, NVIDIA A100-SXM4-80GB, 81920, 1024, 5\n1, NVIDIA A100-SXM4-80GB, 81920, 40960, 72\n__SYS__\nLinux\n64\n2.45 1.90 1.20 2/100 123\nMemTotal: 524288000\nMemAvailable: 400000000\n__DISK__\n/dev/nvme0n1 1048576000 200000000 848576000 20% /data\n__END_PROBE__\n";
        let p = parse_probe_output("a100", "2026-12-07T00:00:00.000Z".into(), raw);
        assert!(p.online);
        assert_eq!(p.gpus.len(), 2);
        assert_eq!(p.gpus[0].index, 0);
        assert_eq!(p.gpus[1].util_pct, 72);
        assert_eq!(p.cpus, Some(64));
        assert_eq!(p.load1, Some(2.45));
        assert_eq!(p.mem_total_mb, Some(512000));
        assert!(p.disk_free_gb.unwrap() > 800.0);
    }
}
