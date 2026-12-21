//! In-process subagent delegation (`task` tool).
//!
//! Spawns an isolated child [`Agent`] on an ephemeral in-memory [`Session`]
//! sharing the parent's model client, workspace roots and Vault, without
//! flooding the parent's context window with intermediate searches and file
//! reads. Consecutive read-only `task` calls run concurrently in `Agent::run_tools`.

use super::{
    Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, ToolRegistry, MAX_TOOL_OUTPUT_CHARS,
};
use crate::agent::{
    Agent, AgentConfig, AgentEvent, ApprovalMode, PermissionDecision, StaticBroker,
};
use crate::llm::{ContentPart, Message, ModelClient};
use crate::session::Session;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const SUBAGENT_MAX_STEPS: usize = 25;

/// Live parent handles shared with [`TaskTool`] so model or approval-mode
/// switches mid-session propagate automatically to subagents.
pub struct SubagentState {
    pub model: Mutex<Arc<dyn ModelClient>>,
    pub fast_model: Mutex<Option<Arc<dyn ModelClient>>>,
    pub parent_mode: Mutex<ApprovalMode>,
    pub base_tools: ToolRegistry,
}

pub struct TaskTool {
    state: Arc<SubagentState>,
}

impl TaskTool {
    pub fn new(state: Arc<SubagentState>) -> Self {
        Self { state }
    }
}

#[async_trait]
impl Tool for TaskTool {
    fn name(&self) -> &str {
        "task"
    }

