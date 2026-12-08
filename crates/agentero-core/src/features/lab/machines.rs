//! Multi-machine registry ("算力通讯录") for local and SSH compute targets.
//!
//! Global machines live in `<agentero_config_dir>/machines.json`. An optional
//! vault-local overlay at `<vault>/.agentero/machines.json` is merged by `id`.
//! A virtual `"local"` machine is always available without configuration.

use crate::error::AppError;
use crate::fs::atomic_write;
use crate::paths::agentero_config_dir;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const LOCAL_MACHINE_ID: &str = "local";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum MachineKind {
    Local,
    Ssh,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MachineConfig {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub kind: MachineKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub datasets: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_workdir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_cmd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardware: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub mem_total_mb: u64,
    pub mem_used_mb: u64,
    pub util_pct: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MachineProbe {
    pub machine_id: String,
    pub online: bool,
    pub at: String,
    #[serde(default)]
    pub gpus: Vec<GpuInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load1: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mem_total_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mem_available_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_free_gb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_total_gb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineRegistryFile {
    #[serde(default)]
    machines: Vec<MachineConfig>,
}

pub fn global_machines_path() -> PathBuf {
    agentero_config_dir().join("machines.json")
}

pub fn vault_machines_path(vault: &Path) -> PathBuf {
    vault.join(".agentero").join("machines.json")
}

pub fn default_local_machine() -> MachineConfig {
    MachineConfig {
        id: LOCAL_MACHINE_ID.to_string(),
        label: Some("Local Machine".to_string()),
        kind: MachineKind::Local,
        ssh_host: None,
        port: None,
        identity_file: None,
        proxy_jump: None,
        tags: vec![
            "local".to_string(),
            "cpu".to_string(),
            "analysis".to_string(),
        ],
        datasets: Vec::new(),
        default_workdir: None,
        env_cmd: None,
        note: Some(
            "Local workstation for data analysis, DuckDB, plotting, and lightweight checks."
                .to_string(),
        ),
        color: Some("#64748b".to_string()),
        hardware: None,
    }
}

pub fn validate_machine_id(id: &str) -> Result<(), AppError> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err(AppError::domain(
            "machine_id_invalid",
            "Machine ID must be 1..=32 characters",
        ));
    }
    let mut chars = trimmed.chars();
    let first = chars.next().unwrap();
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err(AppError::domain(
            "machine_id_invalid",
            "Machine ID must start with a lowercase letter or digit",
        ));
    }
    if !chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
        return Err(AppError::domain(
            "machine_id_invalid",
            "Machine ID may only contain [a-z0-9_-]",
        ));
    }
    Ok(())
}

fn read_registry_file(path: &Path) -> Result<Vec<MachineConfig>, AppError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(path)?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed: MachineRegistryFile = serde_json::from_str(&raw).map_err(|e| {
        AppError::domain(
            "machine_registry_invalid",
            format!("Invalid machines.json at {}: {e}", path.display()),
        )
    })?;
    Ok(parsed.machines)
}

fn write_registry_file(path: &Path, machines: &[MachineConfig]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = MachineRegistryFile {
        machines: machines.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&file)?;
    atomic_write(path, &bytes)?;
    Ok(())
}

pub fn load_machines(vault: Option<&Path>) -> Result<Vec<MachineConfig>, AppError> {
    load_machines_from(&global_machines_path(), vault)
}

pub fn load_machines_from(
    global_path: &Path,
    vault: Option<&Path>,
) -> Result<Vec<MachineConfig>, AppError> {
    let mut map: BTreeMap<String, MachineConfig> = BTreeMap::new();
    map.insert(LOCAL_MACHINE_ID.to_string(), default_local_machine());
    for m in read_registry_file(global_path)? {
        if validate_machine_id(&m.id).is_ok() {
            map.insert(m.id.clone(), m);
        }
    }
    if let Some(vault_root) = vault {
        for m in read_registry_file(&vault_machines_path(vault_root))? {
            if validate_machine_id(&m.id).is_ok() {
                map.insert(m.id.clone(), m);
            }
        }
    }
    if let Some(local) = map.get_mut(LOCAL_MACHINE_ID) {
        local.kind = MachineKind::Local;
    }
    let mut out = Vec::with_capacity(map.len());
    if let Some(local) = map.remove(LOCAL_MACHINE_ID) {
        out.push(local);
    }
    out.extend(map.into_values());
    Ok(out)
}

