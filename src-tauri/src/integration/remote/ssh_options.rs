//! Optional SSH connection parameters (port / identity key / jump host) used
//! by the server wizard. They apply to SFTP sessions, probes and node tunnels;
//! everything falls back to `~/.ssh/config` when a field is empty.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SshOptions {
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

impl SshOptions {
    pub fn new(
        port: Option<u16>,
        identity_file: Option<String>,
        proxy_jump: Option<String>,
    ) -> Self {
        Self {
            port: port.filter(|p| *p > 0),
            identity_file: non_empty(identity_file),
            proxy_jump: non_empty(proxy_jump),
        }
    }

    /// `-p` / `-i` / `-J` flags for a system `ssh` invocation.
    pub fn ssh_args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(port) = self.port {
            args.push("-p".into());
            args.push(port.to_string());
        }
        if let Some(key) = &self.identity_file {
            args.push("-i".into());
            args.push(expand_home(key));
        }
        if let Some(jump) = &self.proxy_jump {
            args.push("-J".into());
            args.push(jump.clone());
        }
        args
    }

    pub fn identity_path(&self) -> Option<PathBuf> {
        self.identity_file
            .as_deref()
            .map(|key| PathBuf::from(expand_home(key)))
    }
}

pub fn expand_home(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed == "~" {
        return dirs::home_dir()
            .map(|home| home.to_string_lossy().to_string())
            .unwrap_or_else(|| trimmed.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    trimmed.to_string()
}
