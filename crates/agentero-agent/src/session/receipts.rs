//! Keep host-generated evidence and file receipts alongside provider-owned history.
//! The turn ID is carried in the user envelope; provider replay IDs may be synthetic.
use super::super::models::{AcpHistoryLine, AgentTurnFileChange};
use agentero_core::error::AppError;
use agentero_core::features::context::PresentedFile;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub(crate) const MARKER: &str = "Agentero receipt ID: ";

#[derive(Serialize, Deserialize)]
struct Receipt {
    turn: Uuid,
    answer_hash: String,
    sources: Vec<String>,
    files: Vec<(String, Option<String>)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    changed_files: Vec<AgentTurnFileChange>,
}

fn hash(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn directory(vault: &Path, agent: &str, session: &str) -> Result<PathBuf, AppError> {
    let vault = vault.canonicalize()?;
    let key = serde_json::to_string(&(vault.to_string_lossy(), agent, session))?;
    Ok(agentero_core::paths::agentero_config_dir()
        .join("agent-receipts")
        .join(hash(&key)))
}

/// Sessions imported from older releases may retain instructions even without
/// a local fingerprint. Remember only successful delivery of the new rules.
pub(super) fn context_marker(
    vault: &Path,
    agent: &str,
    session: &str,
) -> Result<PathBuf, AppError> {
    Ok(directory(vault, agent, session)?.join("context-v2"))
}

pub(crate) struct ReceiptFile {
    dir: PathBuf,
    turn: Uuid,
}

impl ReceiptFile {
    pub(crate) fn new(
        vault: &Path,
        agent: &str,
        session: &str,
        message: &str,
    ) -> Result<Self, AppError> {
        let turn = Uuid::parse_str(message).map_err(|e| AppError::message(e.to_string()))?;
        Ok(Self {
            dir: directory(vault, agent, session)?,
            turn,
        })
    }
    pub(crate) fn write(
        &self,
        answer: &str,
        sources: &[String],
        artifacts: &[PresentedFile],
        changed_files: &[AgentTurnFileChange],
    ) -> Result<(), AppError> {
        if artifacts.is_empty() && sources.is_empty() && changed_files.is_empty() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.dir)?;
        let receipt = Receipt {
            turn: self.turn,
            answer_hash: hash(answer.trim()),
            sources: sources.to_vec(),
            files: artifacts
                .iter()
                .map(|f| (f.path.clone(), f.title.clone()))
                .collect(),
            changed_files: changed_files.to_vec(),
        };
        agentero_core::fs::json_store_with(
            &self.dir.join(format!("{}.json", self.turn)),
            &receipt,
            &agentero_core::fs::AtomicOpts::OWNER_ONLY,
        )
    }
}

fn replay_turn(line: &AcpHistoryLine) -> Option<Uuid> {
    if line.kind != "user" {
        return None;
    }
    if let Some(id) = super::super::prompt::envelope::extract_turn_receipt_id(&line.text) {
        return Some(id);
    }
    let envelope = line
        .text
        .split_once(super::super::prompt::envelope::USER_REQUEST_MARKER)
        .map_or(line.text.as_str(), |(before, _)| before);
    envelope
        .lines()
        .find_map(|line| Uuid::parse_str(line.strip_prefix(MARKER)?.trim()).ok())
}

pub(crate) fn restore(
    vault: &Path,
    agent: &str,
    session: &str,
    lines: &mut Vec<AcpHistoryLine>,
) -> Result<(), AppError> {
    let dir = directory(vault, agent, session)?;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let mut by_turn = HashMap::new();
    let mut by_answer = HashMap::new();
    for entry in entries {
        let entry = entry?;
        if entry.path().extension().is_none_or(|e| e != "json") || !entry.file_type()?.is_file() {
            continue;
        }
        let receipt: Receipt = serde_json::from_reader(std::fs::File::open(entry.path())?)?;
        // A fallback is safe only when both transcript and receipt are unambiguous.
        by_answer
            .entry(receipt.answer_hash.clone())
            .and_modify(|id| *id = None)
            .or_insert(Some(receipt.turn));
        by_turn.insert(receipt.turn, receipt);
    }
    let marked: HashSet<_> = lines.iter().filter_map(replay_turn).collect();
    let mut answer_counts = HashMap::<String, usize>::new();
    for line in lines
        .iter()
        .filter(|l| l.kind == "agent" && !l.text.trim().is_empty())
    {
        *answer_counts.entry(hash(line.text.trim())).or_default() += 1;
    }
    // Some providers omit an empty assistant response after a tool succeeds.
    // Recreate its delivery card only when that exact user turn is identifiable.
    for i in (0..lines.len()).rev() {
        if let Some(id) = replay_turn(&lines[i]).filter(|id| by_turn.contains_key(id)) {
            if lines.get(i + 1).is_none_or(|l| l.kind == "user") {
                lines.insert(
                    i + 1,
                    AcpHistoryLine {
                        id: format!("receipt-{id}"),
                        kind: "agent".into(),
                        text: String::new(),
                        reasoning: None,
                        parts: vec![],
                        sources: vec![],
                        artifacts: vec![],
                        changed_files: vec![],
                    },
                );
            }
        }
    }
    let mut turn = None;
    for line in lines {
        if line.kind == "user" {
            turn = replay_turn(line);
        } else if line.kind == "agent" {
            let id = turn.take().or_else(|| {
                let key = hash(line.text.trim());
                if answer_counts.get(&key) != Some(&1) {
                    return None;
                }
                by_answer
                    .get(&key)
                    .copied()
                    .flatten()
                    .filter(|id| !marked.contains(id))
            });
            if let Some(receipt) = id.and_then(|id| by_turn.remove(&id)) {
                for source in receipt.sources {
                    if !line.sources.contains(&source) {
                        line.sources.push(source);
                    }
                }
                line.artifacts = receipt
                    .files
                    .into_iter()
                    .map(|(path, title)| PresentedFile {
                        vault: vault.to_string_lossy().into_owned(),
                        path,
                        title,
                    })
                    .collect();
                line.changed_files = receipt.changed_files;
            }
        }
    }
    Ok(())
}