pub fn get_machine(vault: Option<&Path>, id: &str) -> Result<MachineConfig, AppError> {
    let machines = load_machines(vault)?;
    machines
        .into_iter()
        .find(|m| m.id == id)
        .ok_or_else(|| AppError::domain("machine_not_found", format!("Unknown machine: {id}")))
}

/// Resolve target machine from explicit argument, `AGENTERO_MACHINE` env, or `"local"`.
pub fn resolve_machine(
    vault: Option<&Path>,
    explicit_id: Option<&str>,
) -> Result<MachineConfig, AppError> {
    let target = explicit_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("AGENTERO_MACHINE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| LOCAL_MACHINE_ID.to_string());
    get_machine(vault, &target)
}

pub fn save_machine(cfg: MachineConfig) -> Result<MachineConfig, AppError> {
    save_machine_to(&global_machines_path(), cfg)
}

pub fn save_machine_to(path: &Path, mut cfg: MachineConfig) -> Result<MachineConfig, AppError> {
    cfg.id = cfg.id.trim().to_string();
    validate_machine_id(&cfg.id)?;
    if cfg.id == LOCAL_MACHINE_ID {
        cfg.kind = MachineKind::Local;
        cfg.ssh_host = None;
    } else if cfg.kind == MachineKind::Ssh
        && cfg
            .ssh_host
            .as_deref()
            .map(str::trim)
            .is_none_or(str::is_empty)
    {
        return Err(AppError::domain(
            "machine_invalid",
            "SSH machine requires sshHost",
        ));
    }
    let mut list = read_registry_file(path)?;
    if let Some(existing) = list.iter_mut().find(|m| m.id == cfg.id) {
        *existing = cfg.clone();
    } else {
        list.push(cfg.clone());
    }
    write_registry_file(path, &list)?;
    Ok(cfg)
}

pub fn remove_machine(id: &str) -> Result<bool, AppError> {
    remove_machine_from(&global_machines_path(), id)
}

pub fn remove_machine_from(path: &Path, id: &str) -> Result<bool, AppError> {
    if id.trim() == LOCAL_MACHINE_ID {
        return Err(AppError::domain(
            "machine_protected",
            "Built-in local machine cannot be removed",
        ));
    }
    let mut list = read_registry_file(path)?;
    let before = list.len();
    list.retain(|m| m.id != id);
    if list.len() == before {
        return Ok(false);
    }
    write_registry_file(path, &list)?;
    Ok(true)
}

pub fn update_machine_hardware(id: &str, hardware: String) -> Result<(), AppError> {
    let path = global_machines_path();
    let mut list = read_registry_file(&path)?;
    if let Some(entry) = list.iter_mut().find(|m| m.id == id) {
        entry.hardware = Some(hardware);
        write_registry_file(&path, &list)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_machine_ids() {
        assert!(validate_machine_id("a100-prod").is_ok());
        assert!(validate_machine_id("box_4090").is_ok());
        assert!(validate_machine_id("").is_err());
        assert!(validate_machine_id("BadUpper").is_err());
        assert!(validate_machine_id("-dash").is_err());
        assert!(validate_machine_id("host with space").is_err());
    }

    #[test]
    fn registry_crud_keeps_local_first() {
        let dir = tempfile::tempdir().unwrap();
        let reg = dir.path().join("machines.json");
        let m = MachineConfig {
            id: "gpu-1".into(),
            label: Some("A100".into()),
            kind: MachineKind::Ssh,
            ssh_host: Some("lab-a100".into()),
            port: None,
            identity_file: None,
            proxy_jump: None,
            tags: vec!["a100".into()],
            datasets: vec!["/data/imagenet".into()],
            default_workdir: Some("~/work".into()),
            env_cmd: Some("conda activate pt".into()),
            note: Some("Primary".into()),
            color: Some("#8b5cf6".into()),
            hardware: None,
        };
        save_machine_to(&reg, m).unwrap();
        let all = load_machines_from(&reg, None).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, "local");
        assert_eq!(all[1].id, "gpu-1");
        assert!(remove_machine_from(&reg, "local").is_err());
        assert!(remove_machine_from(&reg, "gpu-1").unwrap());
        assert!(!remove_machine_from(&reg, "gpu-1").unwrap());
    }
}