    fn description(&self) -> String {
        "Delegate a focused research or codebase sub-task to an isolated subagent with its own \
         context window. Use this to investigate papers, compare multiple sources in parallel, \
         or explore large codebases without filling the main conversation context. The subagent \
         does not see earlier messages, so include all needed file paths, paper IDs and questions \
         in `prompt`. Preserve any `agentero://cite/…` URIs it returns verbatim."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": "Short 3–6 word title for the sub-task (shown in the UI)."
                },
                "prompt": {
                    "type": "string",
                    "description": "Self-contained instructions and expected output for the subagent."
                },
                "read_only": {
                    "type": "boolean",
                    "description": "Run in read-only mode (default true). Set false only when the parent session allows automatic edits."
                },
                "model_tier": {
                    "type": "string",
                    "enum": ["auto", "primary", "fast"],
                    "description": "Model routing tier: `auto` uses the lightweight fast model for read-only exploration when configured, or `primary` for edits/deep reasoning."
                }
            },
            "required": ["description", "prompt"],
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Think
    }

    fn effect(&self) -> ToolEffect {
        // Unapproved mutating calls inside the child are still gated by the
        // parent's ApprovalMode + StaticBroker(RejectOnce), so advertising Read
        // lets the parent fan out parallel research subagents safely.
        ToolEffect::Read
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let desc = args
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("subagent");
        format!("Task · {}", desc.chars().take(60).collect::<String>())
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(prompt) = args
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return ToolOutput::error("missing required argument `prompt`");
        };
        let read_only = args
            .get("read_only")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let model_tier = args
            .get("model_tier")
            .and_then(Value::as_str)
            .unwrap_or("auto");

        let Ok(primary_model) = self.state.model.lock().map(|g| g.clone()) else {
            return ToolOutput::error("subagent model unavailable");
        };
        let fast_model = self.state.fast_model.lock().ok().and_then(|g| g.clone());
        let use_fast = match model_tier {
            "fast" => true,
            "primary" => false,
            _ => read_only,
        };
        let model = if use_fast {
            fast_model.unwrap_or(primary_model)
        } else {
            primary_model
        };
        let parent_mode = self
            .state
            .parent_mode
            .lock()
            .map(|g| *g)
            .unwrap_or(ApprovalMode::Default);
        let child_mode = if read_only {
            ApprovalMode::Plan
        } else {
            parent_mode
        };

        let mut child_ctx = ToolContext::new(ctx.cwd.clone(), ctx.vault.clone());
        child_ctx.roots = ctx.roots.clone();
        child_ctx.env = ctx.env.clone();
        child_ctx.turn_token = ctx.turn_token.clone();
        child_ctx.session_dir = ctx.session_dir.clone();

        let child_config = AgentConfig {
            max_steps: SUBAGENT_MAX_STEPS,
            auto_compact: true,
            verify_citations: true,
            max_continuations: 1,
            enable_subagents: false,
            reasoning: None,
            host_instructions: Some(
                "You are running as a focused subagent for a parent agent. Investigate thoroughly \
                 with your tools, preserve exact `agentero://cite/…` URIs verbatim for any paper \
                 claims, and return a concise, self-contained report."
                    .into(),
            ),
        };

        let mut child = Agent::new(
            model,
            self.state.base_tools.without("task"),
            child_ctx,
            child_mode,
            child_config,
        );
        let mut child_session = Session::ephemeral(ctx.cwd.clone(), ctx.vault.clone());
        let tool_steps = Mutex::new(0usize);
        let sink = |event: AgentEvent| {
            if matches!(event, AgentEvent::ToolCallStarted { .. }) {
                if let Ok(mut n) = tool_steps.lock() {
                    *n += 1;
                }
            }
        };

        let outcome = child
            .run_turn(
                &mut child_session,
                vec![ContentPart::text(prompt)],
                &sink,
                &StaticBroker(PermissionDecision::RejectOnce),
                ctx.cancel.clone(),
            )
            .await;

        match outcome {
            Ok(turn) => {
                let mut answer = String::new();
                for msg in child_session.transcript().into_iter().rev() {
                    if let Message::Assistant { text, .. } = msg {
                        if !text.trim().is_empty() {
                            answer = text;
                            break;
                        }
                    }
                }
                if answer.trim().is_empty() {
                    answer = format!(
                        "(subagent finished with {:?} and no text output)",
                        turn.stop
                    );
                }
                ToolOutput::ok(ctx.cap_tool_output("task", &answer, MAX_TOOL_OUTPUT_CHARS))
            }
            Err(e) => ToolOutput::error(format!("subagent failed: {e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::ScriptedModel;

    #[tokio::test]
    async fn delegates_to_isolated_subagent_and_prevents_recursion() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("paper_notes.md"),
            "Key finding: 75% mask ratio.",
        )
        .unwrap();

        let model = Arc::new(ScriptedModel::new(vec![
            // Parent calls `task`
            ScriptedModel::tool_call(
                "t1",
                "task",
                r#"{"description":"Read notes","prompt":"Read paper_notes.md and report the mask ratio."}"#,
            ),
            // Subagent calls `read`
            ScriptedModel::tool_call("s1", "read", r#"{"path":"paper_notes.md"}"#),
            // Subagent returns report
            ScriptedModel::text("Subagent report: paper_notes.md states a 75% mask ratio."),
            // Parent synthesizes final answer
            ScriptedModel::text("The mask ratio is 75%."),
        ]));

        let ctx = ToolContext::new(dir.path().to_path_buf(), None);
        let mut parent = Agent::new(
            model.clone(),
            ToolRegistry::with_builtins(),
            ctx,
            ApprovalMode::Default,
            AgentConfig::default(),
        );
        assert!(parent.tools().get("task").is_some());

        let mut session = Session::ephemeral(dir.path().to_path_buf(), None);
        let out = parent
            .run_turn(
                &mut session,
                vec![ContentPart::text("What is the mask ratio?")],
                &|_| {},
                &StaticBroker(PermissionDecision::RejectOnce),
                crate::CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(out.stop, crate::agent::TurnStop::EndTurn);

        let reqs = model.requests.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        // Parent request has `task`; subagent requests do NOT have `task` (no recursion) or `bash` (plan mode).
        assert!(reqs[0].tools.iter().any(|t| t.name == "task"));
        assert!(reqs[1]
            .tools
            .iter()
            .all(|t| t.name != "task" && t.name != "bash"));
        // Parent context stayed compact (only user -> assistant(task) -> tool_result -> assistant).
        assert_eq!(session.transcript().len(), 4);
    }
}
