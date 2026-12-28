//! Wire types for one turn of research context.
//!
//! Field names are camelCase so the desktop IPC contract and the MCP tool
//! results stay the same shape.

use serde::{Deserialize, Serialize};

/// Where the turn started. Quick Chat and the sidebar share one resolver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ContextSurface {
    QuickChat,
    Sidebar,
}

/// How an anchor entered the turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type, Default)]
#[serde(rename_all = "snake_case")]
pub enum ContextAnchorKind {
    #[default]
    Selection,
    Paper,
    Mention,
}

/// One piece of user-supplied location: a selection, the open paper, or an @ mention.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContextAnchor {
    pub kind: ContextAnchorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    /// 1-based PDF page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_from: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_to: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    /// Composer annotation number, when the quote sits inline as `[Annotation N]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotation: Option<u32>,
    /// Composer source number, when an `@` mention sits inline as `[Source N]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<u32>,
    /// True when this anchor was passively auto-attached (e.g. open file) rather than explicitly `@`-mentioned.
    #[serde(default, skip_serializing_if = "is_false")]
    pub passive: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// What the host knows before it resolves a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContextRequest {
    pub surface: ContextSurface,
    #[serde(default)]
    pub question: String,
    #[serde(default)]
    pub anchors: Vec<ContextAnchor>,
}

/// A paper folder, a vault directory, or a single vault file attached to this turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContextSource {
    pub kind: ContextSourceKind,
    /// Vault-relative paper folder, directory, or file.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Composer source number matching `[Source N]` in the user prompt, when explicitly mentioned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<u32>,
    /// True when auto-attached as background context rather than explicitly mentioned.
    #[serde(default, skip_serializing_if = "is_false")]
    pub passive: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ContextSourceKind {
    Paper,
    File,
    /// An ordinary vault directory from an @ mention. Not a catalog paper.
    Directory,
}

/// Whether this session can call the context tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ContextExpansion {
    /// Local ACP session with a turn-bound evidence CLI.
    Cli,
    /// Remote agent, or an agent without a local CLI.
    /// The prompt carries only the minimum evidence and says so.
    PromptOnly,
}

/// Quote, title, and location copied into the prompt. Not the paper body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImmediateEvidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotation: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<u32>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub passive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_from: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_to: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default)]
    pub quote_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub citation_uri: Option<String>,
}

/// Research material resolved for the current question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContextPlan {
    pub expansion: ContextExpansion,
    pub immediate: Vec<ImmediateEvidence>,
    pub sources: Vec<ContextSource>,
}

/// Quote length copied into the prompt. The rest is available through evidence reads.
pub const PROMPT_QUOTE_CHARS: usize = 1_200;
