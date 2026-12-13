//! Opt in new interactive sessions only. Some agents defer changes to
//! persisted developer instructions until compaction. A missing or stale
//! marker must never make an existing session lose its Vault boundary.
use super::visibility::PersistedSessionIds;
use crate::features::agent::prompt::envelope::session_instructions;
use agent_client_protocol::v1::schema::{ContentBlock, SystemPrompt};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::LazyLock;

static DELIVERED: LazyLock<PersistedSessionIds> = LazyLock::new(|| {
    PersistedSessionIds::open(crate::core::paths::agentero_data_dir().join("acp-prompt-v1.json"))
});

pub(super) fn system_prompt(enabled: bool) -> Option<SystemPrompt> {
    enabled.then(|| SystemPrompt::new(vec![ContentBlock::from(session_instructions())]))
}

// Store only bounded, versioned hashes, never paths, prompts or session IDs.
#[derive(Clone)]
pub(super) struct PromptScope([u8; 32]);

impl PromptScope {
    pub(super) fn new(agent: &str, cwd: &Path, remote: Option<&str>) -> Self {
        let context = serde_json::to_vec(&(
            agent,
            cwd.as_os_str().as_encoded_bytes(),
            remote,
            session_instructions(),
        ))
        .expect("strings and bytes serialize");
        Self(Sha256::digest(context).into())
    }

    fn key(&self, id: &str) -> String {
        hex::encode(
            Sha256::new()
                .chain_update(self.0)
                .chain_update(id)
                .finalize(),
        )
    }

    pub(super) fn record(&self, id: &str, appended: bool) {
        let key = self.key(id);
        if appended {
            DELIVERED.track(&key);
        } else {
            // Reverting to an older adapter or deleting a session invalidates
            // previous delivery. A later upgrade must not infer support.
            DELIVERED.forget(&key);
        }
    }

    pub(super) fn known(&self, id: &str) -> bool {
        DELIVERED.contains(&self.key(id))
    }

    pub(super) fn enabled(
        &self,
        capable: bool,
        workflow: &str,
        command: bool,
        resume: Option<&str>,
    ) -> bool {
        capable && workflow != "translate" && resume.map_or(!command, |id| self.known(id))
    }
}

// Direct reuse skips session setup. Do not send a translation or raw
// first command to the preheated chat, or a new chat to a bound thread.
// A different resume ID will be bound by session/resume or session/load.
pub(super) fn reusable(
    resume: Option<&str>,
    current_id: &str,
    used: bool,
    current_prompt: bool,
    requested_prompt: bool,
) -> bool {
    match resume {
        None => !used && current_prompt == requested_prompt,
        Some(id) => id != current_id || current_prompt == requested_prompt,
    }
}
