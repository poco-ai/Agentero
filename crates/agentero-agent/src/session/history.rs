//! ACP session list / load and history ReplayBuilder.

use crate::acp::client::{
    close_acp_session_best_effort, timed_acp_load_session, timed_acp_request,
};
use crate::acp::updates::{detect_subagent_meta, text_from_content_block, ToolUpdateState};
use crate::models::{
    AcpHistoryLine, AcpHistoryPart, AcpHistoryTool, AcpListSessionsResult, AcpLoadSessionResult,
    AcpSessionInfo, AgentDescriptor, AgentPlanEntry,
};
use crate::prompt::envelope::acp_system_prompt;
use crate::registry::templates::agent_policy;
use crate::remote_host::RemoteAgentLaunch;
use crate::session::query::{AgentQueryPool, QueryConnection};
use agentero_core::error::AppError;

#[path = "dsh_history.rs"]
mod dsh_history;

use agent_client_protocol::v1::schema::{
    CursorAnchor, CursorAnchorPosition, CursorId, DeleteSessionRequest, ForkSessionRequest,
    ListSessionsRequest, LoadSessionRequest, SessionId, SessionUpdate,
};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Caps for `session/list` cursor walking.
pub const LIST_SESSIONS_BUDGET: std::time::Duration = std::time::Duration::from_secs(5);
pub const LIST_SESSIONS_MAX_PAGES: usize = 200;
pub const LIST_SESSIONS_MAX: usize = 500;

/// Stop paging `session/list`. An empty page is *not* a stop condition: codex-acp
/// pages over a global time window and filters by cwd inside each page, so pages
/// for one vault are often empty while more sessions remain behind the cursor.
pub fn list_sessions_page_done(
    next: Option<&str>,
    prev: Option<&str>,
    collected: usize,
    pages: usize,
    elapsed: std::time::Duration,
) -> bool {
    match next {
        None => true,
        // Agent stopped advancing; keep walking and we would loop forever.
        Some(next) => {
            next == prev.unwrap_or_default()
                || collected >= LIST_SESSIONS_MAX
                || pages >= LIST_SESSIONS_MAX_PAGES
                || elapsed >= LIST_SESSIONS_BUDGET
        }
    }
}

/// List sessions from an ACP agent via `session/list`.
///
/// Reuses the pooled query connection ([`AgentQueryPool`]) instead of spawning
/// a fresh agent process per call. Returns `supported: false` when the agent
/// does not advertise `session/list`. `cwd` is resolved by the service
/// boundary.
pub async fn list_acp_sessions(
    queries: &Arc<AgentQueryPool>,
    desc: &AgentDescriptor,
    cwd: PathBuf,
    cursor: Option<String>,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
) -> Result<AcpListSessionsResult, AppError> {
    list_visible_sessions(queries, desc, cwd, cursor, remote, |_, _| false).await
}

