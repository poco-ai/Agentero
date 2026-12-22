//! Fold a provider stream back into an assistant message.

use super::types::{Message, Reasoning, StopReason, StreamEvent, ToolCall, Usage};
use std::collections::BTreeMap;

#[derive(Debug, Default)]
struct PendingCall {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Debug, Default)]
pub struct Assembler {
    text: String,
    reasoning: String,
    signature: Option<String>,
    calls: BTreeMap<usize, PendingCall>,
    usage: Usage,
    stop: Option<StopReason>,
}

impl Assembler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, event: &StreamEvent) {
        match event {
            StreamEvent::TextDelta(delta) => self.text.push_str(delta),
            StreamEvent::ReasoningDelta(delta) => self.reasoning.push_str(delta),
            StreamEvent::ReasoningSignature(sig) => {
                self.signature.get_or_insert_with(String::new).push_str(sig)
            }
            StreamEvent::ToolCallStart { index, id, name } => {
                let call = self.calls.entry(*index).or_default();
                if !id.is_empty() {
                    call.id = id.clone();
                }
                if !name.is_empty() {
                    call.name = name.clone();
                }
            }
            StreamEvent::ToolCallDelta { index, arguments } => {
                self.calls
                    .entry(*index)
                    .or_default()
                    .arguments
                    .push_str(arguments);
            }
            StreamEvent::Usage(usage) => {
                // Providers report cumulative usage; keep the max per field so
                // Anthropic's split start/delta reports combine correctly.
                self.usage.input_tokens = self.usage.input_tokens.max(usage.input_tokens);
                self.usage.output_tokens = self.usage.output_tokens.max(usage.output_tokens);
                self.usage.cache_read_tokens =
                    self.usage.cache_read_tokens.max(usage.cache_read_tokens);
                self.usage.cache_write_tokens =
                    self.usage.cache_write_tokens.max(usage.cache_write_tokens);
            }
            StreamEvent::Done(stop) => self.stop = Some(stop.clone()),
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn usage(&self) -> Usage {
        self.usage
    }

    pub fn has_tool_calls(&self) -> bool {
        self.calls.values().any(|c| !c.name.is_empty())
    }

    /// Finish into `(message, stop_reason, usage)`. Tool calls without an id
    /// get a synthetic one so results can still be correlated.
    pub fn finish(self) -> (Message, StopReason, Usage) {
        let tool_calls: Vec<ToolCall> = self
            .calls
            .into_iter()
            .filter(|(_, c)| !c.name.is_empty())
            .map(|(index, c)| ToolCall {
                id: if c.id.is_empty() {
                    format!("call_{index}_{}", uuid::Uuid::new_v4().simple())
                } else {
                    c.id
                },
                name: c.name,
                arguments: c.arguments,
            })
            .collect();
        let reasoning =
            (!self.reasoning.is_empty() || self.signature.is_some()).then_some(Reasoning {
                text: self.reasoning,
                signature: self.signature,
            });
        let stop = match self.stop {
            Some(stop) => stop,
            None if !tool_calls.is_empty() => StopReason::ToolUse,
            None => StopReason::EndTurn,
        };
        (
            Message::Assistant {
                text: self.text,
                reasoning,
                tool_calls,
            },
            stop,
            self.usage,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assembles_text_and_tool_calls() {
        let mut a = Assembler::new();
        a.push(&StreamEvent::TextDelta("Hel".into()));
        a.push(&StreamEvent::TextDelta("lo".into()));
        a.push(&StreamEvent::ToolCallStart {
            index: 0,
            id: "c1".into(),
            name: "read".into(),
        });
        a.push(&StreamEvent::ToolCallDelta {
            index: 0,
            arguments: "{\"path\":".into(),
        });
        a.push(&StreamEvent::ToolCallDelta {
            index: 0,
            arguments: "\"a.md\"}".into(),
        });
        a.push(&StreamEvent::Done(StopReason::ToolUse));
        let (msg, stop, _) = a.finish();
        assert_eq!(stop, StopReason::ToolUse);
        match msg {
            Message::Assistant {
                text, tool_calls, ..
            } => {
                assert_eq!(text, "Hello");
                assert_eq!(tool_calls.len(), 1);
                assert_eq!(tool_calls[0].parsed_arguments()["path"], "a.md");
            }
            _ => panic!("expected assistant"),
        }
    }
}
