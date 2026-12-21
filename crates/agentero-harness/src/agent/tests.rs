use super::*;
use crate::llm::mock::{Script, ScriptedModel};
use crate::session::SessionStore;
use std::sync::Mutex;

struct Recorder(Mutex<Vec<AgentEvent>>);

impl Recorder {
    fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }
    fn events(&self) -> Vec<AgentEvent> {
        self.0.lock().unwrap().clone()
    }
    fn text(&self) -> String {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                AgentEvent::TextDelta(t) => Some(t),
                _ => None,
            })
            .collect()
    }
}

impl EventSink for Recorder {
    fn emit(&self, event: AgentEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn setup(
    replies: Vec<Script>,
    mode: ApprovalMode,
) -> (tempfile::TempDir, Arc<ScriptedModel>, Agent, Session) {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(ScriptedModel::new(replies));
    let ctx = ToolContext::new(dir.path().to_path_buf(), None);
    let agent = Agent::new(
        model.clone(),
        ToolRegistry::with_builtins(),
        ctx,
        mode,
        AgentConfig::default(),
    )
    .with_retry_policy(RetryPolicy {
        max_attempts: 3,
        base_delay: std::time::Duration::from_millis(1),
        max_delay: std::time::Duration::from_millis(2),
        max_elapsed: std::time::Duration::from_secs(5),
    });
    let store = SessionStore::new(dir.path().join(".sessions"));
    let session = store.create(dir.path(), None).unwrap();
    (dir, model, agent, session)
}

#[tokio::test]
async fn text_turn_ends_and_persists() {
    let (_dir, model, mut agent, mut session) =
        setup(vec![ScriptedModel::text("Hello!")], ApprovalMode::Default);
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("hi")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    assert_eq!(session.transcript().len(), 2);
    assert_eq!(session.title(), Some("hi"));
    assert!(rec
        .events()
        .iter()
        .any(|e| matches!(e, AgentEvent::TextDelta(t) if t == "Hello!")));
    let req = &model.requests.lock().unwrap()[0];
    assert!(req.system.contains("You are Agentero"));
    assert!(req.tools.iter().any(|t| t.name == "bash"));
}

#[tokio::test]
async fn tool_loop_writes_file_when_allowed() {
    let (dir, _model, mut agent, mut session) = setup(
        vec![
            ScriptedModel::tool_call("c1", "write", r#"{"path":"out.md","content":"result\n"}"#),
            ScriptedModel::text("Done."),
        ],
        ApprovalMode::Default,
    );
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("write it")],
            &rec,
            &StaticBroker(PermissionDecision::AllowOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("out.md")).unwrap(),
        "result\n"
    );
    let events = rec.events();
    assert!(events.iter().any(|e| matches!(e, AgentEvent::ToolCallFinished { status: ToolCallStatus::Completed, diffs, .. } if diffs.len() == 1)));
    // user, assistant(tool call), tool result, assistant
    assert_eq!(session.transcript().len(), 4);
}

#[tokio::test]
async fn rejected_permission_is_reported_to_model() {
    let (dir, model, mut agent, mut session) = setup(
        vec![
            ScriptedModel::tool_call("c1", "bash", r#"{"command":"touch x"}"#),
            ScriptedModel::text("OK, I won't."),
        ],
        ApprovalMode::Default,
    );
    let rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("run")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!dir.path().join("x").exists());
    let second = &model.requests.lock().unwrap()[1];
    let last = second.messages.last().unwrap();
    assert!(
        matches!(last, Message::ToolResult { is_error: true, content, .. } if content.contains("declined"))
    );
}

#[tokio::test]
async fn plan_mode_hides_and_denies_mutating_tools() {
    let (dir, model, mut agent, mut session) = setup(
        vec![
            ScriptedModel::tool_call("c1", "write", r#"{"path":"x.md","content":"x"}"#),
            ScriptedModel::text("Plan: ..."),
        ],
        ApprovalMode::Plan,
    );
    let rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("plan")],
            &rec,
            &StaticBroker(PermissionDecision::AllowOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!dir.path().join("x.md").exists());
    let first = &model.requests.lock().unwrap()[0];
    assert!(first
        .tools
        .iter()
        .all(|t| t.name != "write" && t.name != "bash"));
    assert!(
        !first.system.contains("Plan mode"),
        "Plan mode guidance belongs in ephemeral <system-reminder> to keep the system prefix cache-frozen"
    );
    let msgs_debug = format!("{:?}", first.messages);
    assert!(
        msgs_debug.contains("<system-reminder>") && msgs_debug.contains("Plan mode is active"),
        "expected Plan mode <system-reminder> in messages: {msgs_debug}"
    );
}

#[tokio::test]
async fn parallel_reads_all_get_results() {
    let (dir, _model, mut agent, mut session) = setup(
        vec![
            ScriptedModel::tool_calls(&[
                ("a", "read", r#"{"path":"a.txt"}"#),
                ("b", "read", r#"{"path":"b.txt"}"#),
                ("c", "nope", r#"{}"#),
            ]),
            ScriptedModel::text("Read both."),
        ],
        ApprovalMode::Default,
    );
    std::fs::write(dir.path().join("a.txt"), "A").unwrap();
    std::fs::write(dir.path().join("b.txt"), "B").unwrap();
    let rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("read")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let results: Vec<_> = session
        .transcript()
        .into_iter()
        .filter_map(|m| match m {
            Message::ToolResult {
                call_id, is_error, ..
            } => Some((call_id, is_error)),
            _ => None,
        })
        .collect();
    assert_eq!(
        results,
        vec![("a".into(), false), ("b".into(), false), ("c".into(), true)]
    );
}

#[tokio::test]
async fn retries_transient_failures() {
    let (_dir, model, mut agent, mut session) = setup(
        vec![
            Script::Fail(AgentError::provider(503, "busy")),
            ScriptedModel::text("Recovered"),
        ],
        ApprovalMode::Default,
    );
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("hi")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    assert_eq!(model.request_count(), 2);
    assert!(rec
        .events()
        .iter()
        .any(|e| matches!(e, AgentEvent::Notice(n) if n.contains("retrying"))));
}

#[tokio::test]
async fn cancellation_answers_pending_tool_calls() {
    let (_dir, _model, mut agent, mut session) = setup(
        vec![ScriptedModel::tool_call(
            "c1",
            "bash",
            r#"{"command":"sleep 30"}"#,
        )],
        ApprovalMode::Bypass,
    );
    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        c2.cancel();
    });
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("go")],
            &rec,
            &StaticBroker(PermissionDecision::AllowOnce),
            cancel,
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::Cancelled);
    let last = session.transcript().pop().unwrap();
    assert!(matches!(last, Message::ToolResult { is_error: true, .. }));
}

