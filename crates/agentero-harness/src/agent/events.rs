//! Engine → host events.

use crate::llm::Usage;
use crate::tools::{FileDiff, TodoItem, ToolEffect, ToolKind};
use serde_json::Value;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolCallStatus {
    Completed,
    Failed,
    /// Denied by policy or by the user.
    Rejected,
}

#[derive(Debug, Clone)]
pub enum AgentEvent {
    TextDelta(String),
    ReasoningDelta(String),
    ToolCallStarted {
        call_id: String,
        name: String,
        title: String,
        kind: ToolKind,
        effect: ToolEffect,
        args: Value,
        locations: Vec<PathBuf>,
    },
    /// Live incremental output preview emitted while a long-running tool executes.
    ToolCallProgress {
        call_id: String,
        output: String,
    },
    ToolCallFinished {
        call_id: String,
        status: ToolCallStatus,
        output: String,
        diffs: Vec<FileDiff>,
    },
    Plan(Vec<TodoItem>),
    Usage {
        /// Usage of the last model call.
        last: Usage,
        /// Cumulative usage of this agent instance.
        total: Usage,
        context_tokens: u64,
        context_window: u32,
        /// Cumulative estimated USD cost across the session when model pricing is known.
        cost_usd: Option<f64>,
    },
    /// Informational message for the user (retries, compaction, limits).
    Notice(String),
}

/// Receiver of engine events. Implemented for closures and channels.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: AgentEvent);
}

impl<F: Fn(AgentEvent) + Send + Sync> EventSink for F {
    fn emit(&self, event: AgentEvent) {
        self(event)
    }
}

impl EventSink for tokio::sync::mpsc::UnboundedSender<AgentEvent> {
    fn emit(&self, event: AgentEvent) {
        let _ = self.send(event);
    }
}
