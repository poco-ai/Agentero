//! The agent turn loop.
//!
//! One turn: append the user prompt, then repeat { compact if needed → call
//! the model (streaming, with retries) → run requested tools (approval
//! policy, concurrent read-only batches) → append results } until the model
//! stops calling tools, the user cancels, or the step budget runs out.
//! Every tool call always receives a result so transcripts stay valid for
//! every provider.

pub mod citations;
pub mod commands;
pub mod events;
pub mod guard;
pub mod permission;

pub use events::{AgentEvent, EventSink, ToolCallStatus};
pub use permission::{
    ApprovalMode, PermissionBroker, PermissionDecision, PermissionPolicy, PermissionRequest,
    StaticBroker, Verdict,
};

use crate::error::{AgentError, Result};
use crate::llm::assemble::Assembler;
use crate::llm::retry::{with_retry, RetryPolicy};
use crate::llm::{
    ContentPart, Message, ModelClient, ModelRequest, ReasoningEffort, StopReason, StreamEvent,
    ToolCall, Usage,
};
use crate::prompt::{build_ephemeral_reminder, build_system_prompt, PromptContext};
use crate::session::{compaction, Session};
use crate::tools::deferred::{
    SharedToolCatalog, ToolInvokeTool, ToolSearchTool, DEFERRED_TOOL_THRESHOLD,
};
use crate::tools::{Tool, ToolContext, ToolEffect, ToolOutput, ToolRegistry};
use futures_util::StreamExt;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, RwLock};
use tokio_util::sync::CancellationToken;

/// Shared mid-turn steering queue between the host adapter (e.g. ACP
/// `_session/steering`) and a running [`Agent::run_turn`].
#[derive(Debug, Default)]
pub struct SteeringQueue {
    active: bool,
    pending: VecDeque<Vec<ContentPart>>,
}

impl SteeringQueue {
    /// Push a steering prompt if a turn is currently active. Returns `true`
    /// when injected into the active turn, or `false` when idle.
    pub fn try_inject(&mut self, prompt: Vec<ContentPart>) -> bool {
        if !self.active {
            return false;
        }
        self.pending.push_back(prompt);
        true
    }
}

#[derive(Debug, Clone)]
pub struct AgentConfig {
    /// Model calls per turn before stopping.
    pub max_steps: usize,
    pub auto_compact: bool,
    /// Check `agentero://cite/…` URIs in final replies against session evidence.
    pub verify_citations: bool,
    /// Automatic continuation passes when a text reply hits `MaxTokens`.
    pub max_continuations: usize,
    /// Register the `task` subagent delegation tool when tools are present.
    pub enable_subagents: bool,
    pub reasoning: Option<ReasoningEffort>,
    /// Extra system prompt section supplied by the host.
    pub host_instructions: Option<String>,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            max_steps: 200,
            auto_compact: true,
            verify_citations: true,
            max_continuations: 2,
            enable_subagents: true,
            reasoning: None,
            host_instructions: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnStop {
    EndTurn,
    Cancelled,
    MaxSteps,
    MaxTokens,
    Refusal,
}

#[derive(Debug, Clone, Copy)]
pub struct TurnOutcome {
    pub stop: TurnStop,
    /// Usage of this turn's model calls.
    pub usage: Usage,
    /// Estimated USD cost of this turn when model pricing is known.
    pub cost_usd: Option<f64>,
}

pub struct Agent {
    model: Arc<dyn ModelClient>,
    /// Optional lightweight sibling model for titles, compaction, memory consolidation and explore subagents.
    fast_model: Option<Arc<dyn ModelClient>>,
    /// Optional vision helper model that describes tool images when `model` is text-only.
    vision_model: Option<Arc<dyn ModelClient>>,
    tools: ToolRegistry,
    ctx: ToolContext,
    policy: PermissionPolicy,
    config: AgentConfig,
    total: Usage,
    total_cost_usd: f64,
    has_cost: bool,
    last_context_tokens: u64,
    retry: RetryPolicy,
    steering: Arc<Mutex<SteeringQueue>>,
    subagent_state: Option<Arc<crate::tools::subagent::SubagentState>>,
    /// Byte-frozen session system prompt prefix for KV-cache invariance.
    frozen_system_prompt: Option<String>,
    /// Per-session doom-loop detector.
    doom_loop: guard::DoomLoopDetector,
    /// Live tool catalog backing `tool_search` when deferred loading is active.
    _tool_catalog: Option<SharedToolCatalog>,
}

impl Agent {
    pub fn new(
        model: Arc<dyn ModelClient>,
        mut tools: ToolRegistry,
        ctx: ToolContext,
        mode: ApprovalMode,
        config: AgentConfig,
    ) -> Self {
        let subagent_state =
            if config.enable_subagents && !tools.is_empty() && tools.get("task").is_none() {
                let state = Arc::new(crate::tools::subagent::SubagentState {
                    model: Mutex::new(model.clone()),
                    fast_model: Mutex::new(None),
                    parent_mode: Mutex::new(mode),
                    base_tools: tools.without("task"),
                });
                tools.register(Arc::new(crate::tools::subagent::TaskTool::new(
                    state.clone(),
                )));
                Some(state)
            } else {
                None
            };
        let tool_catalog = if tools.len() > DEFERRED_TOOL_THRESHOLD {
            let catalog: SharedToolCatalog = Arc::new(RwLock::new(tools.clone()));
            if tools.get("tool_search").is_none() {
                tools.register(Arc::new(ToolSearchTool::new(catalog.clone())));
            }
            if tools.get("tool_invoke").is_none() {
                tools.register(Arc::new(ToolInvokeTool));
            }
            if let Ok(mut g) = catalog.write() {
                *g = tools.clone();
            }
            Some(catalog)
        } else {
            None
        };
        let mut agent = Self {
            model,
            fast_model: None,
            vision_model: None,
            tools,
            ctx,
            policy: PermissionPolicy::new(mode),
            config,
            total: Usage::default(),
            total_cost_usd: 0.0,
            has_cost: false,
            last_context_tokens: 0,
            retry: RetryPolicy::default(),
            steering: Arc::default(),
            subagent_state,
            frozen_system_prompt: None,
            doom_loop: guard::DoomLoopDetector::default(),
            _tool_catalog: tool_catalog,
        };
        agent.ctx.unrestricted = mode == ApprovalMode::Bypass;
        agent
    }