#[tokio::test]
async fn compacts_when_context_is_large() {
    let info = crate::llm::ModelInfo {
        id: "tiny".into(),
        name: "tiny".into(),
        context_window: 30_000,
        max_output_tokens: 1_000,
        supports_images: false,
        supports_reasoning: false,
        pricing: None,
    };
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(
        ScriptedModel::new(vec![
            ScriptedModel::text("SUMMARY"),
            ScriptedModel::text("answer"),
        ])
        .with_info(info),
    );
    let ctx = ToolContext::new(dir.path().to_path_buf(), None);
    let mut agent = Agent::new(
        model.clone(),
        ToolRegistry::with_builtins(),
        ctx,
        ApprovalMode::Default,
        AgentConfig::default(),
    );
    let store = SessionStore::new(dir.path().join(".s"));
    let mut session = store.create(dir.path(), None).unwrap();
    for i in 0..8 {
        session
            .push_message(Message::user_text(format!("q{i} {}", "x".repeat(20_000))))
            .unwrap();
        session
            .push_message(Message::assistant_text(format!("a{i}")))
            .unwrap();
    }
    let rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("next")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let reqs = model.requests.lock().unwrap();
    assert!(reqs[0].tools.is_empty(), "first call is the summarizer");
    let ctx_msgs = &reqs[1].messages;
    assert!(
        matches!(&ctx_msgs[0], Message::User { content } if format!("{content:?}").contains("SUMMARY"))
    );
    assert!(ctx_msgs.len() < 17);
}