// A page of background translations must not consume the visible-session
// limit and crowd out earlier chats.
pub(crate) async fn list_visible_sessions(
    queries: &Arc<AgentQueryPool>,
    desc: &AgentDescriptor,
    cwd: PathBuf,
    cursor: Option<String>,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
    hidden: impl Fn(&str, &std::path::Path) -> bool,
) -> Result<AcpListSessionsResult, AppError> {
    let conn = queries.acquire(desc, cwd.clone(), remote).await?;
    if !conn.caps.list {
        return Ok(AcpListSessionsResult {
            sessions: vec![],
            next_cursor: None,
            supported: false,
        });
    }

    let started = std::time::Instant::now();
    let mut sessions: Vec<AcpSessionInfo> = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = cursor;
    let mut pages = 0usize;

    loop {
        let mut req = ListSessionsRequest::new().cwd(cwd.clone());
        if let Some(ref c) = cursor {
            req = req.cursor(c.clone());
        }
        conn.touch();
        let resp = timed_acp_request(
            "session/list",
            conn.connection.send_request(req).block_task(),
        )
        .await
        .map_err(|e| AppError::domain("acp", format!("acp: list sessions: {e}")))?;
        pages += 1;

        for s in resp.sessions {
            // Some ACP agents (e.g. codex-acp) return sessions whose cwd is a
            // parent or sibling of the requested vault. Filter to the requested
            // cwd and its subdirectories so history only shows this vault.
            let session_cwd = PathBuf::from(s.cwd.to_string_lossy().as_ref());
            if session_cwd != cwd && !session_cwd.starts_with(&cwd) {
                continue;
            }
            let session_id = s.session_id.to_string();
            if hidden(&session_id, &session_cwd) || !seen.insert(session_id.clone()) {
                continue;
            }
            let parent_session_id = s.meta.as_ref().and_then(|meta| {
                [
                    "parentSessionId",
                    "parent_session_id",
                    "parentID",
                    "parentId",
                    "parentSession",
                ]
                .iter()
                .find_map(|key| {
                    meta.get(*key)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
            });
            sessions.push(AcpSessionInfo {
                session_id,
                cwd: s.cwd.to_string_lossy().to_string(),
                title: s.title,
                updated_at: s.updated_at,
                parent_session_id,
            });
        }

        let next = resp.next_cursor;
        let stalled = next.is_some() && next.as_deref() == cursor.as_deref();
        if list_sessions_page_done(
            next.as_deref(),
            cursor.as_deref(),
            sessions.len(),
            pages,
            started.elapsed(),
        ) {
            // Never hand back a cursor that did not advance.
            cursor = if stalled { None } else { next };
            break;
        }
        cursor = next;
    }

    Ok(AcpListSessionsResult {
        sessions,
        next_cursor: cursor,
        supported: true,
    })
}

fn build_fork_session_request(
    session_id: &str,
    cwd: PathBuf,
    supports_system_prompt: bool,
    static_system_prompt: Option<&str>,
) -> ForkSessionRequest {
    let mut request = ForkSessionRequest::new(SessionId::new(session_id), cwd);
    if supports_system_prompt {
        if let Some(sp) = acp_system_prompt(static_system_prompt) {
            request = request.system_prompt(sp);
        }
    }
    request
}

/// Fork an ACP session via `session/fork` when advertised by the agent.
///
/// Returns `Ok(Some(new_session_id))` when the agent supports and completes
/// native forking, or `Ok(None)` when `sessionCapabilities.fork` is not
/// advertised (allowing the caller to fall back to context-seeded fork).
pub async fn fork_acp_session(
    queries: &Arc<AgentQueryPool>,
    desc: &AgentDescriptor,
    session_id: &str,
    cwd: PathBuf,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
    before_user: Option<Vec<String>>,
    static_system_prompt: Option<&str>,
) -> Result<Option<String>, AppError> {
    if session_id.trim().is_empty() {
        return Ok(None);
    }
    let conn = queries.acquire(desc, cwd.clone(), remote).await?;
    if !conn.caps.fork {
        return Ok(None);
    }
    conn.touch();
    let mut request = build_fork_session_request(
        session_id,
        cwd.clone(),
        conn.caps.system_prompt,
        static_system_prompt,
    );
    if let Some(prefix) = before_user {
        // Only send a forkable cursor announced for this exact prefix on the
        // same connection. An absent boundary must never become a full fork.
        if !conn.caps.read || prefix.is_empty() {
            return Ok(None);
        }
        let replay = read_history(&conn, &desc.id, session_id, cwd).await?;
        let Some(cursor) = replay.before_user(&prefix) else {
            return Ok(None);
        };
        request = request.cursor_id(cursor);
    }
    let resp = timed_acp_request(
        "session/fork",
        conn.connection.send_request(request).block_task(),
    )
    .await
    .map_err(|e| AppError::domain("acp", format!("acp: fork session: {e}")))?;
    let forked_id = resp.session_id;
    let forked_id_str = forked_id.to_string();
    // Release the newly forked session on the read-only query connection so
    // the turn connection that subsequently resumes it does not collide with
    // exclusive session locks (e.g. Codex's `thread_active_writer`).
    if !conn.is_stopped() && !conn.has_active_load_for(&forked_id_str) {
        close_acp_session_best_effort(&conn.connection, &desc.id, &forked_id, conn.caps.close)
            .await;
    }
    Ok(Some(forked_id_str))
}

/// Delete one session via ACP `session/delete`.
///
/// `Ok(true)` means the agent accepted the delete. `Ok(false)` means it did
/// not advertise `sessionCapabilities.delete` — the caller still hides the id
/// locally. Errors are RPC failures after the capability was advertised.
pub async fn delete_acp_session(
    queries: &Arc<AgentQueryPool>,
    desc: &AgentDescriptor,
    session_id: &str,
    cwd: PathBuf,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
) -> Result<bool, AppError> {
    if session_id.trim().is_empty() {
        return Ok(false);
    }
    let conn = queries.acquire(desc, cwd, remote).await?;
    if !conn.caps.delete {
        return Ok(false);
    }
    conn.touch();
    timed_acp_request(
        "session/delete",
        conn.connection
            .send_request(DeleteSessionRequest::new(SessionId::new(session_id)))
            .block_task(),
    )
    .await
    .map(|_| true)
    .map_err(|e| AppError::domain("acp", format!("acp: delete session: {e}")))
}

/// Fold history from `_session/read` or the standard `session/load` fallback.
/// The agent replays history as SessionNotification events which we accumulate.
/// `messageId` boundaries split consecutive same-kind chunks into separate parts.
#[derive(Default, Clone)]
pub(crate) struct ReplayBuilder {
    lines: Vec<ReplayLine>,
    title: Option<String>,
    tools: ToolUpdateState,
    fork_cursors: std::collections::HashMap<String, CursorId>,
}

#[derive(Clone)]
struct ReplayLine {
    is_user: bool,
    parts: Vec<AcpHistoryPart>,
    // Latest snapshot per source, ordered by arrival. Only the winner is exported.
    plan_snapshots: Vec<(Option<String>, Vec<AgentPlanEntry>)>,
    trailing_msg_id: Option<String>,
}

impl ReplayLine {
    fn agent() -> Self {
        Self {
            is_user: false,
            parts: Vec::new(),
            plan_snapshots: Vec::new(),
            trailing_msg_id: None,
        }
    }
}

fn msg_id_changed(prev: &Option<String>, next: &Option<String>) -> bool {
    matches!((prev, next), (Some(a), Some(b)) if a != b)
}

/// Claude Code splices synthetic assistant messages into transcripts when a
/// turn ends without a reply (e.g. an interrupted turn), and adapters like
/// `claude-agent-acp` replay them verbatim on `session/load`. They are not
/// real answers, so drop them instead of showing them as the agent's reply
/// (#411).
fn is_synthetic_replay_placeholder(text: &str) -> bool {
    matches!(
        text.trim(),
        "No response requested."
            | "[Request interrupted by user]"
            | "[Request interrupted by user for tool use]"
    )
}

pub(crate) fn chunk_msg_id(
    chunk: &agent_client_protocol::v1::schema::ContentChunk,
) -> Option<String> {
    chunk.message_id.as_ref().map(|m| m.0.to_string())
}

impl ReplayBuilder {
    fn before_user(&self, prefix: &[String]) -> Option<CursorId> {
        let mut users = self.lines.iter().filter(|line| line.is_user);
        let mut target = None;
        for expected in prefix {
            let line = users.next()?;
            let [AcpHistoryPart::Text { text }] = line.parts.as_slice() else {
                return None;
            };
            if text != expected {
                return None;
            }
            target = line.trailing_msg_id.as_ref();
        }
        self.fork_cursors.get(target?).cloned()
    }

    fn push_user_chunk(&mut self, text: String, msg_id: Option<String>) {
        let start_new = match self.lines.last() {
            Some(l) if l.is_user => msg_id_changed(&l.trailing_msg_id, &msg_id),
            _ => true,
        };
        if start_new {
            self.lines.push(ReplayLine {
                is_user: true,
                parts: vec![AcpHistoryPart::Text { text }],
                plan_snapshots: Vec::new(),
                trailing_msg_id: msg_id,
            });
            return;
        }
        let line = self.lines.last_mut().expect("checked non-empty");
        if let Some(AcpHistoryPart::Text { text: t }) = line.parts.last_mut() {
            t.push_str(&text);
        } else {
            line.parts.push(AcpHistoryPart::Text { text });
        }
        if msg_id.is_some() {
            line.trailing_msg_id = msg_id;
        }
    }

    fn current_agent_line(&mut self) -> &mut ReplayLine {
        if !matches!(self.lines.last(), Some(l) if !l.is_user) {
            self.lines.push(ReplayLine::agent());
        }
        self.lines.last_mut().expect("checked non-empty")
    }

    fn push_agent_chunk(&mut self, reasoning: bool, text: String, msg_id: Option<String>) {
        let line = self.current_agent_line();
        let same_kind_tail = match line.parts.last() {
            Some(AcpHistoryPart::Reasoning { .. }) => reasoning,
            Some(AcpHistoryPart::Text { .. }) => !reasoning,
            _ => false,
        };
        if same_kind_tail && !msg_id_changed(&line.trailing_msg_id, &msg_id) {
            if let Some(AcpHistoryPart::Reasoning { text: t } | AcpHistoryPart::Text { text: t }) =
                line.parts.last_mut()
            {
                t.push_str(&text);
            }
        } else if reasoning {
            line.parts.push(AcpHistoryPart::Reasoning { text });
        } else {
            line.parts.push(AcpHistoryPart::Text { text });
        }
        if msg_id.is_some() {
            line.trailing_msg_id = msg_id;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_tool(
        &mut self,
        id: String,
        title: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        input: Option<serde_json::Value>,
        output: Option<serde_json::Value>,
    ) {
        self.apply_tool_with_meta(&id, title, kind, status, input, output, None);
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_tool_with_meta(
        &mut self,
        id: &str,
        title: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        input: Option<serde_json::Value>,
        output: Option<serde_json::Value>,
        subagent: Option<crate::models::AgentSubagentMeta>,
    ) -> usize {
        for (index, line) in self.lines.iter_mut().enumerate().rev() {
            for part in line.parts.iter_mut().rev() {
                if let AcpHistoryPart::Tool { tool } = part {
                    if tool.id == id {
                        if let Some(t) = title {
                            tool.title = t;
                        }
                        if let Some(k) = kind {
                            tool.kind = k;
                        }
                        if let Some(s) = status {
                            tool.status = s;
                        }
                        if input.is_some() {
                            tool.input = input;
                        }
                        if output.is_some() {
                            tool.output = output;
                        }
                        if let Some(detected) = subagent.or_else(|| {
                            detect_subagent_meta(
                                Some(tool.title.as_str()),
                                Some(tool.kind.as_str()),
                                tool.input.as_ref(),
                                tool.output.as_ref(),
                                None,
                            )
                        }) {
                            tool.subagent = Some(detected);
                        }
                        return index;
                    }
                }
            }
        }
        let title_resolved = title.unwrap_or_default();
        let kind_resolved = kind.unwrap_or_else(|| "other".to_string());
        let subagent = subagent.or_else(|| {
            detect_subagent_meta(
                Some(title_resolved.as_str()),
                Some(kind_resolved.as_str()),
                input.as_ref(),
                output.as_ref(),
                None,
            )
        });
        self.current_agent_line().parts.push(AcpHistoryPart::Tool {
            tool: Box::new(AcpHistoryTool {
                id: id.to_owned(),
                title: title_resolved,
                kind: kind_resolved,
                status: status.unwrap_or_else(|| "pending".to_string()),
                input,
                output,
                subagent,
            }),
        });
        self.lines.len() - 1
    }

    fn apply_plan(&mut self, entries: Vec<AgentPlanEntry>, tool: Option<(&str, usize)>) {
        let (source, line) = match tool {
            Some((id, index)) => (Some(id), &mut self.lines[index]),
            None => (None, self.current_agent_line()),
        };
        line.plan_snapshots
            .retain(|(id, _)| id.as_deref() != source);
        if !entries.is_empty() {
            line.plan_snapshots
                .push((source.map(str::to_owned), entries));
        }
        let slot = line
            .parts
            .iter()
            .position(|part| matches!(part, AcpHistoryPart::Plan { .. }));
        match (slot, line.plan_snapshots.last()) {
            (Some(index), Some((_, entries))) => {
                line.parts[index] = AcpHistoryPart::Plan {
                    entries: entries.clone(),
                };
            }
            (None, Some((_, entries))) => {
                line.parts.push(AcpHistoryPart::Plan {
                    entries: entries.clone(),
                });
            }
            (Some(index), None) => {
                line.parts.remove(index);
            }
            (None, None) => {}
        }
    }

    fn finish(self) -> (Vec<AcpHistoryLine>, Option<String>) {
        let mut out = Vec::new();
        for mut line in self.lines {
            if !line.is_user {
                line.parts.retain(|part| {
                    !matches!(part, AcpHistoryPart::Text { text } if is_synthetic_replay_placeholder(text))
                });
            }
            let text: String = line
                .parts
                .iter()
                .filter_map(|p| match p {
                    AcpHistoryPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            let reasoning = line
                .parts
                .iter()
                .filter_map(|p| match p {
                    AcpHistoryPart::Reasoning { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            let has_rich_parts = line
                .parts
                .iter()
                .any(|p| matches!(p, AcpHistoryPart::Tool { .. } | AcpHistoryPart::Plan { .. }));
            if text.trim().is_empty() && reasoning.trim().is_empty() && !has_rich_parts {
                continue;
            }
            let id = format!("line-{}", out.len() + 1);
            if line.is_user {
                out.push(AcpHistoryLine {
                    artifacts: Vec::new(),
                    changed_files: Vec::new(),
                    id,
                    kind: "user".to_string(),
                    text,
                    reasoning: None,
                    parts: Vec::new(),
                    sources: Vec::new(),
                });
            } else {
                out.push(AcpHistoryLine {
                    artifacts: Vec::new(),
                    changed_files: Vec::new(),
                    id,
                    kind: "agent".to_string(),
                    sources: Vec::new(),
                    text,
                    reasoning: (!reasoning.is_empty()).then_some(reasoning),
                    parts: line.parts,
                });
            }
        }
        (out, self.title)
    }
}

/// Load a session using the cwd resolved by `agent_spawn_cwd` at the service boundary.
///
/// Reuses the pooled query connection ([`AgentQueryPool`]); its notification
/// handler routes replay chunks by session id into the collector registered
/// here, so an already-initialized agent process can answer immediately.
pub async fn load_acp_session(
    queries: &Arc<AgentQueryPool>,
    desc: &AgentDescriptor,
    session_id: String,
    cwd: PathBuf,
    remote: Option<&Arc<dyn RemoteAgentLaunch>>,
) -> Result<AcpLoadSessionResult, AppError> {
    let dsh_home = if remote.is_none() && agent_policy(&desc.template).local_durable_history {
        Some(crate::registry::templates::dsh_home(
            &crate::env::effective_local_agent_env(desc),
            &cwd,
        ))
    } else {
        None
    };

    let conn = queries.acquire(desc, cwd.clone(), remote).await?;
    if !conn.caps.load && !conn.caps.read {
        // resume restores model context, but does not replay a transcript.
        // Dsh currently only implements resume; recover its local durable log.
        if let Some(home) = dsh_home {
            let home =
                home.map_err(|e| AppError::domain("acp", format!("acp: load session: {e}")))?;
            let sid = session_id.clone();
            return tokio::task::spawn_blocking(move || dsh_history::load(&home, &sid, &cwd))
                .await
                .map_err(|e| AppError::domain("acp", format!("acp: load session: {e}")))?
                .map_err(|e| AppError::domain("acp", format!("acp: load session: {e}")));
        }
        return Err(AppError::domain(
            "acp",
            "acp: load session: This agent does not support history replay (session/load)",
        ));
    }

    let (lines, title) = read_history(&conn, &desc.id, &session_id, cwd)
        .await?
        .finish();
    Ok(AcpLoadSessionResult {
        session_id,
        title,
        lines,
    })
}

async fn read_history(
    conn: &QueryConnection,
    agent_id: &str,
    session_id: &str,
    cwd: PathBuf,
) -> Result<ReplayBuilder, AppError> {
    let mut cache = conn.history.lock().await;
    if conn.caps.read {
        let mut previous = cache.take().filter(|(id, _, _)| id == session_id);
        loop {
            let (from, seed) = match previous.take() {
                Some((_, cursor, state)) => (
                    serde_json::json!({"type":"cursor","cursorId":cursor}),
                    state,
                ),
                None => (
                    serde_json::json!({"type":"start"}),
                    ReplayBuilder::default(),
                ),
            };
            let request = agent_client_protocol::UntypedMessage::new(
                "_session/read",
                serde_json::json!({"sessionId":session_id,"cwd":cwd,"replayFrom":from}),
            )
            .map_err(|e| AppError::domain("acp", e.to_string()))?;
            let replay = Arc::new(Mutex::new(seed));
            let registration = conn.register_load(session_id, replay.clone());
            conn.touch();
            let result = timed_acp_request(
                "_session/read",
                conn.connection.send_request(request).block_task(),
            )
            .await;
            drop(registration);
            match result {
                Ok(response) => {
                    let snapshot =
                        std::mem::take(&mut *replay.lock().unwrap_or_else(|e| e.into_inner()));
                    if let Some(cursor) = response
                        .get("cursorId")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        *cache = Some((session_id.to_owned(), cursor.to_owned(), snapshot.clone()));
                    }
                    return Ok(snapshot);
                }
                // Never append a retry to a partially delivered transcript.
                Err(_) if from["type"] == "cursor" => continue,
                Err(_) if conn.caps.load => break,
                Err(e) => return Err(AppError::domain("acp", format!("acp: read session: {e}"))),
            }
        }
    }

    let replay = Arc::new(Mutex::new(ReplayBuilder::default()));
    let registration = conn.register_load(session_id, replay.clone());
    conn.touch();
    let result = timed_acp_load_session(
        agent_id,
        session_id,
        conn.connection
            .send_request(
                LoadSessionRequest::new(SessionId::new(session_id), cwd).mcp_servers(vec![]),
            )
            .block_task(),
    )
    .await;
    let idle = registration.finish();
    result.map_err(|e| AppError::domain("acp", format!("acp: load session: {e}")))?;
    if idle && !conn.is_stopped() {
        close_acp_session_best_effort(
            &conn.connection,
            agent_id,
            &SessionId::new(session_id),
            conn.caps.close,
        )
        .await;
    }
    let snapshot = std::mem::take(&mut *replay.lock().unwrap_or_else(|e| e.into_inner()));
    Ok(snapshot)
}

/// Fold one replayed ACP update into the transcript builder.
pub(crate) fn apply_replay_update(builder: &mut ReplayBuilder, update: &SessionUpdate) {
    match update {
        SessionUpdate::CursorUpdate(cursor) => {
            use agent_client_protocol::schema::MaybeUndefined;
            if matches!(&cursor.capabilities, MaybeUndefined::Null)
                || matches!(&cursor.capabilities, MaybeUndefined::Value(c) if c.fork.is_none())
            {
                builder.fork_cursors.retain(|_, id| id != &cursor.cursor_id);
            } else if let Some(CursorAnchor::UserMessage(anchor)) = &cursor.anchor {
                if matches!(anchor.position, CursorAnchorPosition::Before)
                    && matches!(&cursor.capabilities, MaybeUndefined::Value(c) if c.fork.is_some())
                {
                    builder
                        .fork_cursors
                        .insert(anchor.message_id.0.to_string(), cursor.cursor_id.clone());
                }
            }
        }
        SessionUpdate::UserMessageChunk(chunk) => {
            if let Some(text) = text_from_content_block(&chunk.content) {
                builder.push_user_chunk(text, chunk_msg_id(chunk));
            }
        }
        SessionUpdate::AgentMessageChunk(chunk) => {
            if let Some(text) = text_from_content_block(&chunk.content) {
                builder.push_agent_chunk(false, text, chunk_msg_id(chunk));
            }
        }
        SessionUpdate::AgentThoughtChunk(chunk) => {
            if let Some(text) = text_from_content_block(&chunk.content) {
                builder.push_agent_chunk(true, text, chunk_msg_id(chunk));
            }
        }
        SessionUpdate::ToolCall(_) | SessionUpdate::ToolCallUpdate(_) => {
            if let Some((tool, plan)) = builder.tools.tool_event("", update) {
                let id = tool.tool_call_id;
                let line = builder.apply_tool_with_meta(
                    &id,
                    tool.title,
                    tool.kind,
                    tool.status,
                    tool.input,
                    tool.output,
                    tool.subagent,
                );
                if let Some(entries) = plan {
                    builder.apply_plan(entries, Some((&id, line)));
                }
            }
        }
        SessionUpdate::Plan(_)
        | SessionUpdate::PlanUpdate(_)
        | SessionUpdate::PlanRemoved(_)
        | SessionUpdate::SubagentUpdate(_) => {
            if let Some(entries) = builder.tools.observe(update) {
                builder.apply_plan(entries, None);
            }
        }
        SessionUpdate::SessionInfoUpdate(info) => {
            if let agent_client_protocol::schema::MaybeUndefined::Value(t) = &info.title {
                builder.title = Some(t.clone());
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod replay_builder_tests {
    use super::ReplayBuilder;
    use crate::models::{AcpHistoryPart, AgentPlanEntry};

    fn plan(content: &str, status: &str) -> AgentPlanEntry {
        AgentPlanEntry {
            content: content.to_string(),
            status: status.to_string(),
            priority: "medium".to_string(),
        }
    }

    fn id(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    #[tokio::test(start_paused = true)]
    async fn load_response_waits_for_all_replay_notification_handlers() {
        use agent_client_protocol::v1::schema::{
            ContentChunk, LoadSessionRequest, LoadSessionResponse, SessionNotification,
            SessionUpdate,
        };
        use agent_client_protocol::{Agent, Client};
        use std::sync::{Arc, Mutex};

        let replay = Arc::new(Mutex::new(ReplayBuilder::default()));
        let notifications = replay.clone();
        let agent = Agent.v1().on_receive_request(
            async |request: LoadSessionRequest, responder, connection| {
                for text in ["first", "second"] {
                    connection.send_notification(SessionNotification::new(
                        request.session_id.clone(),
                        SessionUpdate::AgentMessageChunk(ContentChunk::new(text.into())),
                    ))?;
                }
                responder.respond(LoadSessionResponse::new())?;
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        );
        Client
            .v1()
            .on_receive_notification(
                async move |notification: SessionNotification, _connection| {
                    // Even asynchronously handled replay must finish before the
                    // subsequent response resolves the load request.
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    if let SessionUpdate::AgentMessageChunk(chunk) = notification.update {
                        let text = super::text_from_content_block(&chunk.content).unwrap();
                        notifications
                            .lock()
                            .unwrap()
                            .push_agent_chunk(false, text, None);
                    }
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .connect_with(agent, async |connection| {
                connection
                    .send_request(LoadSessionRequest::new("history", "/vault"))
                    .block_task()
                    .await?;
                let (lines, _) = std::mem::take(&mut *replay.lock().unwrap()).finish();
                assert_eq!(lines.len(), 1);
                assert_eq!(lines[0].text, "firstsecond");
                Ok(())
            })
            .await
            .unwrap();
    }

    #[test]
    fn keeps_user_turns_and_alternates_speakers() {
        let mut b = ReplayBuilder::default();
        b.push_user_chunk("first question".into(), id("u1"));
        b.push_agent_chunk(false, "first answer".into(), id("m1"));
        b.push_user_chunk("second question".into(), id("u2"));
        b.push_agent_chunk(false, "second answer".into(), id("m2"));

        let (lines, _) = b.finish();
        let shape: Vec<(&str, &str)> = lines
            .iter()
            .map(|l| (l.kind.as_str(), l.text.as_str()))
            .collect();
        assert_eq!(
            shape,
            vec![
                ("user", "first question"),
                ("agent", "first answer"),
                ("user", "second question"),
                ("agent", "second answer"),
            ]
        );
    }

    #[test]
    fn merges_chunks_sharing_a_message_id() {
        let mut b = ReplayBuilder::default();
        b.push_agent_chunk(false, "he".into(), id("m1"));
        b.push_agent_chunk(false, "llo".into(), id("m1"));

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "hello");
        assert_eq!(lines[0].parts.len(), 1);
    }

    #[test]
    fn a_new_message_id_starts_a_new_part() {
        let mut b = ReplayBuilder::default();
        b.push_agent_chunk(false, "a".into(), id("m1"));
        b.push_agent_chunk(false, "b".into(), id("m2"));

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].parts.len(), 2);
        assert_eq!(lines[0].text, "ab");
    }

    #[test]
    fn preserves_interleaved_reasoning_and_answer_order() {
        let mut b = ReplayBuilder::default();
        b.push_agent_chunk(true, "think".into(), id("r1"));
        b.push_agent_chunk(false, "answer".into(), id("m1"));
        b.push_agent_chunk(true, "rethink".into(), id("r2"));

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        let kinds: Vec<&str> = lines[0]
            .parts
            .iter()
            .map(|p| match p {
                AcpHistoryPart::Reasoning { .. } => "reasoning",
                AcpHistoryPart::Text { .. } => "text",
                AcpHistoryPart::Tool { .. } => "tool",
                AcpHistoryPart::Plan { .. } => "plan",
            })
            .collect();
        assert_eq!(kinds, vec!["reasoning", "text", "reasoning"]);
        assert_eq!(lines[0].reasoning.as_deref(), Some("think\n\nrethink"));
    }

    #[test]
    fn agent_turns_no_longer_extract_sources_from_replayed_text() {
        let mut b = ReplayBuilder::default();
        b.push_agent_chunk(
            false,
            "Answer.\n\n## Sources\n- papers/a/NOTES.md\n".into(),
            id("m1"),
        );

        let (lines, _) = b.finish();
        assert!(lines[0].sources.is_empty());
    }

    #[test]
    fn tool_updates_patch_the_existing_part_by_id() {
        let mut b = ReplayBuilder::default();
        b.apply_tool(
            "t1".into(),
            Some("Read file".into()),
            Some("read".into()),
            Some("pending".into()),
            None,
            None,
        );
        b.apply_tool(
            "t1".into(),
            None,
            None,
            Some("completed".into()),
            None,
            None,
        );

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].parts.len(), 1);
        let AcpHistoryPart::Tool { tool } = &lines[0].parts[0] else {
            panic!("expected a tool part");
        };
        assert_eq!(tool.title, "Read file");
        assert_eq!(tool.status, "completed");
    }

    #[test]
    fn plan_snapshots_replace_the_single_plan_part() {
        let mut b = ReplayBuilder::default();
        b.apply_plan(vec![plan("step one", "pending")], None);
        b.apply_plan(
            vec![plan("step one", "completed"), plan("step two", "pending")],
            None,
        );

        let (lines, _) = b.finish();
        assert_eq!(lines[0].parts.len(), 1);
        let AcpHistoryPart::Plan { entries } = &lines[0].parts[0] else {
            panic!("expected a plan part");
        };
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].status, "completed");
    }

    #[test]
    fn drops_turns_without_any_content() {
        let mut b = ReplayBuilder::default();
        b.push_user_chunk("   ".into(), id("u1"));
        b.push_agent_chunk(false, "  ".into(), id("m1"));

        let (lines, _) = b.finish();
        assert!(lines.is_empty());
    }

    #[test]
    fn a_tool_only_turn_survives_the_empty_text_filter() {
        let mut b = ReplayBuilder::default();
        b.apply_tool("t1".into(), None, None, None, None, None);

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].text.is_empty());
        assert_eq!(lines[0].parts.len(), 1);
    }

    #[test]
    fn drops_synthetic_placeholder_agent_turns() {
        let mut b = ReplayBuilder::default();
        b.push_user_chunk("question".into(), id("u1"));
        b.push_agent_chunk(false, "No response requested.".into(), id("m1"));

        let (lines, _) = b.finish();
        let shape: Vec<(&str, &str)> = lines
            .iter()
            .map(|l| (l.kind.as_str(), l.text.as_str()))
            .collect();
        assert_eq!(shape, vec![("user", "question")]);
    }

    #[test]
    fn keeps_real_parts_in_turns_mixed_with_a_placeholder() {
        let mut b = ReplayBuilder::default();
        b.push_agent_chunk(true, "thinking".into(), id("r1"));
        b.apply_tool(
            "t1".into(),
            Some("Read file".into()),
            None,
            None,
            None,
            None,
        );
        b.push_agent_chunk(false, "No response requested.".into(), id("m1"));

        let (lines, _) = b.finish();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].parts.len(), 2);
        assert!(matches!(
            lines[0].parts[0],
            AcpHistoryPart::Reasoning { .. }
        ));
        assert!(matches!(lines[0].parts[1], AcpHistoryPart::Tool { .. }));
        assert!(lines[0].text.is_empty());
    }

    #[test]
    fn fork_session_request_attaches_append_system_prompt_only_when_supported() {
        use agent_client_protocol::v1::schema::{ContentBlock, SystemPromptMode};
        use std::path::PathBuf;

        let supported = super::build_fork_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            true,
            Some("Static vault instructions"),
        );
        let sp = supported
            .system_prompt
            .expect("system_prompt should be set when advertised");
        assert_eq!(sp.mode, SystemPromptMode::Append);
        assert_eq!(
            sp.content,
            vec![ContentBlock::from("Static vault instructions")]
        );
        assert!(sp.meta.is_none());

        let unsupported = super::build_fork_session_request(
            "sess-1",
            PathBuf::from("/vault"),
            false,
            Some("Static vault instructions"),
        );
        assert!(unsupported.system_prompt.is_none());
    }
}
