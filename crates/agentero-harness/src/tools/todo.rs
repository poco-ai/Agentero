//! `todo_write`: the model's visible task plan (rendered as an ACP plan).

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoItem {
    pub content: String,
    pub status: TodoStatus,
}

pub struct TodoWriteTool;

#[async_trait]
impl Tool for TodoWriteTool {
    fn name(&self) -> &str {
        "todo_write"
    }
    fn description(&self) -> String {
        "Create or replace your task list for multi-step work (3+ steps). Send the full list \
         every time; keep exactly one item `in_progress` while working and mark items \
         `completed` as soon as they are done. The user sees this list live."
            .into()
    }
    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "content": {"type": "string"},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "completed"]}
                        },
                        "required": ["content", "status"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["todos"],
            "additionalProperties": false
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Think
    }
    fn effect(&self) -> ToolEffect {
        ToolEffect::Read
    }
    fn title(&self, _ctx: &ToolContext, _args: &Value) -> String {
        "Update plan".into()
    }
    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let todos: Vec<TodoItem> = match args.get("todos").cloned().map(serde_json::from_value) {
            Some(Ok(t)) => t,
            Some(Err(e)) => return ToolOutput::error(format!("invalid todos: {e}")),
            None => return ToolOutput::error("missing required argument `todos`"),
        };
        if let Ok(mut current) = ctx.todos.lock() {
            *current = todos.clone();
        }
        let done = todos
            .iter()
            .filter(|t| t.status == TodoStatus::Completed)
            .count();
        ToolOutput {
            content: format!("Plan updated ({done}/{} completed).", todos.len()),
            plan: Some(todos),
            ..Default::default()
        }
    }
}
