//! The merged environment local agents and agent tooling run in.
//!
//! One owner for the layering — process env < login-shell fill-in <
//! descriptor overrides — plus PATH assembly in executable-resolution order
//! and AppImage loader hygiene. Consumers spawn through different
//! mechanisms: the ACP SDK's spawner only adds variables on top of the
//! inherited environment, so map consumers blank the AppImage loader
//! overrides (#1115), while shells that own their `Command` remove them
//! (`SanitizeAppImageEnv`). PATH helpers are shared by `acp/client.rs` and
//! `registry/lifecycle.rs` so the "which dirs does a GUI-launched app miss"
//! knowledge lives once.

use crate::models::AgentDescriptor;
use crate::registry::discovery::{login_shell_env, path_entries};
use std::collections::HashMap;
use std::path::PathBuf;

fn append_path_entries(entries: &mut Vec<PathBuf>, value: Option<&String>) {
    let Some(value) = value else {
        return;
    };
    for entry in std::env::split_paths(value) {
        if !entry.as_os_str().is_empty() && !entries.iter().any(|existing| existing == &entry) {
            entries.push(entry);
        }
    }
}

/// Dedup-append `entries` to `path`, preserving first-seen order.
pub(crate) fn extend_path_unique(
    path: &mut Vec<PathBuf>,
    entries: impl IntoIterator<Item = PathBuf>,
) {
    for entry in entries {
        if !path.iter().any(|existing| existing == &entry) {
            path.push(entry);
        }
    }
}

/// Build the environment for an ACP child process.
///
/// Non-PATH priority (low → high): process, missing login-shell values, descriptor.
/// PATH is merged in executable-resolution order: descriptor, process, login shell,
/// then common GUI-missing locations.
pub(crate) fn build_child_env(
    process_env: impl Iterator<Item = (String, String)>,
    shell_env: Option<&HashMap<String, String>>,
    desc_env: &HashMap<String, String>,
) -> HashMap<String, String> {
    let process_env: HashMap<String, String> = process_env.collect();
    let mut child_env = process_env.clone();
    if let Some(shell_env) = shell_env {
        for (key, value) in shell_env {
            child_env.entry(key.clone()).or_insert(value.clone());
        }
    }
    for (key, value) in desc_env {
        child_env.insert(key.clone(), value.clone());
    }

    let mut merged_path = Vec::new();
    append_path_entries(&mut merged_path, desc_env.get("PATH"));
    append_path_entries(&mut merged_path, process_env.get("PATH"));
    append_path_entries(
        &mut merged_path,
        shell_env.and_then(|environment| environment.get("PATH")),
    );
    extend_path_unique(&mut merged_path, path_entries());
    if let Ok(path) = std::env::join_paths(&merged_path) {
        child_env.insert("PATH".to_string(), path.to_string_lossy().to_string());
    }

    // AppImage's loader overrides make a host Node load the bundle's older
    // libraries and die before ACP starts (#1002). Done after merging so the
    // login shell cannot reintroduce them.
    //
    // Blank, not remove: this map is handed to `agent-client-protocol`'s
    // spawner, which only adds variables on top of the inherited environment,
    // so the parent's loader overrides must be overridden with empty values
    // (#1115).
    agentero_core::process::appimage_library_env(
        &mut child_env,
        agentero_core::process::AppImageEnvMode::Blank,
    );

    // Old launch descriptors may still carry an expired desktop binding.
    child_env.remove("AGENTERO_CONTEXT_GRANT");
    child_env
}

/// The merged environment for a registered agent: process env, login-shell
/// fill-in, then the descriptor's own overrides.
pub fn effective_local_agent_env(desc: &AgentDescriptor) -> HashMap<String, String> {
    build_child_env(std::env::vars(), login_shell_env().as_deref(), &desc.env)
}

/// Merged process + login-shell environment without any per-agent overrides.
/// Used when resolving a template-owned command (e.g. the login terminal) that
/// is not tied to a registered `AgentDescriptor`.
pub fn local_login_shell_env() -> HashMap<String, String> {
    build_child_env(
        std::env::vars(),
        login_shell_env().as_deref(),
        &HashMap::new(),
    )
}

