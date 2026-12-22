use super::*;
use crate::llm::mock::ScriptedModel;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    ContentBlock, RequestPermissionResponse, SelectedPermissionOutcome,
};
use agent_client_protocol::Channel;

fn options(dir: &Path, model: Arc<ScriptedModel>) -> AcpServerOptions {
    AcpServerOptions {
        default_mode: ApprovalMode::Default,
        host_instructions: None,
        session_dir: Some(dir.join(".sessions")),
        settings: AgentSettings {
            provider: Some("openai".into()),
            model: Some("gpt-4.1".into()),
            ..Default::default()
        },
        model_factory: Arc::new(move |_c: &ModelConfig| Ok(model.clone() as Arc<dyn ModelClient>)),
        discover_models: false,
        generate_titles: false,
        auto_memory: false,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prompt_round_trip_with_permission_and_reload() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::tool_call("c1", "write", r#"{"path":"hello.md","content":"hi\n"}"#),
        ScriptedModel::text("Wrote hello.md"),
    ]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model.clone());
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });

    let updates: Arc<Mutex<Vec<SessionUpdate>>> = Arc::default();
    let permissions: Arc<Mutex<usize>> = Arc::default();
    let (u, p) = (updates.clone(), permissions.clone());
    let cwd = root.clone();
    let session_id = agent_client_protocol::Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                u.lock().unwrap().push(n.update);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |_req: RequestPermissionRequest, responder, _cx| {
                *p.lock().unwrap() += 1;
                responder.respond(RequestPermissionResponse::new(
                    RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(ALLOW_ONCE)),
                ))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(client_end, async move |cx| {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            assert!(init.agent_capabilities.load_session);
            let new = cx
                .send_request(NewSessionRequest::new(cwd.clone()))
                .block_task()
                .await?;
            assert_eq!(
                new.modes.as_ref().unwrap().current_mode_id.0.as_ref(),
                "default"
            );
            let resp = cx
                .send_request(PromptRequest::new(
                    new.session_id.clone(),
                    vec![ContentBlock::from("create hello.md")],
                ))
                .block_task()
                .await?;
            assert_eq!(resp.stop_reason, StopReason::EndTurn);
            Ok(new.session_id.0.to_string())
        })
        .await
        .unwrap();

    assert_eq!(
        std::fs::read_to_string(root.join("hello.md")).unwrap(),
        "hi\n"
    );
    assert_eq!(*permissions.lock().unwrap(), 1);
    let seen = updates.lock().unwrap().clone();
    assert!(seen
        .iter()
        .any(|u| matches!(u, SessionUpdate::ToolCall(t) if t.tool_call_id.0.as_ref() == "c1")));
    assert!(seen
        .iter()
        .any(|u| matches!(u, SessionUpdate::ToolCallUpdate(_))));
    assert!(seen
        .iter()
        .any(|u| matches!(u, SessionUpdate::AgentMessageChunk(_))));
    assert!(seen
        .iter()
        .any(|u| matches!(u, SessionUpdate::SessionInfoUpdate(_))));

    // A fresh connection can load the session and receives the history.
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, Arc::new(ScriptedModel::new(vec![])));
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let replayed: Arc<Mutex<Vec<SessionUpdate>>> = Arc::default();
    let r = replayed.clone();
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                r.lock().unwrap().push(n.update);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(client_end, async move |cx| {
            cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            cx.send_request(LoadSessionRequest::new(session_id.clone(), cwd.clone()))
                .block_task()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    let replayed = replayed.lock().unwrap().clone();
    assert!(matches!(
        replayed.first(),
        Some(SessionUpdate::UserMessageChunk(_))
    ));
    assert!(replayed
        .iter()
        .any(|u| matches!(u, SessionUpdate::ToolCallUpdate(_))));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lists_and_deletes_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![ScriptedModel::text("hi")]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model);
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .connect_with(client_end, async move |cx| {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            assert!(init.agent_capabilities.session_capabilities.list.is_some());
            let new = cx
                .send_request(NewSessionRequest::new(cwd.clone()))
                .block_task()
                .await?;
            cx.send_request(PromptRequest::new(
                new.session_id.clone(),
                vec![ContentBlock::from("Compare ViT and MAE")],
            ))
            .block_task()
            .await?;
            let listed = cx
                .send_request(ListSessionsRequest::new().cwd(cwd.clone()))
                .block_task()
                .await?;
            assert_eq!(listed.sessions.len(), 1);
            assert_eq!(listed.sessions[0].session_id, new.session_id);
            assert_eq!(
                listed.sessions[0].title.as_deref(),
                Some("Compare ViT and MAE")
            );
            // Another directory sees nothing.
            let other = cx
                .send_request(ListSessionsRequest::new().cwd(cwd.join("elsewhere")))
                .block_task()
                .await?;
            assert!(other.sessions.is_empty());
            cx.send_request(DeleteSessionRequest::new(new.session_id.clone()))
                .block_task()
                .await?;
            let listed = cx
                .send_request(ListSessionsRequest::new().cwd(cwd.clone()))
                .block_task()
                .await?;
            assert!(listed.sessions.is_empty());
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn set_mode_switches_to_plan() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![ScriptedModel::text("plan")]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model.clone());
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .connect_with(client_end, async move |cx| {
            cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let new = cx
                .send_request(NewSessionRequest::new(cwd.clone()))
                .block_task()
                .await?;
            cx.send_request(SetSessionModeRequest::new(new.session_id.clone(), "plan"))
                .block_task()
                .await?;
            cx.send_request(PromptRequest::new(
                new.session_id.clone(),
                vec![ContentBlock::from("plan it")],
            ))
            .block_task()
            .await?;
            Ok(())
        })
        .await
        .unwrap();
    let reqs = model.requests.lock().unwrap();
    let has_plan_reminder = reqs[0].messages.iter().any(|m| match m {
        Message::User { content } => content.iter().any(|p| match p {
            ContentPart::Text { text } => text.contains("Plan mode"),
            _ => false,
        }),
        _ => false,
    });
    assert!(
        has_plan_reminder,
        "Plan mode should be delivered in ephemeral <system-reminder> without mutating frozen system prefix"
    );
    assert!(reqs[0].tools.iter().all(|t| t.name != "bash"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn steering_advertised_and_returns_prompt_required_when_idle() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model);
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .connect_with(client_end, async move |cx| {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            assert_eq!(
                init.meta
                    .as_ref()
                    .and_then(|m| m.get("steering"))
                    .and_then(|s| s.get("supported")),
                Some(&serde_json::json!(true))
            );
            let new = cx
                .send_request(NewSessionRequest::new(cwd))
                .block_task()
                .await?;
            let steer_msg = agent_client_protocol::UntypedMessage::new(
                "_session/steering",
                serde_json::json!({
                    "sessionId": new.session_id.to_string(),
                    "prompt": [{"type": "text", "text": "steer while idle"}],
                }),
            )?;
            let resp: serde_json::Value = cx.send_request(steer_msg).block_task().await?;
            assert_eq!(resp["outcome"], "promptRequired");
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forks_session_at_message_cursor_and_reports_turn_usage() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::text("Answer 1"),
        ScriptedModel::text("Answer 2"),
    ]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model);
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    let cursors: Arc<Mutex<Vec<agent_client_protocol::v1::schema::CursorId>>> = Arc::default();
    let cursors_rx = cursors.clone();
    agent_client_protocol::Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                if let SessionUpdate::CursorUpdate(cu) = n.update {
                    cursors_rx.lock().unwrap().push(cu.cursor_id);
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(client_end, async move |cx| {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            assert!(init.agent_capabilities.session_capabilities.fork.is_some());
            assert!(init.agent_capabilities.session_capabilities.close.is_some());

            let new = cx
                .send_request(NewSessionRequest::new(cwd.clone()))
                .block_task()
                .await?;
            let r1 = cx
                .send_request(PromptRequest::new(
                    new.session_id.clone(),
                    vec![ContentBlock::from("First question")],
                ))
                .block_task()
                .await?;
            assert_eq!(r1.usage.expect("turn usage").total_tokens, 15);
            cx.send_request(PromptRequest::new(
                new.session_id.clone(),
                vec![ContentBlock::from("Second question")],
            ))
            .block_task()
            .await?;

            // Load replays 2 user-message cursors; fork right before the 2nd user message.
            cx.send_request(LoadSessionRequest::new(new.session_id.clone(), cwd.clone()))
                .block_task()
                .await?;
            let second_cursor = cursors.lock().unwrap()[1].clone();
            let forked = cx
                .send_request(
                    ForkSessionRequest::new(new.session_id.clone(), cwd.clone())
                        .cursor_id(second_cursor),
                )
                .block_task()
                .await?;
            assert_ne!(forked.session_id, new.session_id);

            cursors.lock().unwrap().clear();
            cx.send_request(LoadSessionRequest::new(
                forked.session_id.clone(),
                cwd.clone(),
            ))
            .block_task()
            .await?;
            assert_eq!(
                cursors.lock().unwrap().len(),
                1,
                "forked session before 2nd turn should contain only the 1st turn"
            );
            cx.send_request(CloseSessionRequest::new(forked.session_id))
                .block_task()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn advertises_slash_commands_and_handles_status_locally() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let skill_dir = root.join(".agentero/skills/lit-review");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: lit-review\ndescription: Summarize papers\n---\nAlways cite evidence.",
    )
    .unwrap();

    let model = Arc::new(ScriptedModel::new(vec![]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model.clone());
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });

    let updates: Arc<Mutex<Vec<SessionUpdate>>> = Arc::default();
    let updates_rx = updates.clone();
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                updates_rx.lock().unwrap().push(n.update);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(client_end, async move |cx| {
            cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let new = cx
                .send_request(NewSessionRequest::new(cwd))
                .block_task()
                .await?;
            let resp = cx
                .send_request(PromptRequest::new(
                    new.session_id,
                    vec![ContentBlock::from("/status")],
                ))
                .block_task()
                .await?;
            assert_eq!(resp.stop_reason, StopReason::EndTurn);
            assert_eq!(resp.usage.expect("zero-token status").total_tokens, 0);
            Ok(())
        })
        .await
        .unwrap();

    assert!(
        model.requests.lock().unwrap().is_empty(),
        "/status should not call the LLM"
    );
    let seen = updates.lock().unwrap();
    let cmds = seen
        .iter()
        .find_map(|u| match u {
            SessionUpdate::AvailableCommandsUpdate(c) => Some(&c.available_commands),
            _ => None,
        })
        .expect("AvailableCommandsUpdate emitted on session/new");
    for expected in [
        "compact",
        "status",
        "clear",
        "init",
        "remember",
        "memory",
        "undo",
        "diff",
        "receipt",
        "tree",
        "lit-review",
        "paper-audit",
        "latex-polish",
        "reproduce",
        "rebuttal",
        "experiment-plan",
        "related-work",
    ] {
        assert!(
            cmds.iter().any(|c| c.name == expected),
            "missing slash command `{expected}` in {cmds:?}"
        );
    }
    assert!(seen.iter().any(|u| matches!(
        u,
        SessionUpdate::AgentMessageChunk(chunk)
            if matches!(&chunk.content, ContentBlock::Text(t) if t.text.contains("Agentero Harness Status"))
    )));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn advertises_and_applies_session_system_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let model = Arc::new(ScriptedModel::new(vec![ScriptedModel::text("ok")]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model.clone());
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .connect_with(client_end, async move |cx| {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            assert!(
                init.agent_capabilities
                    .session_capabilities
                    .system_prompt
                    .is_some(),
                "must advertise sessionCapabilities.systemPrompt"
            );
            let new = cx
                .send_request(
                    NewSessionRequest::new(cwd).system_prompt(SystemPrompt::new(vec![
                        ContentBlock::from("Always reply in Chinese with NeurIPS notation."),
                    ])),
                )
                .block_task()
                .await?;
            cx.send_request(PromptRequest::new(
                new.session_id,
                vec![ContentBlock::from("hello")],
            ))
            .block_task()
            .await?;
            Ok(())
        })
        .await
        .unwrap();

    let reqs = model.requests.lock().unwrap();
    assert!(
        reqs[0]
            .system
            .contains("Always reply in Chinese with NeurIPS notation."),
        "{}",
        reqs[0].system
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn injects_active_viewport_context_into_ephemeral_reminder_and_triggers_path_rules() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let rules_dir = root.join(".agentero/rules");
    std::fs::create_dir_all(&rules_dir).unwrap();
    std::fs::write(
        rules_dir.join("latex.md"),
        "---\nname: LaTeX Rule\npaths: [\"*.tex\"]\n---\nAlways use \\cref for sections.\n",
    )
    .unwrap();

    let model = Arc::new(ScriptedModel::new(vec![
        ScriptedModel::text("Turn 1"),
        ScriptedModel::text("Turn 2"),
    ]));
    let (server_end, client_end) = Channel::duplex();
    let opts = options(&root, model.clone());
    tokio::spawn(async move {
        let _ = serve(server_end, opts).await;
    });
    let cwd = root.clone();
    agent_client_protocol::Client
        .v1()
        .connect_with(client_end, async move |cx| {
            cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let new = cx
                .send_request(NewSessionRequest::new(cwd))
                .block_task()
                .await?;
            let meta = serde_json::from_value(serde_json::json!({
                "agentero": {
                    "activeContext": {
                        "surface": "quick_chat",
                        "anchors": [{
                            "kind": "selection",
                            "filePath": "sections/method.tex",
                            "page": 6,
                            "lineFrom": 40,
                            "lineTo": 52,
                            "quote": "Theorem 2 bounds the variance."
                        }]
                    }
                }
            }))
            .ok();
            cx.send_request(
                PromptRequest::new(
                    new.session_id.clone(),
                    vec![ContentBlock::from("Derive this theorem.")],
                )
                .meta(meta),
            )
            .block_task()
            .await?;
            cx.send_request(PromptRequest::new(
                new.session_id,
                vec![ContentBlock::from("Thanks!")],
            ))
            .block_task()
            .await?;
            Ok(())
        })
        .await
        .unwrap();

    let reqs = model.requests.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    // System prefix stays byte-identical across turns (100% KV-cache invariant).
    assert_eq!(reqs[0].system, reqs[1].system);
    // Turn 1 carries active viewport AND path-scoped `.tex` rule in `<system-reminder>`.
    let msg0 = format!("{:?}", reqs[0].messages);
    assert!(
        msg0.contains("Active desktop viewport (quick_chat)"),
        "{msg0}"
    );
    assert!(msg0.contains("sections/method.tex"), "{msg0}");
    assert!(msg0.contains("Theorem 2 bounds the variance."), "{msg0}");
    assert!(msg0.contains("Always use \\\\cref for sections."), "{msg0}");
}