    pub fn steering(&self) -> Arc<Mutex<SteeringQueue>> {
        self.steering.clone()
    }

    pub fn with_retry_policy(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }

    pub fn model(&self) -> &Arc<dyn ModelClient> {
        &self.model
    }

    /// Lightweight helper model for background jobs (falls back to primary).
    pub fn fast_model(&self) -> Arc<dyn ModelClient> {
        self.fast_model
            .clone()
            .unwrap_or_else(|| self.model.clone())
    }

    pub fn set_fast_model(&mut self, fast: Option<Arc<dyn ModelClient>>) {
        if let Some(state) = &self.subagent_state {
            if let Ok(mut g) = state.fast_model.lock() {
                *g = fast.clone();
            }
        }
        self.fast_model = fast;
    }

    pub fn vision_model(&self) -> Option<&Arc<dyn ModelClient>> {
        self.vision_model.as_ref()
    }

    pub fn set_vision_model(&mut self, vision: Option<Arc<dyn ModelClient>>) {
        self.vision_model = vision;
    }

    pub fn set_model(&mut self, model: Arc<dyn ModelClient>) {
        if let Some(state) = &self.subagent_state {
            if let Ok(mut g) = state.model.lock() {
                *g = model.clone();
            }
        }
        self.model = model;
        self.last_context_tokens = 0;
    }

    pub fn mode(&self) -> ApprovalMode {
        self.policy.mode
    }

    pub fn set_mode(&mut self, mode: ApprovalMode) {
        if let Some(state) = &self.subagent_state {
            if let Ok(mut g) = state.parent_mode.lock() {
                *g = mode;
            }
        }
        self.policy.mode = mode;
        self.ctx.unrestricted = mode == ApprovalMode::Bypass;
    }

    pub fn tools(&self) -> &ToolRegistry {
        &self.tools
    }

    pub fn tool_context(&self) -> &ToolContext {
        &self.ctx
    }

    pub fn config_mut(&mut self) -> &mut AgentConfig {
        &mut self.config
    }

    pub fn total_usage(&self) -> Usage {
        self.total
    }

    pub fn total_cost_usd(&self) -> Option<f64> {
        self.has_cost.then_some(self.total_cost_usd)
    }

    /// Build or return the byte-frozen session system prompt prefix.
    /// Dynamic state (such as Plan mode toggles and active todos) is injected
    /// via `<system-reminder>` on the message tail so LLM prompt caches stay warm.
    pub fn system_prompt(&mut self) -> String {
        if let Some(cached) = &self.frozen_system_prompt {
            return cached.clone();
        }
        let built = build_system_prompt(&PromptContext {
            cwd: &self.ctx.cwd,
            vault: self.ctx.vault.as_deref(),
            tools: &self.tools,
            plan_mode: false,
            host_instructions: self.config.host_instructions.as_deref(),
        });
        self.frozen_system_prompt = Some(built.clone());
        built
    }