#[tokio::test]
async fn rejects_fabricated_citation_and_self_corrects() {
    let (dir, model, mut agent, mut session) = setup(
        vec![
            ScriptedModel::text("MAE masks 75% [p. 4](agentero://cite/fake/invented)."),
            ScriptedModel::tool_call("c1", "read", r#"{"path":"evidence.json"}"#),
            ScriptedModel::text("MAE masks 75% [p. 4](agentero://cite/v1/real_cite_token)."),
        ],
        ApprovalMode::Default,
    );
    std::fs::write(
        dir.path().join("evidence.json"),
        r#"{"cite":"agentero://cite/v1/real_cite_token"}"#,
    )
    .unwrap();
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("What mask ratio does MAE use?")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    assert_eq!(model.request_count(), 3);
    assert!(rec
        .events()
        .iter()
        .any(|e| matches!(e, AgentEvent::Notice(n) if n.contains("unverified citation"))));
}

#[tokio::test]
async fn mid_turn_steering_injects_follow_up_user_message() {
    struct SleepRead;
    #[async_trait::async_trait]
    impl crate::tools::Tool for SleepRead {
        fn name(&self) -> &str {
            "trigger_steer"
        }
        fn description(&self) -> String {
            "sleep".into()
        }
        fn parameters(&self) -> serde_json::Value {
            serde_json::json!({"type": "object"})
        }
        fn kind(&self) -> crate::tools::ToolKind {
            crate::tools::ToolKind::Read
        }
        fn effect(&self) -> crate::tools::ToolEffect {
            crate::tools::ToolEffect::Read
        }
        async fn call(
            &self,
            _ctx: &crate::tools::ToolContext,
            _args: serde_json::Value,
        ) -> crate::tools::ToolOutput {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            crate::tools::ToolOutput::ok("done")
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::tool_call("c1", "trigger_steer", "{}"),
        ScriptedModel::text("Focusing on Table 2 as requested."),
    ]));
    let mut tools = ToolRegistry::with_builtins();
    tools.register(Arc::new(SleepRead));
    let mut agent = Agent::new(
        model.clone(),
        tools,
        ToolContext::new(dir.path().to_path_buf(), None),
        ApprovalMode::Default,
        AgentConfig::default(),
    );
    let q = agent.steering();
    assert!(
        !q.lock()
            .unwrap()
            .try_inject(vec![ContentPart::text("idle")]),
        "idle agent must reject steering"
    );
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        assert!(q
            .lock()
            .unwrap()
            .try_inject(vec![ContentPart::text("Focus on Table 2")]));
    });
    let store = SessionStore::new(dir.path().join(".s"));
    let mut session = store.create(dir.path(), None).unwrap();
    let rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("Summarize paper")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    let reqs = model.requests.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert!(reqs[1].messages.iter().any(|m| {
        matches!(m, Message::User { content } if format!("{content:?}").contains("Focus on Table 2"))
    }));
}

