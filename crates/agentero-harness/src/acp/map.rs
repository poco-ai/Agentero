//! Engine ⇄ ACP type mapping.

use crate::agent::{AgentEvent, ToolCallStatus as EngineStatus};
use crate::llm::{ContentPart, Message};
use crate::session::Session;
use crate::tools::{truncate_middle, TodoStatus, ToolKind as EngineKind};
use agent_client_protocol::v1::schema::{
    Content, ContentBlock, ContentChunk, Cost, CursorAnchor, CursorAnchorPosition,
    CursorCapabilities, CursorForkCapabilities, CursorMessageAnchor, CursorUpdate, Diff,
    EmbeddedResourceResource, MessageId, Notice, NoticeSeverity, Plan, PlanEntry,
    PlanEntryPriority, PlanEntryStatus, SessionUpdate, ToolCall, ToolCallContent, ToolCallLocation,
    ToolCallStatus, ToolCallUpdate, ToolCallUpdateFields, ToolKind, UsageUpdate,
};
use serde_json::json;

/// Tool output shown in the UI (the model still receives the full text).
const MAX_UI_OUTPUT_CHARS: usize = 8_000;

pub fn tool_kind(kind: EngineKind) -> ToolKind {
    match kind {
        EngineKind::Read => ToolKind::Read,
        EngineKind::Edit => ToolKind::Edit,
        EngineKind::Delete => ToolKind::Delete,
        EngineKind::Move => ToolKind::Move,
        EngineKind::Search => ToolKind::Search,
        EngineKind::Execute => ToolKind::Execute,
        EngineKind::Think => ToolKind::Think,
        EngineKind::Fetch => ToolKind::Fetch,
        EngineKind::Other => ToolKind::Other,
    }
}

fn text_block(text: impl Into<String>) -> ContentBlock {
    ContentBlock::from(text.into())
}

/// Convert an ACP prompt into engine content parts. Embedded resources
/// (files the user attached or `@`-mentioned) are inlined with their URI.
pub fn prompt_parts(blocks: &[ContentBlock]) -> Vec<ContentPart> {
    let mut parts = Vec::new();
    for block in blocks {
        match block {
            ContentBlock::Text(t) => parts.push(ContentPart::text(t.text.clone())),
            ContentBlock::Image(img) => parts.push(ContentPart::Image {
                media_type: img.mime_type.clone(),
                data: img.data.clone(),
            }),
            ContentBlock::Resource(res) => match &res.resource {
                EmbeddedResourceResource::TextResourceContents(t) => {
                    parts.push(ContentPart::text(format!(
                        "<attached_file uri=\"{}\">\n{}\n</attached_file>",
                        t.uri, t.text
                    )))
                }
                EmbeddedResourceResource::BlobResourceContents(b) => {
                    let mime = b.mime_type.clone().unwrap_or_default();
                    if mime.starts_with("image/") {
                        parts.push(ContentPart::Image {
                            media_type: mime,
                            data: b.blob.clone(),
                        });
                    } else {
                        parts.push(ContentPart::text(format!(
                            "[attached binary file: {}]",
                            b.uri
                        )));
                    }
                }
                _ => {}
            },
            ContentBlock::ResourceLink(link) => parts.push(ContentPart::text(format!(
                "[referenced file: {} ({})]",
                link.name, link.uri
            ))),
            _ => {}
        }
    }
    if parts.is_empty() {
        parts.push(ContentPart::text(""));
    }
    parts
}

fn status(s: EngineStatus) -> ToolCallStatus {
    match s {
        EngineStatus::Completed => ToolCallStatus::Completed,
        EngineStatus::Failed | EngineStatus::Rejected => ToolCallStatus::Failed,
    }
}

