//! Scripted model for tests and offline demos.

use super::{ModelClient, ModelInfo, ModelRequest, StopReason, StreamEvent, Usage};
use crate::error::{AgentError, Result};
use async_trait::async_trait;
use futures_util::stream::{self, BoxStream, StreamExt};
use std::collections::VecDeque;
use std::sync::Mutex;

/// One scripted reply: a list of events, or an error returned by `stream`.
pub enum Script {
    Events(Vec<StreamEvent>),
    Fail(AgentError),
}

/// Plays back scripted replies in order and records every request.
pub struct ScriptedModel {
    info: ModelInfo,
    replies: Mutex<VecDeque<Script>>,
    pub requests: Mutex<Vec<ModelRequest>>,
}

impl ScriptedModel {
    pub fn new(replies: Vec<Script>) -> Self {
        Self {
            info: ModelInfo::lookup("scripted"),
            replies: Mutex::new(replies.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    pub fn with_info(mut self, info: ModelInfo) -> Self {
        self.info = info;
        self
    }

    /// A plain text reply.
    pub fn text(text: &str) -> Script {
        Script::Events(vec![
            StreamEvent::TextDelta(text.to_string()),
            StreamEvent::Usage(Usage {
                input_tokens: 10,
                output_tokens: 5,
                ..Default::default()
            }),
            StreamEvent::Done(StopReason::EndTurn),
        ])
    }

    /// A reply that calls one tool.
    pub fn tool_call(id: &str, name: &str, arguments: &str) -> Script {
        Script::Events(vec![
            StreamEvent::ToolCallStart {
                index: 0,
                id: id.to_string(),
                name: name.to_string(),
            },
            StreamEvent::ToolCallDelta {
                index: 0,
                arguments: arguments.to_string(),
            },
            StreamEvent::Done(StopReason::ToolUse),
        ])
    }

    /// A reply that calls several tools at once.
    pub fn tool_calls(calls: &[(&str, &str, &str)]) -> Script {
        let mut events = Vec::new();
        for (index, (id, name, args)) in calls.iter().enumerate() {
            events.push(StreamEvent::ToolCallStart {
                index,
                id: id.to_string(),
                name: name.to_string(),
            });
            events.push(StreamEvent::ToolCallDelta {
                index,
                arguments: args.to_string(),
            });
        }
        events.push(StreamEvent::Done(StopReason::ToolUse));
        Script::Events(events)
    }

    pub fn request_count(&self) -> usize {
        self.requests.lock().map(|r| r.len()).unwrap_or(0)
    }
}

#[async_trait]
impl ModelClient for ScriptedModel {
    fn info(&self) -> &ModelInfo {
        &self.info
    }

    async fn stream(
        &self,
        request: ModelRequest,
    ) -> Result<BoxStream<'static, Result<StreamEvent>>> {
        self.requests.lock().expect("lock").push(request);
        let next = self.replies.lock().expect("lock").pop_front();
        match next {
            Some(Script::Events(events)) => Ok(stream::iter(events.into_iter().map(Ok)).boxed()),
            Some(Script::Fail(e)) => Err(e),
            None => Ok(stream::iter(vec![
                Ok(StreamEvent::TextDelta("(script exhausted)".into())),
                Ok(StreamEvent::Done(StopReason::EndTurn)),
            ])
            .boxed()),
        }
    }
}