/// Resolve `command` against the PATH of a merged agent environment.
pub fn resolve_command_in_agent_env(
    command: &str,
    environment: &HashMap<String, String>,
) -> Option<PathBuf> {
    let paths = environment
        .get("PATH")
        .map(|value| std::env::split_paths(value).collect::<Vec<_>>())
        .unwrap_or_default();
    agentero_core::process::resolve_command_in_paths(command, &paths)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_child_env_priority_order() {
        let process_env = vec![
            ("OPENAI_API_KEY".to_string(), "process-key".to_string()),
            ("SHARED".to_string(), "process".to_string()),
        ]
        .into_iter();
        let mut shell_env = HashMap::new();
        shell_env.insert(
            "OPENAI_BASE_URL".to_string(),
            "https://shell/v1".to_string(),
        );
        shell_env.insert("SHARED".to_string(), "shell".to_string());
        let mut desc_env = HashMap::new();
        desc_env.insert("OPENAI_API_KEY".to_string(), "desc-key".to_string());

        let env = build_child_env(process_env, Some(&shell_env), &desc_env);

        // desc_env wins over everything.
        assert_eq!(env.get("OPENAI_API_KEY"), Some(&"desc-key".to_string()));
        // shell_env fills missing keys but does not overwrite process env.
        assert_eq!(
            env.get("OPENAI_BASE_URL"),
            Some(&"https://shell/v1".to_string())
        );
        assert_eq!(env.get("SHARED"), Some(&"process".to_string()));
    }

    #[test]
    fn build_child_env_merges_path_in_resolution_order() {
        let process_path = std::env::join_paths(["/process/bin", "/shared/bin"]).unwrap();
        let shell_path = std::env::join_paths(["/shell/bin", "/shared/bin"]).unwrap();
        let descriptor_path = std::env::join_paths(["/descriptor/bin"]).unwrap();
        let process_env = vec![(
            "PATH".to_string(),
            process_path.to_string_lossy().into_owned(),
        )]
        .into_iter();
        let mut shell_env = HashMap::new();
        shell_env.insert(
            "PATH".to_string(),
            shell_path.to_string_lossy().into_owned(),
        );
        let mut desc_env = HashMap::new();
        desc_env.insert(
            "PATH".to_string(),
            descriptor_path.to_string_lossy().into_owned(),
        );

        let env = build_child_env(process_env, Some(&shell_env), &desc_env);
        let entries = std::env::split_paths(env.get("PATH").unwrap()).collect::<Vec<_>>();

        assert_eq!(entries[0], PathBuf::from("/descriptor/bin"));
        assert_eq!(entries[1], PathBuf::from("/process/bin"));
        assert_eq!(entries[2], PathBuf::from("/shared/bin"));
        assert_eq!(entries[3], PathBuf::from("/shell/bin"));
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.as_path() == std::path::Path::new("/shared/bin"))
                .count(),
            1
        );
    }

    #[test]
    fn build_child_env_drops_appimage_loader_overrides() {
        let process_env = vec![
            ("APPDIR".to_string(), "/tmp/.mount_Agentero".to_string()),
            (
                "LD_LIBRARY_PATH".to_string(),
                "/tmp/.mount_Agentero/usr/lib".to_string(),
            ),
            (
                "LD_PRELOAD".to_string(),
                "/tmp/.mount_Agentero/lib.so".to_string(),
            ),
        ]
        .into_iter();
        let mut shell_env = HashMap::new();
        shell_env.insert(
            "LD_LIBRARY_PATH".to_string(),
            "/tmp/.mount_Agentero/shell/lib".to_string(),
        );

        let env = build_child_env(process_env, Some(&shell_env), &HashMap::new());

        // Emptied, not removed: the ACP spawner only adds variables on top of
        // the inherited environment, so the parent's value must be overridden.
        assert_eq!(env.get("LD_LIBRARY_PATH"), Some(&String::new()));
        assert_eq!(env.get("LD_PRELOAD"), Some(&String::new()));
    }

    #[test]
    fn build_child_env_keeps_user_loader_overrides_outside_appimage() {
        let process_env =
            vec![("LD_LIBRARY_PATH".to_string(), "/opt/cuda/lib".to_string())].into_iter();

        let env = build_child_env(process_env, None, &HashMap::new());

        assert_eq!(
            env.get("LD_LIBRARY_PATH"),
            Some(&"/opt/cuda/lib".to_string())
        );
        assert!(!env.contains_key("LD_PRELOAD"));
    }

    /// The reported failure (#1115) was an inherited `LD_LIBRARY_PATH` reaching a
    /// real child, so assert on what the process actually receives.
    #[cfg(unix)]
    #[test]
    fn spawned_child_does_not_inherit_appimage_loader_overrides() {
        let env = build_child_env(
            vec![
                ("APPDIR".to_string(), "/tmp/.mount_Agentero".to_string()),
                (
                    "LD_LIBRARY_PATH".to_string(),
                    "/tmp/.mount_Agentero/usr/lib".to_string(),
                ),
                (
                    "LD_PRELOAD".to_string(),
                    "/tmp/.mount_Agentero/lib.so".to_string(),
                ),
            ]
            .into_iter(),
            None,
            &HashMap::new(),
        );
        // Simulate agent-client-protocol::spawn_process: add-on-top, no clear.
        let mut command = std::process::Command::new("sh");
        command
            .args([
                "-c",
                "printf '%s\\n' \"${LD_LIBRARY_PATH-<unset>}\" \"${LD_PRELOAD-<unset>}\"",
            ])
            .env("LD_LIBRARY_PATH", "/tmp/.mount_Agentero/usr/lib")
            .env("LD_PRELOAD", "/tmp/.mount_Agentero/lib.so");
        for (key, value) in &env {
            command.env(key, value);
        }
        let output = command.output().expect("spawn sh");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(stdout.lines().collect::<Vec<_>>(), vec!["", ""]);
    }
}