pub fn event_updates(event: AgentEvent) -> Vec<SessionUpdate> {
    match event {
        AgentEvent::TextDelta(t) => vec![SessionUpdate::AgentMessageChunk(ContentChunk::new(
            text_block(t),
        ))],
        AgentEvent::ReasoningDelta(t) => vec![SessionUpdate::AgentThoughtChunk(ContentChunk::new(
            text_block(t),
        ))],
        AgentEvent::ToolCallStarted {
            call_id,
            name,
            title,
            kind,
            args,
            locations,
            ..
        } => vec![SessionUpdate::ToolCall(
            ToolCall::new(call_id, title)
                .name(name)
                .kind(tool_kind(kind))
                .status(ToolCallStatus::InProgress)
                .raw_input(args)
                .locations(locations.into_iter().map(ToolCallLocation::new).collect()),
        )],
        AgentEvent::ToolCallProgress { call_id, output } => {
            if output.is_empty() {
                Vec::new()
            } else {
                vec![SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                    call_id,
                    ToolCallUpdateFields::new()
                        .status(ToolCallStatus::InProgress)
                        .content(vec![ToolCallContent::Content(Content::new(text_block(
                            truncate_middle(&output, MAX_UI_OUTPUT_CHARS),
                        )))]),
                ))]
            }
        }
        AgentEvent::ToolCallFinished {
            call_id,
            status: st,
            output,
            diffs,
        } => {
            let mut content: Vec<ToolCallContent> = diffs
                .iter()
                .map(|d| {
                    ToolCallContent::Diff(
                        Diff::new(d.path.clone(), d.new_text.clone()).old_text(d.old_text.clone()),
                    )
                })
                .collect();
            if diffs.is_empty() && !output.is_empty() {
                content.push(ToolCallContent::Content(Content::new(text_block(
                    truncate_middle(&output, MAX_UI_OUTPUT_CHARS),
                ))));
            }
            vec![SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                call_id,
                ToolCallUpdateFields::new()
                    .status(status(st))
                    .content(content)
                    .raw_output(json!({ "output": truncate_middle(&output, MAX_UI_OUTPUT_CHARS) })),
            ))]
        }
        AgentEvent::Plan(items) => vec![SessionUpdate::Plan(Plan::new(
            items
                .into_iter()
                .map(|t| {
                    PlanEntry::new(
                        t.content,
                        PlanEntryPriority::Medium,
                        match t.status {
                            TodoStatus::Pending => PlanEntryStatus::Pending,
                            TodoStatus::InProgress => PlanEntryStatus::InProgress,
                            TodoStatus::Completed => PlanEntryStatus::Completed,
                        },
                    )
                })
                .collect(),
        ))],
        AgentEvent::Usage {
            context_tokens,
            context_window,
            cost_usd,
            ..
        } => {
            if context_tokens == 0 {
                Vec::new()
            } else {
                let mut update = UsageUpdate::new(context_tokens, context_window as u64);
                if let Some(usd) = cost_usd {
                    update = update.cost(Cost::new(usd, "USD"));
                }
                vec![SessionUpdate::UsageUpdate(update)]
            }
        }
        AgentEvent::Notice(text) => vec![SessionUpdate::Notice(Notice::new(
            NoticeSeverity::Info,
            text,
        ))],
    }
}

/// Rebuild UI updates from a stored transcript (for `session/load`), including
/// message IDs and `Before` user-message cursors so clients can fork at any turn.
pub fn replay(session: &Session) -> Vec<SessionUpdate> {
    let mut out = Vec::new();
    for (msg_id, message) in session.branch_messages() {
        match message {
            Message::User { content } => {
                if content.iter().all(|p| {
                    matches!(p, ContentPart::Text { text } if crate::agent::citations::is_verification_prompt(text))
                }) {
                    continue;
                }
                for part in content {
                    let block = match part {
                        ContentPart::Text { text } => text_block(text),
                        ContentPart::Image { media_type, data } => ContentBlock::Image(
                            agent_client_protocol::v1::schema::ImageContent::new(data, media_type),
                        ),
                    };
                    out.push(SessionUpdate::UserMessageChunk(
                        ContentChunk::new(block).message_id(MessageId::new(msg_id.clone())),
                    ));
                }
                out.push(SessionUpdate::CursorUpdate(
                    CursorUpdate::new(msg_id.clone())
                        .anchor(CursorAnchor::UserMessage(CursorMessageAnchor::new(
                            msg_id,
                            CursorAnchorPosition::Before,
                        )))
                        .capabilities(
                            CursorCapabilities::new().fork(CursorForkCapabilities::new()),
                        ),
                ));
            }
            Message::Assistant {
                text,
                reasoning,
                tool_calls,
            } => {
                if let Some(r) = reasoning.filter(|r| !r.text.is_empty()) {
                    out.push(SessionUpdate::AgentThoughtChunk(
                        ContentChunk::new(text_block(r.text))
                            .message_id(MessageId::new(msg_id.clone())),
                    ));
                }
                if !text.is_empty() {
                    out.push(SessionUpdate::AgentMessageChunk(
                        ContentChunk::new(text_block(text)).message_id(MessageId::new(msg_id)),
                    ));
                }
                for call in tool_calls {
                    let args = call.parsed_arguments();
                    out.push(SessionUpdate::ToolCall(
                        ToolCall::new(call.id.clone(), call.name.clone())
                            .name(call.name.clone())
                            .status(ToolCallStatus::InProgress)
                            .raw_input(args),
                    ));
                }
            }
            Message::ToolResult {
                call_id,
                content,
                is_error,
                ..
            } => out.push(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                call_id,
                ToolCallUpdateFields::new()
                    .status(if is_error {
                        ToolCallStatus::Failed
                    } else {
                        ToolCallStatus::Completed
                    })
                    .content(vec![ToolCallContent::Content(Content::new(text_block(
                        truncate_middle(&content, MAX_UI_OUTPUT_CHARS),
                    )))]),
            ))),
        }
    }
    out
}