    /// Run one user turn to completion.
    pub async fn run_turn(
        &mut self,
        session: &mut Session,
        prompt: Vec<ContentPart>,
        sink: &dyn EventSink,
        broker: &dyn PermissionBroker,
        cancel: CancellationToken,
    ) -> Result<TurnOutcome> {
        self.ctx.cancel = cancel.clone();
        if let Ok(mut q) = self.steering.lock() {
            q.active = true;
            q.pending.clear();
        }
        struct SteeringReset(Arc<Mutex<SteeringQueue>>);
        impl Drop for SteeringReset {
            fn drop(&mut self) {
                if let Ok(mut q) = self.0.lock() {
                    q.active = false;
                    q.pending.clear();
                }
            }
        }
        let _steering_guard = SteeringReset(self.steering.clone());

        let mut prompt = prompt;
        let original_title = derive_title(&prompt);
        match commands::parse_slash_with_tools(
            &prompt,
            &self.ctx.cwd,
            self.ctx.vault.as_deref(),
            Some(&self.tools),
        ) {
            Some(commands::ParsedSlash::Status) => {
                let report = self.format_status(session);
                sink.emit(AgentEvent::TextDelta(report));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Clear) => {
                session.rewind_to(None)?;
                if let Ok(mut set) = self.ctx.read_files.lock() {
                    set.clear();
                }
                if let Ok(mut todos) = self.ctx.todos.lock() {
                    todos.clear();
                }
                self.last_context_tokens = 0;
                sink.emit(AgentEvent::Plan(Vec::new()));
                let msg = "Cleared the active conversation context.";
                sink.emit(AgentEvent::TextDelta(msg.into()));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Compact { focus }) => {
                let reply = self
                    .compact_explicit(session, focus.as_deref(), sink, &cancel)
                    .await?;
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Undo) => {
                let reply = self.undo_last_snapshot(session).await?;
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Diff) => {
                let reply = self.diff_last_snapshot(session).await;
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Memory { forget }) => {
                let mem_dir =
                    crate::memory::project_memory_dir(&self.ctx.cwd, self.ctx.vault.as_deref());
                let profile = crate::memory::user_profile_path();
                let reply = match forget {
                    None => crate::memory::format_memory_overview(&profile, &mem_dir),
                    Some(query) => {
                        let (count, samples) =
                            crate::memory::forget_memory_entries(&profile, &mem_dir, &query);
                        if count == 0 {
                            format!("No saved memory entries matched `{query}`.")
                        } else {
                            format!(
                                "Removed {count} memory entry(s) matching `{query}`:\n{}",
                                samples.join("\n")
                            )
                        }
                    }
                };
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Receipt { path }) => {
                let reply = self.export_research_receipt(session, path.as_deref());
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::Tree) => {
                let reply = self.format_session_tree(session);
                sink.emit(AgentEvent::TextDelta(reply));
                return Ok(TurnOutcome {
                    stop: TurnStop::EndTurn,
                    usage: Usage::default(),
                    cost_usd: None,
                });
            }
            Some(commands::ParsedSlash::RewritePrompt(rewritten)) => {
                prompt = rewritten;
            }
            None => {}
        }

        let first_turn = session.transcript().is_empty();
        if first_turn && session.title().is_none() {
            if let Some(title) = original_title.or_else(|| derive_title(&prompt)) {
                let _ = session.set_title(title);
            }
        }
        let mentioned_paths: Vec<std::path::PathBuf> = prompt
            .iter()
            .filter_map(|p| match p {
                ContentPart::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .flat_map(|t| crate::memory::extract_mentioned_paths(t, &self.ctx.cwd))
            .collect();
        let before_turn_leaf = session.leaf().map(str::to_string);
        let mut turn_snapshot_taken = false;
        session.push_message(Message::User { content: prompt })?;
        self.doom_loop.reset();

        let system = self.system_prompt();
        let mut turn_usage = Usage::default();
        let mut turn_cost = 0.0f64;
        let mut turn_priced = false;
        let mut steps = 0usize;
        let mut forced_compaction = false;
        let mut citation_retried = false;
        let mut continuations = 0usize;
        let outcome = |stop: TurnStop, usage: Usage, cost: f64, priced: bool| TurnOutcome {
            stop,
            usage,
            cost_usd: priced.then_some(cost),
        };
        loop {
            if cancel.is_cancelled() {
                return Ok(outcome(
                    TurnStop::Cancelled,
                    turn_usage,
                    turn_cost,
                    turn_priced,
                ));
            }
            if self.config.auto_compact {
                if let Err(e) = self.maybe_compact(session, sink, &cancel, false).await {
                    if matches!(e, AgentError::Cancelled) {
                        return Ok(outcome(
                            TurnStop::Cancelled,
                            turn_usage,
                            turn_cost,
                            turn_priced,
                        ));
                    }
                    sink.emit(AgentEvent::Notice(format!("Compaction failed: {e}")));
                }
            }

            // Cap micro-compaction trigger at ~60k tokens (240k chars) so even
            // 1M-context models fold aged oversized tool dumps and images early.
            let micro_trigger = (self.model.info().context_window as usize)
                .saturating_mul(2)
                .min(240_000);
            let mut messages = guard::micro_compact_messages(&session.context(), micro_trigger);
            let todos = self.ctx.todos.lock().map(|g| g.clone()).unwrap_or_default();
            let active_viewport = self.ctx.current_active_viewport();
            let mut accessed_paths = mentioned_paths.clone();
            if let Some(vp) = &active_viewport {
                accessed_paths
                    .extend(vp.referenced_paths(&self.ctx.cwd, self.ctx.vault.as_deref()));
            }
            if let Ok(read_set) = self.ctx.read_files.lock() {
                accessed_paths.extend(read_set.iter().cloned());
            }
            let path_rules = crate::memory::load_matching_path_rules(
                &self.ctx.cwd,
                self.ctx.vault.as_deref(),
                &accessed_paths,
            );
            if let Some(reminder) = build_ephemeral_reminder(
                self.policy.mode == ApprovalMode::Plan,
                &todos,
                &path_rules,
                active_viewport.as_ref(),
            ) {
                append_ephemeral_reminder(&mut messages, reminder);
            }
            let request = ModelRequest {
                system: system.clone(),
                messages,
                tools: self.tools.specs_tiered(self.policy.mode.max_effect()),
                max_output_tokens: None,
                temperature: None,
                reasoning: self.config.reasoning,
            };
            let step = match self.call_model(request, sink, &cancel).await {
                Ok(step) => step,
                Err(AgentError::Cancelled) => {
                    return Ok(outcome(
                        TurnStop::Cancelled,
                        turn_usage,
                        turn_cost,
                        turn_priced,
                    ))
                }
                Err(e) if is_context_overflow(&e) && !forced_compaction => {
                    forced_compaction = true;
                    sink.emit(AgentEvent::Notice(
                        "Context window exceeded; compacting…".into(),
                    ));
                    self.maybe_compact(session, sink, &cancel, true).await?;
                    continue;
                }
                Err(e) => return Err(e),
            };
            turn_usage.add(&step.usage);
            if let Some(p) = self.model.info().pricing {
                turn_cost += p.estimate_usd(&step.usage);
                turn_priced = true;
            }

            if step.cancelled {
                // Keep what the user already saw; drop half-formed tool calls.
                if let Message::Assistant {
                    text, reasoning, ..
                } = step.message
                {
                    if !text.is_empty() {
                        session.push_message(Message::Assistant {
                            text,
                            reasoning,
                            tool_calls: Vec::new(),
                        })?;
                    }
                }
                return Ok(outcome(
                    TurnStop::Cancelled,
                    turn_usage,
                    turn_cost,
                    turn_priced,
                ));
            }

            let (assistant_text, tool_calls) = match &step.message {
                Message::Assistant {
                    text, tool_calls, ..
                } => (text.clone(), tool_calls.clone()),
                _ => (String::new(), Vec::new()),
            };
            session.push_message(step.message)?;

            if tool_calls.is_empty() {
                if step.stop == StopReason::MaxTokens
                    && continuations < self.config.max_continuations
                    && steps + 1 < self.config.max_steps
                {
                    continuations += 1;
                    steps += 1;
                    sink.emit(AgentEvent::Notice(format!(
                        "Output reached token limit; continuing ({continuations}/{})…",
                        self.config.max_continuations
                    )));
                    session.push_message(Message::user_text(citations::continuation_prompt()))?;
                    continue;
                }
                if self.config.verify_citations && step.stop == StopReason::EndTurn {
                    let bad = citations::unverified_citations(session, &assistant_text);
                    if !bad.is_empty() {
                        steps += 1;
                        if !citation_retried && steps < self.config.max_steps {
                            citation_retried = true;
                            sink.emit(AgentEvent::Notice(format!(
                                "Detected {} unverified citation URI(s); asking model to ground against session evidence…",
                                bad.len()
                            )));
                            sink.emit(AgentEvent::TextDelta("\n\n".into()));
                            session.push_message(Message::user_text(
                                citations::verification_prompt(&bad),
                            ))?;
                            continue;
                        }
                        sink.emit(AgentEvent::Notice(format!(
                            "Warning: {} citation URI(s) could not be verified against read evidence.",
                            bad.len()
                        )));
                    }
                }
                if self.drain_steering(session, sink, !assistant_text.is_empty(), true)? {
                    steps += 1;
                    if steps < self.config.max_steps {
                        continue;
                    }
                }
                let stop = match step.stop {
                    StopReason::MaxTokens => TurnStop::MaxTokens,
                    StopReason::Refusal => TurnStop::Refusal,
                    _ => TurnStop::EndTurn,
                };
                return Ok(outcome(stop, turn_usage, turn_cost, turn_priced));
            }

            let cancelled = self
                .run_tools(
                    session,
                    &tool_calls,
                    sink,
                    broker,
                    &cancel,
                    before_turn_leaf.as_deref(),
                    &mut turn_snapshot_taken,
                )
                .await?;
            if cancelled {
                return Ok(outcome(
                    TurnStop::Cancelled,
                    turn_usage,
                    turn_cost,
                    turn_priced,
                ));
            }
            let _ = self.drain_steering(session, sink, !assistant_text.is_empty(), false)?;

            steps += 1;
            if steps >= self.config.max_steps {
                sink.emit(AgentEvent::Notice(format!(
                    "Stopped after {steps} steps; send a message to continue."
                )));
                return Ok(outcome(
                    TurnStop::MaxSteps,
                    turn_usage,
                    turn_cost,
                    turn_priced,
                ));
            }
        }
    }

    /// One streaming model call with retries for failures that happen before
    /// any output reached the user.
    async fn call_model(
        &mut self,
        request: ModelRequest,
        sink: &dyn EventSink,
        cancel: &CancellationToken,
    ) -> Result<StepResult> {
        let model = self.model.clone();
        let mut attempts = 0u32;
        loop {
            attempts += 1;
            let req = request.clone();
            let m = model.clone();
            let mut stream = with_retry(
                self.retry,
                cancel,
                |attempt, e| {
                    sink.emit(AgentEvent::Notice(format!(
                        "Model request failed ({e}); retrying ({attempt})…"
                    )))
                },
                || {
                    let req = req.clone();
                    let m = m.clone();
                    async move { m.stream(req).await }
                },
            )
            .await?;

            let mut assembler = Assembler::new();
            let mut emitted = false;
            let mut cancelled = false;
            let mut failure: Option<AgentError> = None;
            loop {
                let next = tokio::select! {
                    n = stream.next() => n,
                    () = cancel.cancelled() => { cancelled = true; break; }
                };
                match next {
                    Some(Ok(event)) => {
                        match &event {
                            StreamEvent::TextDelta(d) if !d.is_empty() => {
                                emitted = true;
                                sink.emit(AgentEvent::TextDelta(d.clone()));
                            }
                            StreamEvent::ReasoningDelta(d) if !d.is_empty() => {
                                emitted = true;
                                sink.emit(AgentEvent::ReasoningDelta(d.clone()));
                            }
                            _ => {}
                        }
                        let done = matches!(event, StreamEvent::Done(_));
                        assembler.push(&event);
                        if done {
                            // Usage chunks may still follow `finish_reason`
                            // (OpenAI `include_usage`); drain briefly.
                            while let Ok(Some(Ok(extra))) = tokio::time::timeout(
                                std::time::Duration::from_secs(5),
                                stream.next(),
                            )
                            .await
                            {
                                assembler.push(&extra);
                            }
                            break;
                        }
                    }
                    Some(Err(e)) => {
                        failure = Some(e);
                        break;
                    }
                    None => break,
                }
            }
            if let Some(e) = failure {
                let retryable = e.is_retryable() || matches!(e, AgentError::Stream(_));
                if !emitted
                    && !assembler.has_tool_calls()
                    && retryable
                    && attempts < self.retry.max_attempts
                {
                    sink.emit(AgentEvent::Notice(format!(
                        "Stream interrupted ({e}); retrying…"
                    )));
                    continue;
                }
                if !emitted {
                    return Err(e);
                }
                // Partial output already shown: keep it and surface the error.
                sink.emit(AgentEvent::Notice(format!("Model stream ended early: {e}")));
            }
            let (message, stop, usage) = assembler.finish();
            self.total.add(&usage);
            if let Some(p) = self.model.info().pricing {
                self.total_cost_usd += p.estimate_usd(&usage);
                self.has_cost = true;
            }
            if usage.context_tokens() > 0 {
                self.last_context_tokens = usage.context_tokens();
            }
            sink.emit(AgentEvent::Usage {
                last: usage,
                total: self.total,
                context_tokens: self.last_context_tokens,
                context_window: self.model.info().context_window,
                cost_usd: self.total_cost_usd(),
            });
            return Ok(StepResult {
                message,
                stop,
                usage,
                cancelled,
            });
        }
    }

    async fn maybe_compact(
        &mut self,
        session: &mut Session,
        sink: &dyn EventSink,
        cancel: &CancellationToken,
        force: bool,
    ) -> Result<()> {
        let context = session.context_with_ids();
        let approx = context.iter().map(|(_, m)| m.approx_chars()).sum::<usize>() as u64 / 4;
        let estimate = self.last_context_tokens.max(approx);
        if !force && estimate < compaction::threshold(self.model.info()) {
            return Ok(());
        }
        let keep = if force {
            compaction::KEEP_RECENT_CHARS / 2
        } else {
            compaction::KEEP_RECENT_CHARS
        };
        let Some(cut) = compaction::choose_cut(&context, keep) else {
            return Ok(());
        };
        sink.emit(AgentEvent::Notice(
            "Compacting earlier conversation…".into(),
        ));
        let older: Vec<Message> = context[..cut].iter().map(|(_, m)| m.clone()).collect();
        let summary = self.summarize_for_compaction(&older, None, cancel).await?;
        if summary.trim().is_empty() {
            return Err(AgentError::other("empty summary"));
        }
        session.push_compaction(summary, context[cut].0.clone(), estimate)?;
        self.last_context_tokens = 0;
        sink.emit(AgentEvent::Notice(format!(
            "Compacted the conversation (≈{estimate} tokens before)."
        )));
        Ok(())
    }

    async fn compact_explicit(
        &mut self,
        session: &mut Session,
        focus: Option<&str>,
        sink: &dyn EventSink,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let context = session.context_with_ids();
        if context.len() < 2 {
            return Ok("Nothing to compact yet.".into());
        }
        let approx = context.iter().map(|(_, m)| m.approx_chars()).sum::<usize>() as u64 / 4;
        let estimate = self.last_context_tokens.max(approx);
        // Keep only the most recent user turn verbatim if there are >= 4 messages;
        // otherwise summarize the entire context so `/compact` always acts when asked.
        let cut = compaction::choose_cut(&context, compaction::KEEP_RECENT_CHARS / 8)
            .unwrap_or(context.len());
        sink.emit(AgentEvent::Notice("Compacting conversation…".into()));
        let older: Vec<Message> = context[..cut].iter().map(|(_, m)| m.clone()).collect();
        let summary = self.summarize_for_compaction(&older, focus, cancel).await?;
        if summary.trim().is_empty() {
            return Err(AgentError::other("empty summary"));
        }
        let first_kept = context.get(cut).and_then(|(id, _)| id.clone());
        session.push_compaction(summary.clone(), first_kept, estimate)?;
        self.last_context_tokens = 0;
        Ok(format!(
            "Compacted earlier conversation (≈{estimate} tokens before).\n\n{summary}"
        ))
    }

    /// Summarize older turns using `fast_model` when configured, falling back
    /// transparently to the primary model if the fast model fails.
    async fn summarize_for_compaction(
        &self,
        older: &[Message],
        focus: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<String> {
        if let Some(fast) = &self.fast_model {
            match compaction::summarize_with_focus(fast.as_ref(), older, focus, cancel).await {
                Ok(s) if !s.trim().is_empty() => return Ok(s),
                Err(AgentError::Cancelled) => return Err(AgentError::Cancelled),
                Ok(_) | Err(_) => {}
            }
        }
        compaction::summarize_with_focus(self.model.as_ref(), older, focus, cancel).await
    }

    fn format_status(&self, session: &Session) -> String {
        let info = self.model.info();
        let skills = crate::prompt::discover_skills(&self.ctx.cwd, self.ctx.vault.as_deref());
        let mcp_count = self
            .tools
            .names()
            .iter()
            .filter(|n| n.starts_with("mcp__"))
            .count();
        let vault_str = self
            .ctx
            .vault
            .as_ref()
            .map(|v| v.display().to_string())
            .unwrap_or_else(|| "(none)".into());
        let cost_str = self
            .total_cost_usd()
            .map(|c| format!(" · est. ${c:.4}"))
            .unwrap_or_default();
        let helpers_str = match (&self.fast_model, &self.vision_model) {
            (Some(f), Some(v)) => format!(" · fast: `{}` · vision: `{}`", f.info().id, v.info().id),
            (Some(f), None) => format!(" · fast: `{}`", f.info().id),
            (None, Some(v)) => format!(" · vision: `{}`", v.info().id),
            (None, None) => String::new(),
        };
        format!(
            "**Agentero Harness Status**\n\
             - **Model**: `{}` (context: {} · max output: {} · vision: {} · reasoning: {}){helpers_str}\n\
             - **Mode**: `{}` (OS sandbox: {})\n\
             - **Workspace**: `{}` · **Vault**: `{vault_str}`\n\
             - **Session**: `{}` ({} messages · context ≈ {} tokens)\n\
             - **Usage**: {} input · {} output · {} cached{cost_str}\n\
             - **Tools**: {} total ({} MCP) · **Skills**: {}",
            info.id,
            info.context_window,
            info.max_output_tokens,
            if info.supports_images { "yes" } else { "no" },
            if info.supports_reasoning { "yes" } else { "no" },
            self.policy.mode.id(),
            if self.ctx.unrestricted || !crate::tools::sandbox::sandbox_enabled_by_env() {
                "bypassed"
            } else {
                "enabled"
            },
            self.ctx.cwd.display(),
            session.id,
            session.transcript().len(),
            self.last_context_tokens,
            self.total.input_tokens,
            self.total.output_tokens,
            self.total.cache_read_tokens,
            self.tools.len(),
            mcp_count,
            skills.len(),
        )
    }

    async fn undo_last_snapshot(&mut self, session: &mut Session) -> Result<String> {
        let Some(snap) = session.latest_active_snapshot() else {
            return Ok("No workspace file snapshot is available to undo in this session.".into());
        };
        let summary = match crate::session::snapshot::restore_snapshot(
            &snap.git_dir,
            &snap.work_tree,
            &snap.tree_oid,
        )
        .await
        {
            Ok(s) => s,
            Err(e) => return Ok(format!("Failed to restore workspace snapshot: {e}")),
        };
        session.push_undo(snap.id)?;
        session.rewind_to(snap.before_leaf.as_deref())?;
        if let Ok(mut set) = self.ctx.read_files.lock() {
            set.clear();
        }
        self.last_context_tokens = 0;

        let mut lines = vec![
            "Restored workspace files to the snapshot captured before the last editing turn and rewound conversation context.".to_string(),
        ];
        if !summary.restored.is_empty() {
            lines.push(format!("- Restored: {}", summary.restored.join(", ")));
        }
        if !summary.removed.is_empty() {
            lines.push(format!(
                "- Removed new files: {}",
                summary.removed.join(", ")
            ));
        }
        if summary.restored.is_empty() && summary.removed.is_empty() {
            lines.push("- Workspace files already matched the snapshot.".into());
        }
        Ok(lines.join("\n"))
    }

    async fn diff_last_snapshot(&self, session: &Session) -> String {
        let Some(snap) = session.latest_active_snapshot() else {
            return "No workspace file snapshot has been captured in this session yet.".into();
        };
        match crate::session::snapshot::diff_snapshot(
            &snap.git_dir,
            &snap.work_tree,
            &snap.tree_oid,
        )
        .await
        {
            Ok(report) => report,
            Err(e) => format!("Failed to compute workspace diff: {e}"),
        }
    }

    fn export_research_receipt(&self, session: &Session, raw_path: Option<&str>) -> String {
        let receipt = crate::session::receipt::extract_receipt(session);
        let markdown = crate::session::receipt::render_receipt_markdown(&receipt);
        let target = match raw_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => {
                let resolved = self.ctx.resolve(p);
                if !self.ctx.is_writable(&resolved) {
                    return format!(
                        "Refusing to write receipt outside workspace roots (`{}`).\n\n{markdown}",
                        resolved.display()
                    );
                }
                resolved
            }
            None => {
                let short: String = session.id.chars().take(12).collect();
                let base = self.ctx.vault.as_deref().unwrap_or(&self.ctx.cwd);
                base.join(".agentero")
                    .join("agent")
                    .join("receipts")
                    .join(format!("receipt-{short}.md"))
            }
        };
        match crate::session::receipt::write_receipt_markdown(&markdown, &target) {
            Ok(written) => format!(
                "Exported Research Receipt to `{}` ({} verified citation(s), {} file(s) modified, {} turn(s)).\n\n{markdown}",
                self.ctx.display(&written),
                receipt.verified_citations.len(),
                receipt.files_touched.len(),
                receipt.turn_count,
            ),
            Err(e) => format!(
                "Failed to write receipt to `{}`: {e}\n\n{markdown}",
                target.display()
            ),
        }
    }

    fn format_session_tree(&self, session: &Session) -> String {
        let branch = session.branch();
        let total_entries = session.entries().len();
        let mut user_turns = 0usize;
        let mut compactions = 0usize;
        for entry in &branch {
            match entry {
                crate::session::Entry::Message {
                    message: Message::User { content },
                    ..
                } => {
                    let is_synth = content.iter().all(|p| match p {
                        ContentPart::Text { text } => citations::is_synthetic_prompt(text),
                        _ => false,
                    });
                    if !is_synth {
                        user_turns += 1;
                    }
                }
                crate::session::Entry::Compaction { .. } => compactions += 1,
                _ => {}
            }
        }
        let mut undone: std::collections::HashSet<&str> = std::collections::HashSet::new();
        let mut active_snaps = 0usize;
        for entry in session.entries().iter().rev() {
            match entry {
                crate::session::Entry::Undo { snapshot_id, .. } => {
                    undone.insert(snapshot_id.as_str());
                }
                crate::session::Entry::Snapshot { id, .. } if !undone.contains(id.as_str()) => {
                    active_snaps += 1;
                }
                _ => {}
            }
        }
        let bg_jobs = self.ctx.background.list_jobs();
        let bg_running = bg_jobs.iter().filter(|j| j.status.is_running()).count();
        format!(
            "**Session Tree (`{}`)**\n\
             - **Title**: {}\n\
             - **Active branch**: {} node(s) ({} user turn(s), {} compaction checkpoint(s)) · {} total log entries\n\
             - **Active leaf**: `{}`\n\
             - **Workspace `/undo` snapshots available**: {}\n\
             - **Background shell jobs**: {} running / {} total",
            session.id,
            session.title().unwrap_or("(untitled)"),
            branch.len(),
            user_turns,
            compactions,
            total_entries,
            session.leaf().unwrap_or("(root)"),
            active_snaps,
            bg_running,
            bg_jobs.len(),
        )
    }

    /// Execute tool calls; returns true when the turn was cancelled.
    #[allow(clippy::too_many_arguments)]
    async fn run_tools(
        &mut self,
        session: &mut Session,
        calls: &[ToolCall],
        sink: &dyn EventSink,
        broker: &dyn PermissionBroker,
        cancel: &CancellationToken,
        before_turn_leaf: Option<&str>,
        turn_snapshot_taken: &mut bool,
    ) -> Result<bool> {
        let mut i = 0;
        let mut cancelled = false;
        while i < calls.len() {
            if cancel.is_cancelled() {
                cancelled = true;
            }
            if cancelled {
                for call in &calls[i..] {
                    self.finish_call(
                        session,
                        sink,
                        call,
                        ToolCallStatus::Rejected,
                        ToolOutput::error("cancelled by user"),
                    )?;
                }
                break;
            }
            // Batch consecutive auto-allowed read-only calls (skipping any blocked by doom-loop).
            let batch_end = calls[i..]
                .iter()
                .position(|c| !self.auto_read(c))
                .map_or(calls.len(), |p| i + p);
            if batch_end > i + 1 {
                let batch = &calls[i..batch_end];
                let mut futures = Vec::new();
                let mut resolved_names: Vec<String> = Vec::with_capacity(batch.len());
                for call in batch {
                    let (target_name, args) = unwrap_tool_call(call).expect("auto_read checked");
                    let tool = self.tools.get(&target_name).expect("auto_read checked");
                    self.announce(sink, call, tool.as_ref(), &args);
                    let loop_err = self.doom_loop.check_before_call(&target_name, &args);
                    resolved_names.push(target_name.clone());
                    let ctx = self.ctx.clone();
                    futures.push(async move {
                        if let Some(msg) = loop_err {
                            return ToolOutput::error(msg);
                        }
                        tool.call(&ctx, args).await
                    });
                }
                let outputs = futures_util::future::join_all(futures).await;
                for ((call, target_name), mut output) in
                    batch.iter().zip(resolved_names).zip(outputs)
                {
                    if let Some(hint) = self.doom_loop.record_outcome(&target_name, output.is_error)
                    {
                        output.content.push_str(&hint);
                    }
                    if !output.is_error && guard::is_untrusted_external_tool(&target_name) {
                        output.content =
                            guard::wrap_untrusted_content(&target_name, &output.content);
                    }
                    self.maybe_describe_images(&target_name, &mut output, cancel)
                        .await;
                    let status = if output.is_error {
                        ToolCallStatus::Failed
                    } else {
                        ToolCallStatus::Completed
                    };
                    self.finish_call(session, sink, call, status, output)?;
                }
                i = batch_end;
                continue;
            }

            let call = &calls[i];
            i += 1;
            let (target_name, args) = match unwrap_tool_call(call) {
                Ok(pair) => pair,
                Err(err_msg) => {
                    sink.emit(AgentEvent::ToolCallStarted {
                        call_id: call.id.clone(),
                        name: call.name.clone(),
                        title: call.name.clone(),
                        kind: crate::tools::ToolKind::Other,
                        effect: ToolEffect::Read,
                        args: call.parsed_arguments(),
                        locations: Vec::new(),
                    });
                    self.finish_call(
                        session,
                        sink,
                        call,
                        ToolCallStatus::Failed,
                        ToolOutput::error(err_msg),
                    )?;
                    continue;
                }
            };
            let Some(tool) = self.tools.get(&target_name) else {
                sink.emit(AgentEvent::ToolCallStarted {
                    call_id: call.id.clone(),
                    name: target_name.clone(),
                    title: target_name.clone(),
                    kind: crate::tools::ToolKind::Other,
                    effect: ToolEffect::Read,
                    args: args.clone(),
                    locations: Vec::new(),
                });
                let names = self.tools.names().join(", ");
                self.finish_call(
                    session,
                    sink,
                    call,
                    ToolCallStatus::Failed,
                    ToolOutput::error(format!(
                        "unknown tool `{target_name}`; use `tool_search` or pick from: {names}"
                    )),
                )?;
                continue;
            };
            self.announce(sink, call, tool.as_ref(), &args);
            if args.is_null() {
                self.finish_call(
                    session,
                    sink,
                    call,
                    ToolCallStatus::Failed,
                    ToolOutput::error(
                        "arguments are not valid JSON; send a JSON object matching the schema",
                    ),
                )?;
                continue;
            }
            if let Some(loop_msg) = self.doom_loop.check_before_call(tool.name(), &args) {
                self.finish_call(
                    session,
                    sink,
                    call,
                    ToolCallStatus::Failed,
                    ToolOutput::error(loop_msg),
                )?;
                continue;
            }
            match self.policy.evaluate(tool.name(), tool.effect()) {
                Verdict::Deny(reason) => {
                    self.finish_call(
                        session,
                        sink,
                        call,
                        ToolCallStatus::Rejected,
                        ToolOutput::error(reason),
                    )?;
                    continue;
                }
                Verdict::Ask => {
                    let decision = tokio::select! {
                        d = broker.request(PermissionRequest {
                            call_id: call.id.clone(),
                            tool: tool.name().to_string(),
                            title: tool.title(&self.ctx, &args),
                            kind: tool.kind(),
                            effect: tool.effect(),
                            args: args.clone(),
                        }) => d,
                        () = cancel.cancelled() => PermissionDecision::Cancelled,
                    };
                    self.policy.remember(tool.name(), decision);
                    match decision {
                        PermissionDecision::Cancelled => {
                            cancelled = true;
                            self.finish_call(
                                session,
                                sink,
                                call,
                                ToolCallStatus::Rejected,
                                ToolOutput::error("cancelled by user"),
                            )?;
                            continue;
                        }
                        d if !d.allowed() => {
                            self.finish_call(session, sink, call, ToolCallStatus::Rejected, ToolOutput::error(
                                "The user declined this action. Do not retry it; ask how to proceed or choose another approach.",
                            ))?;
                            continue;
                        }
                        _ => {}
                    }
                }
                Verdict::Allow => {}
            }
            if !*turn_snapshot_taken
                && tool.effect() != ToolEffect::Read
                && tool.name() != "memory_write"
            {
                *turn_snapshot_taken = true;
                if let Some((oid, git_dir, work_tree)) =
                    crate::session::snapshot::capture_for_session(session, &self.ctx.cwd).await
                {
                    let _ = session.push_snapshot(
                        before_turn_leaf.map(str::to_string),
                        oid,
                        git_dir,
                        work_tree,
                    );
                }
            }
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
            let call_ctx = self.ctx.with_progress(Arc::new(move |chunk: &str| {
                let _ = tx.send(chunk.to_string());
            }));
            let call_fut = tool.call(&call_ctx, args);
            tokio::pin!(call_fut);
            let mut output = loop {
                tokio::select! {
                    res = &mut call_fut => break res,
                    Some(chunk) = rx.recv() => {
                        sink.emit(AgentEvent::ToolCallProgress {
                            call_id: call.id.clone(),
                            output: chunk,
                        });
                    }
                }
            };
            if let Some(hint) = self.doom_loop.record_outcome(tool.name(), output.is_error) {
                output.content.push_str(&hint);
            }
            if !output.is_error && guard::is_untrusted_external_tool(tool.name()) {
                output.content = guard::wrap_untrusted_content(tool.name(), &output.content);
            }
            self.maybe_describe_images(tool.name(), &mut output, cancel)
                .await;
            let status = if output.is_error {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            };
            self.finish_call(session, sink, call, status, output)?;
        }
        Ok(cancelled || cancel.is_cancelled())
    }

    /// When the primary model does not accept images and a `vision_model` helper
    /// is configured, describe tool-returned images (e.g. `pdf_render_page` or
    /// `read` on PNG/JPEG) and append structured text so text-only reasoning
    /// models can inspect charts, figures and equations accurately.
    async fn maybe_describe_images(
        &self,
        tool_name: &str,
        output: &mut ToolOutput,
        cancel: &CancellationToken,
    ) {
        if output.is_error || output.images.is_empty() || self.model.info().supports_images {
            return;
        }
        let Some(vision) = &self.vision_model else {
            return;
        };
        let mut parts = vec![ContentPart::text(format!(
            "Analyze the image(s) returned by `{tool_name}` for a scientific research agent. \
             Transcribe exact chart values, axes, table numbers, equations, labels and layout \
             details concisely and factually. Context:\n{}",
            output.content.chars().take(600).collect::<String>()
        ))];
        parts.extend(output.images.iter().cloned());
        let req = ModelRequest {
            system: "You are a precise scientific vision helper. Report only what is directly \
                     visible in the image(s): numbers, axis labels, legends, equations, diagram \
                     structure and anomalies. Never guess or fabricate values."
                .into(),
            messages: vec![Message::User { content: parts }],
            tools: Vec::new(),
            max_output_tokens: Some(vision.info().max_output_tokens.min(2_048)),
            temperature: Some(0.1),
            reasoning: None,
        };
        let fut = async {
            let mut stream = vision.stream(req).await.ok()?;
            let mut text = String::new();
            while let Some(item) = stream.next().await {
                match item {
                    Ok(StreamEvent::TextDelta(d)) => text.push_str(&d),
                    Ok(StreamEvent::Done(_)) => break,
                    Ok(_) => {}
                    Err(_) => return None,
                }
            }
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        let described = tokio::select! {
            res = tokio::time::timeout(std::time::Duration::from_secs(30), fut) => res.ok().flatten(),
            () = cancel.cancelled() => None,
        };
        if let Some(desc) = described {
            output.content.push_str(&format!(
                "\n\n<vision_helper_analysis model=\"{}\">\n{desc}\n</vision_helper_analysis>",
                vision.info().id
            ));
            output.images.clear();
        }
    }

    fn auto_read(&self, call: &ToolCall) -> bool {
        let Ok((target_name, args)) = unwrap_tool_call(call) else {
            return false;
        };
        if args.is_null() {
            return false;
        }
        self.tools.get(&target_name).is_some_and(|t| {
            t.effect() == ToolEffect::Read
                && self.policy.evaluate(t.name(), t.effect()) == Verdict::Allow
        })
    }

    fn announce(
        &self,
        sink: &dyn EventSink,
        call: &ToolCall,
        tool: &dyn Tool,
        args: &serde_json::Value,
    ) {
        sink.emit(AgentEvent::ToolCallStarted {
            call_id: call.id.clone(),
            name: tool.name().to_string(),
            title: tool.title(&self.ctx, args),
            kind: tool.kind(),
            effect: tool.effect(),
            args: args.clone(),
            locations: tool.locations(&self.ctx, args),
        });
    }

    fn finish_call(
        &self,
        session: &mut Session,
        sink: &dyn EventSink,
        call: &ToolCall,
        status: ToolCallStatus,
        output: ToolOutput,
    ) -> Result<()> {
        if let Some(plan) = &output.plan {
            sink.emit(AgentEvent::Plan(plan.clone()));
        }
        sink.emit(AgentEvent::ToolCallFinished {
            call_id: call.id.clone(),
            status,
            output: output.content.clone(),
            diffs: output.diffs,
        });
        session.push_message(Message::ToolResult {
            call_id: call.id.clone(),
            name: call.name.clone(),
            content: output.content,
            is_error: output.is_error,
            images: output.images,
        })?;
        Ok(())
    }

    /// Drain queued mid-turn steering prompts into `session`. When `closing` is
    /// true and the queue is empty, marks steering inactive atomically so new
    /// steering requests fall back to `promptRequired`.
    fn drain_steering(
        &self,
        session: &mut Session,
        sink: &dyn EventSink,
        separate_prose: bool,
        closing: bool,
    ) -> Result<bool> {
        let queued: Vec<Vec<ContentPart>> = match self.steering.lock() {
            Ok(mut q) => {
                if q.pending.is_empty() {
                    if closing {
                        q.active = false;
                    }
                    Vec::new()
                } else {
                    q.pending.drain(..).collect()
                }
            }
            Err(_) => Vec::new(),
        };
        if queued.is_empty() {
            return Ok(false);
        }
        for parts in queued {
            session.push_message(Message::User { content: parts })?;
        }
        if separate_prose {
            sink.emit(AgentEvent::TextDelta("\n\n".into()));
        }
        Ok(true)
    }
}

struct StepResult {
    message: Message,
    stop: StopReason,
    usage: Usage,
    cancelled: bool,
}

/// Unwrap `tool_invoke(name, arguments)` so permission checks, UI titles, and
/// doom-loop detection operate on the real target tool.
fn unwrap_tool_call(call: &ToolCall) -> std::result::Result<(String, serde_json::Value), String> {
    if call.name != "tool_invoke" {
        return Ok((call.name.clone(), call.parsed_arguments()));
    }
    let raw = call.parsed_arguments();
    let Some(obj) = raw.as_object() else {
        return Err("`tool_invoke` requires a JSON object with `name` and `arguments`".into());
    };
    let Some(target) = obj
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err("`tool_invoke` is missing required string field `name`".into());
    };
    if target == "tool_invoke" {
        return Err("`tool_invoke` cannot invoke itself recursively".into());
    }
    let inner = obj
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    if !inner.is_object() {
        return Err("`tool_invoke.arguments` must be a JSON object".into());
    }
    Ok((target.to_string(), inner))
}

/// Attach a transient `<system-reminder>` to the tail of `messages` (never
/// persisted to JSONL, never mutating the frozen system prefix).
fn append_ephemeral_reminder(messages: &mut Vec<Message>, reminder: String) {
    match messages.last_mut() {
        Some(Message::User { content }) => {
            content.push(ContentPart::text(format!("\n\n{reminder}")));
        }
        Some(Message::ToolResult { content, .. }) => {
            content.push_str("\n\n");
            content.push_str(&reminder);
        }
        _ => {
            messages.push(Message::user_text(reminder));
        }
    }
}

fn is_context_overflow(e: &AgentError) -> bool {
    match e {
        AgentError::Provider {
            status: 400 | 413,
            message,
            ..
        } => {
            let m = message.to_ascii_lowercase();
            m.contains("context")
                && (m.contains("length")
                    || m.contains("too long")
                    || m.contains("maximum")
                    || m.contains("exceed"))
                || m.contains("prompt is too long")
                || m.contains("too many tokens")
        }
        _ => false,
    }
}

fn derive_title(prompt: &[ContentPart]) -> Option<String> {
    let text = prompt.iter().find_map(|p| match p {
        ContentPart::Text { text } => Some(text.as_str()),
        _ => None,
    })?;
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut title: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        title.push('…');
    }
    Some(title)
}

/// Generate a concise 3–8 word conversation title using the configured model.
/// Called asynchronously after the first turn completes so it adds zero latency
/// to the user's prompt response.
pub async fn generate_session_title(
    model: &dyn ModelClient,
    user_prompt: &str,
    assistant_reply: &str,
    cancel: &CancellationToken,
) -> Option<String> {
    let u: String = user_prompt.trim().chars().take(600).collect();
    let a: String = assistant_reply.trim().chars().take(600).collect();
    if u.is_empty() {
        return None;
    }
    let req = ModelRequest {
        system: "Write a concise, descriptive title (3 to 8 words, or 6 to 18 CJK characters) \
                 for this research conversation, in the same language as the user. Output ONLY \
                 the plain title text with no quotes, markdown, prefixes or trailing period."
            .into(),
        messages: vec![Message::user_text(format!("User: {u}\n\nAssistant: {a}"))],
        tools: Vec::new(),
        max_output_tokens: Some(48),
        temperature: Some(0.2),
        reasoning: None,
    };
    let fut = async {
        let mut stream = model.stream(req).await.ok()?;
        let mut text = String::new();
        while let Some(item) = stream.next().await {
            match item {
                Ok(StreamEvent::TextDelta(d)) => text.push_str(&d),
                Ok(StreamEvent::Done(_)) => break,
                Ok(_) => {}
                Err(_) => return None,
            }
        }
        clean_generated_title(&text)
    };
    tokio::select! {
        res = tokio::time::timeout(std::time::Duration::from_secs(8), fut) => res.ok().flatten(),
        () = cancel.cancelled() => None,
    }
}

fn clean_generated_title(raw: &str) -> Option<String> {
    let first_line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let cleaned = first_line
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '“' | '”' | '`' | '*' | '#'))
        .trim()
        .trim_end_matches(['.', '。', '!', '！', '?', '？', ':', '：', ';', '；'])
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    let mut out: String = cleaned.chars().take(60).collect();
    if cleaned.chars().count() > 60 {
        out.push('…');
    }
    Some(out)
}

#[cfg(test)]
mod tests;