#[tokio::test]
async fn tiered_tool_invoke_preserves_permissions_and_frozen_prefix() {
    struct DeferredWriteTool(&'static str);
    #[async_trait::async_trait]
    impl Tool for DeferredWriteTool {
        fn name(&self) -> &str {
            self.0
        }
        fn description(&self) -> String {
            "Deferred domain write tool".into()
        }
        fn parameters(&self) -> serde_json::Value {
            serde_json::json!({"type": "object", "properties": {"id": {"type": "string"}}})
        }
        fn kind(&self) -> crate::tools::ToolKind {
            crate::tools::ToolKind::Edit
        }
        fn effect(&self) -> ToolEffect {
            ToolEffect::Write
        }
        async fn call(&self, _ctx: &ToolContext, args: serde_json::Value) -> ToolOutput {
            ToolOutput::ok(format!("mutated {}", args["id"]))
        }
    }

    struct CaptureBroker(Mutex<Vec<(String, ToolEffect)>>);
    #[async_trait::async_trait]
    impl PermissionBroker for CaptureBroker {
        async fn request(&self, req: PermissionRequest) -> PermissionDecision {
            self.0.lock().unwrap().push((req.tool, req.effect));
            PermissionDecision::AllowOnce
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let mut tools = ToolRegistry::with_builtins();
    for i in 0..16 {
        let name: &'static str = Box::leak(format!("paper_extra_{i}").into_boxed_str());
        tools.register(Arc::new(DeferredWriteTool(name)));
    }
    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::tool_call(
            "c1",
            "tool_invoke",
            r#"{"name":"paper_extra_0","arguments":{"id":"p1"}}"#,
        ),
        ScriptedModel::text("Done"),
        ScriptedModel::text("Plan reply"),
    ]));
    let mut agent = Agent::new(
        model.clone(),
        tools,
        ToolContext::new(dir.path().to_path_buf(), None),
        ApprovalMode::Default,
        AgentConfig::default(),
    );
    let store = SessionStore::new(dir.path().join(".s"));
    let mut session = store.create(dir.path(), None).unwrap();
    let rec = Recorder::new();
    let broker = CaptureBroker(Mutex::default());
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("Run extra op")],
            &rec,
            &broker,
            CancellationToken::new(),
        )
        .await
        .unwrap();

    // Switch mode mid-session and ensure the frozen system prompt prefix stays byte-identical.
    agent.set_mode(ApprovalMode::Plan);
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("Now plan")],
            &rec,
            &broker,
            CancellationToken::new(),
        )
        .await
        .unwrap();

    let asked = broker.0.lock().unwrap();
    assert_eq!(
        asked.as_slice(),
        &[("paper_extra_0".to_string(), ToolEffect::Write)]
    );
    let reqs = model.requests.lock().unwrap();
    assert!(reqs[0].tools.iter().any(|t| t.name == "tool_search"));
    assert!(reqs[0].tools.iter().any(|t| t.name == "tool_invoke"));
    assert!(
        reqs[0].tools.iter().all(|t| t.name != "paper_extra_0"),
        "deferred tools must stay out of frozen ModelRequest.tools"
    );
    assert_eq!(
        reqs[0].system, reqs[2].system,
        "system prompt must stay byte-identical across mode switches for KV-cache reuse"
    );
}

#[tokio::test]
async fn undo_restores_modified_and_created_files_and_rewinds_session() {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().join("project");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("draft.tex"), "Initial abstract\n").unwrap();

    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::tool_call("r1", "read", r#"{"path":"draft.tex"}"#),
        ScriptedModel::tool_calls(&[
            (
                "e1",
                "edit",
                r#"{"path":"draft.tex","old_string":"Initial abstract","new_string":"Edited abstract"}"#,
            ),
            (
                "w1",
                "write",
                r#"{"path":"extra.md","content":"Temporary note\n"}"#,
            ),
        ]),
        ScriptedModel::text("Updated draft.tex and added extra.md."),
    ]));
    let mut agent = Agent::new(
        model,
        ToolRegistry::with_builtins(),
        ToolContext::new(work.clone(), None),
        ApprovalMode::AcceptEdits,
        AgentConfig::default(),
    );
    let store = SessionStore::new(dir.path().join("sessions"));
    let mut session = store.create(&work, None).unwrap();
    let rec = Recorder::new();

    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("Edit draft.tex and add extra.md")],
            &rec,
            &StaticBroker(PermissionDecision::AllowOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(work.join("draft.tex")).unwrap(),
        "Edited abstract\n"
    );
    assert!(work.join("extra.md").exists());

    // Skip assertion if git is absent in the test environment.
    if session.latest_active_snapshot().is_none() {
        return;
    }

    let undo_rec = Recorder::new();
    let out = agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("/undo")],
            &undo_rec,
            &StaticBroker(PermissionDecision::AllowOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.stop, TurnStop::EndTurn);
    assert_eq!(
        std::fs::read_to_string(work.join("draft.tex")).unwrap(),
        "Initial abstract\n"
    );
    assert!(!work.join("extra.md").exists());
    assert!(session.transcript().is_empty());
    assert!(undo_rec.text().contains("Restored workspace files"));
}