pub(crate) fn forget(vault: &Path, agent: &str, session: &str) -> Result<(), AppError> {
    match std::fs::remove_dir_all(directory(vault, agent, session)?) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => Ok(result?),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_persists_and_restores_changed_files() {
        let vault = tempfile::tempdir().unwrap();
        let turn_id = Uuid::new_v4().to_string();
        let file = ReceiptFile::new(vault.path(), "codex", "sess-1", &turn_id).unwrap();
        let changes = vec![AgentTurnFileChange {
            path: "notes/paper.md".to_string(),
            status: "modified".to_string(),
            added_lines: 4,
            removed_lines: 2,
            added_words: Some(18),
            removed_words: Some(7),
            before_snapshot_id: Some("a".repeat(64)),
            after_snapshot_id: Some("b".repeat(64)),
        }];
        file.write("Updated paper.", &[], &[], &changes).unwrap();

        let mut lines = vec![
            AcpHistoryLine {
                id: "u1".into(),
                kind: "user".into(),
                text: format!(
                    "{MARKER}{turn_id}\n{}Revise intro",
                    super::super::super::prompt::envelope::USER_REQUEST_MARKER
                ),
                reasoning: None,
                parts: vec![],
                sources: vec![],
                artifacts: vec![],
                changed_files: vec![],
            },
            AcpHistoryLine {
                id: "a1".into(),
                kind: "agent".into(),
                text: "Updated paper.".into(),
                reasoning: None,
                parts: vec![],
                sources: vec![],
                artifacts: vec![],
                changed_files: vec![],
            },
        ];
        restore(vault.path(), "codex", "sess-1", &mut lines).unwrap();
        assert_eq!(lines[1].changed_files, changes);
    }

    #[test]
    fn receipt_restores_from_slim_turn_footer_and_empty_assistant_reply() {
        let vault = tempfile::tempdir().unwrap();
        let turn_id = Uuid::new_v4().to_string();
        let file = ReceiptFile::new(vault.path(), "codex", "sess-slim", &turn_id).unwrap();
        let artifacts = vec![PresentedFile {
            vault: vault.path().to_string_lossy().into_owned(),
            path: "notes/summary.md".to_string(),
            title: Some("Summary".to_string()),
        }];
        file.write("", &["paper:1".into()], &artifacts, &[])
            .unwrap();

        let footer = super::super::super::prompt::envelope::format_turn_footer(
            &turn_id,
            "agentero-cli --hosted",
        );
        let mut lines = vec![AcpHistoryLine {
            id: "u1".into(),
            kind: "user".into(),
            text: format!("Write summary\n\n{footer}"),
            reasoning: None,
            parts: vec![],
            sources: vec![],
            artifacts: vec![],
            changed_files: vec![],
        }];
        restore(vault.path(), "codex", "sess-slim", &mut lines).unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1].kind, "agent");
        assert_eq!(lines[1].sources, vec!["paper:1"]);
        assert_eq!(lines[1].artifacts.len(), 1);
        assert_eq!(lines[1].artifacts[0].path, "notes/summary.md");
    }

    #[test]
    fn receipt_restores_via_answer_hash_when_user_turn_has_no_marker() {
        let vault = tempfile::tempdir().unwrap();
        let turn_id = Uuid::new_v4().to_string();
        let file = ReceiptFile::new(vault.path(), "codex", "sess-plain", &turn_id).unwrap();
        file.write("Unique assistant answer.", &["src:1".into()], &[], &[])
            .unwrap();

        let mut lines = vec![
            AcpHistoryLine {
                id: "u1".into(),
                kind: "user".into(),
                text: "Plain user turn without any marker".into(),
                reasoning: None,
                parts: vec![],
                sources: vec![],
                artifacts: vec![],
                changed_files: vec![],
            },
            AcpHistoryLine {
                id: "a1".into(),
                kind: "agent".into(),
                text: "Unique assistant answer.".into(),
                reasoning: None,
                parts: vec![],
                sources: vec![],
                artifacts: vec![],
                changed_files: vec![],
            },
        ];
        restore(vault.path(), "codex", "sess-plain", &mut lines).unwrap();
        assert_eq!(lines[1].sources, vec!["src:1"]);
    }
}
