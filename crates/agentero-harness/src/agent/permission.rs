//! Approval policy (what may run without asking) and the broker interface
//! hosts implement to ask the user.

use crate::tools::{ToolEffect, ToolKind};
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ApprovalMode {
    /// Reads run freely; edits and commands ask.
    #[default]
    Default,
    /// Edits inside the workspace run freely; commands ask.
    AcceptEdits,
    /// Read-only: edits and commands are refused.
    Plan,
    /// Everything runs without asking (sandboxed hosts, trusted automation).
    Bypass,
}

impl ApprovalMode {
    pub const ALL: [ApprovalMode; 4] = [Self::Default, Self::AcceptEdits, Self::Plan, Self::Bypass];

    pub fn id(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::AcceptEdits => "accept-edits",
            Self::Plan => "plan",
            Self::Bypass => "bypass",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Default => "Ask",
            Self::AcceptEdits => "Accept edits",
            Self::Plan => "Plan (read-only)",
            Self::Bypass => "Full access",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Default => "Read freely; ask before editing files or running commands",
            Self::AcceptEdits => "Edit workspace files freely; ask before running commands",
            Self::Plan => "Investigate and plan without changing anything",
            Self::Bypass => "Run every tool without asking",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.id() == id.trim())
    }

    /// Most powerful tool effect offered to the model in this mode.
    pub fn max_effect(self) -> ToolEffect {
        match self {
            Self::Plan => ToolEffect::Read,
            _ => ToolEffect::Exec,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Ask,
    Deny(String),
}

#[derive(Debug, Clone, Default)]
pub struct PermissionPolicy {
    pub mode: ApprovalMode,
    always_allow: HashSet<String>,
    always_reject: HashSet<String>,
}

impl PermissionPolicy {
    pub fn new(mode: ApprovalMode) -> Self {
        Self {
            mode,
            ..Default::default()
        }
    }

    pub fn evaluate(&self, tool: &str, effect: ToolEffect) -> Verdict {
        if self.always_reject.contains(tool) {
            return Verdict::Deny(format!("`{tool}` was rejected for this session"));
        }
        let base = match (self.mode, effect) {
            (ApprovalMode::Bypass, _) => Verdict::Allow,
            // External URL fetches ask once per session (even though advertised
            // in Plan mode) so untrusted files cannot exfiltrate data via URLs.
            (_, ToolEffect::Read) if tool == "web_fetch" => Verdict::Ask,
            (_, ToolEffect::Read) => Verdict::Allow,
            (ApprovalMode::Plan, _) => Verdict::Deny(
                "plan mode is read-only; present your plan instead of making changes".into(),
            ),
            // Internal Markdown memory (`memory_write`) writes only to `.agentero/agent/memory/`
            // or `USER_PROFILE.md`, so allow it without interrupting flow outside Plan mode.
            (_, ToolEffect::Write) if tool == "memory_write" => Verdict::Allow,
            (ApprovalMode::AcceptEdits, ToolEffect::Write) => Verdict::Allow,
            _ => Verdict::Ask,
        };
        if base == Verdict::Ask && self.always_allow.contains(tool) {
            Verdict::Allow
        } else {
            base
        }
    }

    pub fn remember(&mut self, tool: &str, decision: PermissionDecision) {
        match decision {
            PermissionDecision::AllowAlways => {
                self.always_allow.insert(tool.to_string());
            }
            PermissionDecision::RejectAlways => {
                self.always_reject.insert(tool.to_string());
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone)]
pub struct PermissionRequest {
    pub call_id: String,
    pub tool: String,
    pub title: String,
    pub kind: ToolKind,
    pub effect: ToolEffect,
    pub args: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDecision {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
    /// The prompt was cancelled while waiting.
    Cancelled,
}

impl PermissionDecision {
    pub fn allowed(self) -> bool {
        matches!(self, Self::AllowOnce | Self::AllowAlways)
    }
}

#[async_trait]
pub trait PermissionBroker: Send + Sync {
    async fn request(&self, request: PermissionRequest) -> PermissionDecision;
}

/// Answers every request the same way (headless runs).
pub struct StaticBroker(pub PermissionDecision);

#[async_trait]
impl PermissionBroker for StaticBroker {
    async fn request(&self, _request: PermissionRequest) -> PermissionDecision {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_map_effects() {
        let p = PermissionPolicy::new(ApprovalMode::Default);
        assert_eq!(p.evaluate("read", ToolEffect::Read), Verdict::Allow);
        assert_eq!(p.evaluate("edit", ToolEffect::Write), Verdict::Ask);
        let p = PermissionPolicy::new(ApprovalMode::AcceptEdits);
        assert_eq!(p.evaluate("edit", ToolEffect::Write), Verdict::Allow);
        assert_eq!(p.evaluate("bash", ToolEffect::Exec), Verdict::Ask);
        let p = PermissionPolicy::new(ApprovalMode::Plan);
        assert!(matches!(
            p.evaluate("edit", ToolEffect::Write),
            Verdict::Deny(_)
        ));
        let p = PermissionPolicy::new(ApprovalMode::Bypass);
        assert_eq!(p.evaluate("bash", ToolEffect::Exec), Verdict::Allow);
    }

    #[test]
    fn remembers_always_decisions() {
        let mut p = PermissionPolicy::new(ApprovalMode::Default);
        p.remember("bash", PermissionDecision::AllowAlways);
        assert_eq!(p.evaluate("bash", ToolEffect::Exec), Verdict::Allow);
        p.remember("write", PermissionDecision::RejectAlways);
        assert!(matches!(
            p.evaluate("write", ToolEffect::Write),
            Verdict::Deny(_)
        ));
        assert_eq!(
            ApprovalMode::parse("accept-edits"),
            Some(ApprovalMode::AcceptEdits)
        );
    }
}