#[tokio::test]
async fn routes_compaction_and_explore_to_fast_model_and_images_to_vision_helper() {
    let dir = tempfile::tempdir().unwrap();
    // Minimal valid 1x1 PNG file.
    let png_bytes: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8,
        0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    std::fs::write(dir.path().join("plot.png"), png_bytes).unwrap();
    std::fs::write(dir.path().join("note.md"), "Ablation gain: +2.3%").unwrap();

    // Primary model does NOT support images (e.g., text-only reasoning model).
    let primary = Arc::new(
        ScriptedModel::new(vec![
            ScriptedModel::tool_calls(&[
                ("img1", "read", r#"{"path":"plot.png"}"#),
                (
                    "sub1",
                    "task",
                    r#"{"description":"Read note","prompt":"Read note.md"}"#,
                ),
            ]),
            ScriptedModel::text("Observed curve peak 91.4% and +2.3% ablation."),
        ])
        .with_info(crate::llm::ModelInfo::lookup("deepseek-reasoner")),
    );

    // Fast model handles the read-only `task` subagent and `/compact`.
    let fast = Arc::new(
        ScriptedModel::new(vec![
            ScriptedModel::tool_call("f1", "read", r#"{"path":"note.md"}"#),
            ScriptedModel::text("Fast subagent found +2.3% ablation gain."),
            ScriptedModel::text("Fast summary of earlier discussion."),
        ])
        .with_info(crate::llm::ModelInfo::lookup("deepseek-chat")),
    );

    // Vision helper describes `plot.png` for the text-only primary model.
    let vision = Arc::new(
        ScriptedModel::new(vec![ScriptedModel::text(
            "Line plot peaking at 91.4% accuracy at epoch 80.",
        )])
        .with_info(crate::llm::ModelInfo::lookup("gemini-2.5-flash")),
    );

    let mut agent = Agent::new(
        primary.clone(),
        ToolRegistry::with_builtins(),
        ToolContext::new(dir.path().to_path_buf(), None),
        ApprovalMode::Default,
        AgentConfig::default(),
    );
    agent.set_fast_model(Some(fast.clone()));
    agent.set_vision_model(Some(vision.clone()));

    let mut session = Session::ephemeral(dir.path().to_path_buf(), None);
    let rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("Inspect plot.png and note.md")],
            &rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();

    // Vision helper was invoked with the PNG image and injected its analysis for the primary model.
    assert_eq!(vision.requests.lock().unwrap().len(), 1);
    {
        let primary_reqs = primary.requests.lock().unwrap();
        assert_eq!(primary_reqs.len(), 2);
        let second_tool_outputs: String = primary_reqs[1]
            .messages
            .iter()
            .filter_map(|m| match m {
                Message::ToolResult { content, .. } => Some(content.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            second_tool_outputs.contains("<vision_helper_analysis model=\"gemini-2.5-flash\">"),
            "{second_tool_outputs}"
        );
        assert!(second_tool_outputs.contains("91.4% accuracy at epoch 80"));
        assert!(second_tool_outputs.contains("+2.3% ablation gain"));
    }

    // Fast model handled the read-only subagent (2 requests).
    assert_eq!(fast.requests.lock().unwrap().len(), 2);

    // Explicit `/compact` also routes to `fast_model` instead of `primary`.
    let compact_rec = Recorder::new();
    agent
        .run_turn(
            &mut session,
            vec![ContentPart::text("/compact")],
            &compact_rec,
            &StaticBroker(PermissionDecision::RejectOnce),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(fast.requests.lock().unwrap().len(), 3);
    assert!(compact_rec.text().contains("Fast summary"));
}
