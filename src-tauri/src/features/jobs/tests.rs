use super::cancel::*;
use super::scheduler::*;
use super::types::*;
use super::*;
use std::path::PathBuf;

fn renderer(label: &str) -> RendererId {
    RendererId {
        label: label.into(),
        instance: "webview".into(),
    }
}

fn vault(name: &str) -> PathBuf {
    PathBuf::from(format!("/tmp/agentero-job-center-{name}"))
}

#[tokio::test]
async fn enqueue_dedupes_active_job() {
    let center = JobCenter::new();
    let first = center
        .enqueue_parse_refs(vault("dedupe"), "papers/a", JobLane::Normal, false)
        .await;
    let duplicate = center
        .enqueue_parse_refs(vault("dedupe"), "papers/a", JobLane::Normal, false)
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(center.list(None, None).await.len(), 1);
}

#[tokio::test]
async fn snapshot_keeps_the_raw_caller_vault_as_vault_id() {
    // A real directory so canonicalization actually rewrites the input
    // (drops the trailing separator; macOS resolves the temp symlink, and
    // Windows additionally adds the `\\?\` prefix). `vault_id` must keep
    // the caller's string verbatim — frontend filtering compares it with
    // `getVaultPath()`.
    let dir = std::env::temp_dir().join("agentero-job-vault-id-test");
    std::fs::create_dir_all(&dir).expect("create temp vault dir");
    let raw = format!("{}{}", dir.display(), std::path::MAIN_SEPARATOR);
    let center = JobCenter::new();
    let first = center
        .enqueue_parse_refs(PathBuf::from(&raw), "papers/a", JobLane::Normal, false)
        .await;
    assert_eq!(first.vault_id, raw);
    assert_ne!(first.vault_path, raw);

    // Dedupe still keys on the canonical path: re-enqueueing with the
    // other spelling returns the same job.
    let second = center
        .enqueue_parse_refs(dir.clone(), "papers/a", JobLane::Normal, false)
        .await;
    assert_eq!(first.id, second.id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn enqueue_dedupes_active_parse_body_job() {
    let center = JobCenter::new();
    let first = center
        .enqueue_parse_body(
            vault("dedupe-body"),
            "papers/a",
            JobLane::Normal,
            false,
            None,
        )
        .await;
    let duplicate = center
        .enqueue_parse_body(
            vault("dedupe-body"),
            "papers/a",
            JobLane::Normal,
            false,
            None,
        )
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::ParseBody);
    assert_eq!(first.fingerprint, "parseBody:v1:force:false");
    assert_eq!(center.list(None, None).await.len(), 1);
}

#[tokio::test]
async fn completed_job_releases_dedupe_key() {
    let center = JobCenter::new();
    let first = center
        .enqueue_parse_refs(vault("release"), "papers/a", JobLane::Normal, false)
        .await;

    center.mark_succeeded_for_test(&first.id).await;

    let next = center
        .enqueue_parse_refs(vault("release"), "papers/a", JobLane::Normal, false)
        .await;
    assert_ne!(first.id, next.id);
}

#[tokio::test]
async fn focus_promotes_matching_paper_jobs() {
    let center = JobCenter::new();
    let vault = vault("focus");
    let target = center
        .enqueue_parse_refs(vault.clone(), "papers/a", JobLane::Normal, false)
        .await;
    center
        .enqueue_parse_refs(vault.clone(), "papers/b", JobLane::Normal, false)
        .await;

    let promoted = center.promote_paper(&vault, "papers/a").await;

    assert_eq!(promoted.len(), 1);
    assert_eq!(promoted[0].id, target.id);
    assert_eq!(promoted[0].lane, JobLane::Focus);
    assert_eq!(
        center.next_queued_for_test().await.as_deref(),
        Some(target.id.as_str())
    );
}

#[tokio::test]
async fn list_filters_by_vault_and_path() {
    let center = JobCenter::new();
    let vault_a = vault("list-a");
    let vault_b = vault("list-b");
    center
        .enqueue_parse_refs(vault_a.clone(), "papers/a", JobLane::Normal, false)
        .await;
    center
        .enqueue_parse_refs(vault_a.clone(), "papers/b", JobLane::Normal, false)
        .await;
    center
        .enqueue_parse_refs(vault_b.clone(), "papers/a", JobLane::Normal, false)
        .await;

    assert_eq!(center.list(Some(&vault_a), None).await.len(), 2);
    let filtered = center.list(Some(&vault_a), Some("papers/a")).await;
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].paper_path.as_deref(), Some("papers/a"));
}

#[tokio::test]
async fn cancel_marks_queued_job_cancelled() {
    let center = JobCenter::new();
    let job = center
        .enqueue_parse_refs(vault("cancel"), "papers/a", JobLane::Normal, false)
        .await;

    assert!(center.cancel(&job.id).await.is_some());
    let jobs = center.list(None, Some("papers/a")).await;
    assert_eq!(jobs[0].state, JobState::Cancelled);
}

#[tokio::test]
async fn cancel_for_paper_cancels_matching_and_nested_jobs() {
    let center = JobCenter::new();
    let vault = vault("cancel-paper");
    center
        .enqueue_parse_refs(vault.clone(), "papers/a", JobLane::Normal, false)
        .await;
    center
        .enqueue_parse_body(vault.clone(), "papers/a", JobLane::Normal, false, None)
        .await;
    center
        .enqueue_parse_refs(vault.clone(), "papers/a/sub", JobLane::Normal, false)
        .await;
    let sibling = center
        .enqueue_parse_refs(vault.clone(), "papers/ab", JobLane::Normal, false)
        .await;
    let other = center
        .enqueue_parse_refs(vault.clone(), "papers/b", JobLane::Normal, false)
        .await;

    let cancelled = center.cancel_for_paper(&vault, "papers/a").await;
    assert_eq!(cancelled.len(), 3);
    assert!(cancelled.iter().all(|job| job.state == JobState::Cancelled));

    assert_eq!(
        center.snapshot(&sibling.id).await.unwrap().state,
        JobState::Queued
    );
    assert_eq!(
        center.snapshot(&other.id).await.unwrap().state,
        JobState::Queued
    );
    // Idempotent: nothing left to cancel for that paper.
    assert!(center.cancel_for_paper(&vault, "papers/a").await.is_empty());
}

#[tokio::test]
async fn cancel_for_vault_cancels_only_matching_active_jobs() {
    let center = JobCenter::new();
    let vault_a = vault("cancel-vault-a");
    let vault_b = vault("cancel-vault-b");
    let a = center
        .enqueue_parse_refs(vault_a.clone(), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_parse_refs(vault_b.clone(), "papers/b", JobLane::Normal, false)
        .await;
    assert_eq!(a.state, JobState::Queued);
    assert_eq!(b.state, JobState::Queued);

    let cancelled = center.cancel_for_vault(&vault_a).await;
    assert_eq!(cancelled.len(), 1);
    assert_eq!(cancelled[0].vault_path, vault_a.to_string_lossy());
    assert_eq!(cancelled[0].state, JobState::Cancelled);
    assert_eq!(
        center.snapshot(&b.id).await.expect("other job").state,
        JobState::Queued
    );
}

#[test]
fn dependency_policy_shape_round_trips() {
    let settled = serde_json::to_value(DepPolicy::AllSettled).unwrap();
    let succeeded = serde_json::to_value(DepPolicy::AllSucceeded).unwrap();
    assert_eq!(settled, serde_json::json!("allSettled"));
    assert_eq!(succeeded, serde_json::json!("allSucceeded"));
}

#[tokio::test]
async fn try_start_returns_ready_when_no_deps() {
    let center = JobCenter::new();
    let id = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault("try-start-no-deps"),
            "papers/a",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    match center.try_start(&id.0).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }
}

#[tokio::test]
async fn try_start_waits_when_dependency_pending() {
    let center = JobCenter::new();
    let vault = vault("try-start-pending");
    let dep = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault.clone(),
            "papers/dep",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    let dependent = center
        .enqueue_for_test(
            JobKind::ParseBody,
            vault,
            "papers/a",
            vec![dep],
            DepPolicy::AllSucceeded,
        )
        .await;
    match center.try_start(&dependent.0).await {
        StartOutcome::Waiting => {}
        other => panic!("expected Waiting, got {other:?}"),
    }
    assert_eq!(
        center.state_for_test(&dependent.0).await,
        Some(JobState::Queued)
    );
}

#[tokio::test]
async fn try_start_skips_when_all_succeeded_policy_hits_failed_dependency() {
    let center = JobCenter::new();
    let vault = vault("try-start-unreachable");
    let dep = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault.clone(),
            "papers/dep",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    center
        .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
        .await;
    let dependent = center
        .enqueue_for_test(
            JobKind::ParseBody,
            vault,
            "papers/a",
            vec![dep],
            DepPolicy::AllSucceeded,
        )
        .await;
    match center.try_start(&dependent.0).await {
        StartOutcome::Skipped(snapshot) => {
            assert_eq!(snapshot.state, JobState::Skipped);
        }
        other => panic!("expected Skipped, got {other:?}"),
    }
}

#[tokio::test]
async fn try_start_ready_when_all_settled_policy_hits_failed_dependency() {
    let center = JobCenter::new();
    let vault = vault("try-start-all-settled");
    let dep = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault.clone(),
            "papers/dep",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    center
        .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
        .await;
    let dependent = center
        .enqueue_for_test(
            JobKind::ParseBody,
            vault,
            "papers/a",
            vec![dep],
            DepPolicy::AllSettled,
        )
        .await;
    match center.try_start(&dependent.0).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }
}

#[tokio::test]
async fn finish_wakes_ready_dependent_job() {
    let center = JobCenter::new();
    let vault = vault("wake-ready");
    let dep = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault.clone(),
            "papers/dep",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    let dependent = center
        .enqueue_for_test(
            JobKind::ParseBody,
            vault,
            "papers/a",
            vec![dep.clone()],
            DepPolicy::AllSucceeded,
        )
        .await;

    center.mark_succeeded_for_test(&dep.0).await;
    let woken = center.wake_dependents(&dep.0).await;

    assert_eq!(woken.len(), 1);
    match &woken[0] {
        StartOutcome::Started(started) => {
            assert_eq!(started.snapshot.kind, JobKind::ParseBody);
            assert_eq!(started.snapshot.id, dependent.0);
        }
        other => panic!("expected Started, got {other:?}"),
    }
    assert_eq!(
        center.state_for_test(&dependent.0).await,
        Some(JobState::Running)
    );
}

#[tokio::test]
async fn finish_skips_dependent_when_dependency_failed_under_all_succeeded() {
    let center = JobCenter::new();
    let vault = vault("wake-skip");
    let dep = center
        .enqueue_for_test(
            JobKind::ParseRefs,
            vault.clone(),
            "papers/dep",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    let dependent = center
        .enqueue_for_test(
            JobKind::ParseBody,
            vault,
            "papers/a",
            vec![dep.clone()],
            DepPolicy::AllSucceeded,
        )
        .await;

    center
        .finish(&dep.0, JobState::Failed, None, Some("failed"), None)
        .await;
    let woken = center.wake_dependents(&dep.0).await;

    assert_eq!(woken.len(), 1);
    match &woken[0] {
        StartOutcome::Skipped(snapshot) => assert_eq!(snapshot.state, JobState::Skipped),
        other => panic!("expected Skipped, got {other:?}"),
    }
    assert_eq!(
        center.state_for_test(&dependent.0).await,
        Some(JobState::Skipped)
    );
}

#[tokio::test]
async fn enqueue_dedupes_active_layout_analyze_job() {
    let center = JobCenter::new();
    let first = center
        .enqueue_layout_analyze(vault("dedupe-layout"), "papers/a", JobLane::Normal, false)
        .await;
    let duplicate = center
        .enqueue_layout_analyze(vault("dedupe-layout"), "papers/a", JobLane::Normal, false)
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::LayoutAnalyze);
    assert_eq!(first.fingerprint, "layoutAnalyze:v1:force:false");
    assert_eq!(center.list(None, None).await.len(), 1);
}

#[tokio::test]
async fn layout_analyze_job_report_updates_progress_and_state() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-report"), "papers/a", JobLane::Normal, false)
        .await;
    match center.try_start(&snapshot.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }

    let reported = center
        .job_report(
            &snapshot.id,
            Some(42.0),
            Some("analyzing".into()),
            None,
            None,
        )
        .await
        .expect("report returned snapshot");
    assert_eq!(reported.progress, Some(42.0));
    assert_eq!(reported.phase.as_deref(), Some("analyzing"));
    assert_eq!(reported.state, JobState::Running);

    let terminal = center
        .job_report(
            &snapshot.id,
            Some(100.0),
            Some("completed".into()),
            None,
            Some(JobState::Succeeded),
        )
        .await
        .expect("terminal report returned snapshot");
    assert_eq!(terminal.state, JobState::Succeeded);
    assert_eq!(terminal.progress, Some(100.0));
}

#[tokio::test]
async fn layout_analyze_job_report_terminal_frees_concurrency_slot() {
    let center = JobCenter::new();
    let a = center
        .enqueue_layout_analyze(vault("report-free-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_layout_analyze(vault("report-free-b"), "papers/b", JobLane::Normal, false)
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected first Started, got {other:?}"),
    }
    match center.try_start(&b.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected second Waiting at cap, got {other:?}"),
    }
    assert_eq!(
        center.running_count_for_test(JobKind::LayoutAnalyze).await,
        1
    );

    // Production path: the renderer reports succeeded, then the runner
    // calls finish(). finish() must not be the only place that frees the slot.
    center
        .job_report(
            &a.id,
            Some(100.0),
            Some("completed".into()),
            None,
            Some(JobState::Succeeded),
        )
        .await
        .expect("terminal report");
    assert_eq!(
        center.running_count_for_test(JobKind::LayoutAnalyze).await,
        0
    );

    center
        .finish(
            &a.id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await;
    assert_eq!(
        center.running_count_for_test(JobKind::LayoutAnalyze).await,
        0
    );
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started after terminal report freed the slot, got {other:?}"),
    }
}

#[tokio::test]
async fn layout_analyze_job_report_fails_and_sets_error() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-fail"), "papers/a", JobLane::Normal, false)
        .await;
    center.try_start(&snapshot.id).await;

    let reported = center
        .job_report(
            &snapshot.id,
            None,
            None,
            Some("onnx failed".into()),
            Some(JobState::Failed),
        )
        .await
        .expect("failed report returned snapshot");
    assert_eq!(reported.state, JobState::Failed);
    assert_eq!(reported.error.as_deref(), Some("onnx failed"));
}

#[tokio::test]
async fn layout_analyze_job_report_cancelled() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-cancel"), "papers/a", JobLane::Normal, false)
        .await;
    center.try_start(&snapshot.id).await;

    let reported = center
        .job_report(
            &snapshot.id,
            None,
            Some("cancelled".into()),
            None,
            Some(JobState::Cancelled),
        )
        .await
        .expect("cancelled report returned snapshot");
    assert_eq!(reported.state, JobState::Cancelled);
}

#[tokio::test]
async fn layout_analyze_job_report_ignored_when_not_running() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-ignore"), "papers/a", JobLane::Normal, false)
        .await;
    assert!(center
        .job_report(&snapshot.id, Some(50.0), None, None, None)
        .await
        .is_none());

    center.try_start(&snapshot.id).await;
    center
        .finish(&snapshot.id, JobState::Failed, None, Some("failed"), None)
        .await;
    assert!(center
        .job_report(&snapshot.id, Some(75.0), None, None, None)
        .await
        .is_none());
}

#[tokio::test]
async fn layout_analyze_job_waits_for_terminal_state() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-wait"), "papers/a", JobLane::Normal, false)
        .await;
    center.try_start(&snapshot.id).await;

    let reporter = center.handle();
    let id = snapshot.id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        reporter
            .job_report(&id, None, None, None, Some(JobState::Succeeded))
            .await;
    });

    let terminal = center
        .wait_for_terminal(&snapshot.id, std::time::Duration::from_secs(5))
        .await;
    assert_eq!(terminal, Some(JobState::Succeeded));
}

#[tokio::test]
async fn layout_analyze_job_times_out_waiting_for_terminal_state() {
    let center = JobCenter::new();
    let snapshot = center
        .enqueue_layout_analyze(vault("layout-timeout"), "papers/a", JobLane::Normal, false)
        .await;
    center.try_start(&snapshot.id).await;

    let terminal = center
        .wait_for_terminal(&snapshot.id, std::time::Duration::from_millis(100))
        .await;
    assert_eq!(terminal, None);
}

#[tokio::test]
async fn layout_analyze_concurrency_cap_is_one() {
    let center = JobCenter::new();
    let a = center
        .enqueue_layout_analyze(vault("conc-layout-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_layout_analyze(vault("conc-layout-b"), "papers/b", JobLane::Normal, false)
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected first Started, got {other:?}"),
    }
    // LayoutAnalyze cap is 1: the second stays queued while the first runs.
    match center.try_start(&b.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected second Waiting at cap, got {other:?}"),
    }

    center
        .finish(
            &a.id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await;
    // Slot freed: the queued job can now start.
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started after slot freed, got {other:?}"),
    }
}

#[tokio::test]
async fn layout_analyze_paddle_backend_respects_remote_concurrency_cap() {
    let center = JobCenter::new();
    center.apply_layout_backend("paddle", 2).await;
    let a = center
        .enqueue_layout_analyze(vault("paddle-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_layout_analyze(vault("paddle-b"), "papers/b", JobLane::Normal, false)
        .await;
    let c = center
        .enqueue_layout_analyze(vault("paddle-c"), "papers/c", JobLane::Normal, false)
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected first Started, got {other:?}"),
    }
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected paddle jobs to start in parallel, got {other:?}"),
    }
    match center.try_start(&c.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected third paddle job waiting at cap 2, got {other:?}"),
    }
    assert_eq!(
        center.running_count_for_test(JobKind::LayoutAnalyze).await,
        2
    );

    center.apply_layout_backend("paddle", 3).await;
    match center.try_start(&c.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected third paddle job to start at cap 3, got {other:?}"),
    }

    center.apply_layout_backend("local", 3).await;
    let d = center
        .enqueue_layout_analyze(vault("paddle-d"), "papers/d", JobLane::Normal, false)
        .await;
    match center.try_start(&d.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected local cap to apply after switch, got {other:?}"),
    }
}

#[tokio::test]
async fn parse_refs_concurrency_cap_is_two() {
    let center = JobCenter::new();
    let a = center
        .enqueue_parse_refs(vault("conc-refs-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_parse_refs(vault("conc-refs-b"), "papers/b", JobLane::Normal, false)
        .await;
    let c = center
        .enqueue_parse_refs(vault("conc-refs-c"), "papers/c", JobLane::Normal, false)
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected a Started, got {other:?}"),
    }
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected b Started, got {other:?}"),
    }
    // ParseRefs cap is 2: the third stays queued.
    match center.try_start(&c.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected c Waiting at cap, got {other:?}"),
    }

    center
        .finish(
            &a.id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await;
    match center.try_start(&c.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected c Started after slot freed, got {other:?}"),
    }
}

#[tokio::test]
async fn concurrency_slots_are_independent_per_kind() {
    let center = JobCenter::new();
    let layout = center
        .enqueue_layout_analyze(vault("conc-mix"), "papers/a", JobLane::Normal, false)
        .await;
    let refs = center
        .enqueue_parse_refs(vault("conc-mix"), "papers/a", JobLane::Normal, false)
        .await;

    // Different kinds do not share slots.
    match center.try_start(&layout.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected layout Started, got {other:?}"),
    }
    match center.try_start(&refs.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected refs Started alongside layout, got {other:?}"),
    }
}

#[tokio::test]
async fn cancel_running_job_frees_slot_and_keeps_terminal_state() {
    let center = JobCenter::new();
    let a = center
        .enqueue_layout_analyze(vault("cancel-run-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_layout_analyze(vault("cancel-run-b"), "papers/b", JobLane::Normal, false)
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected a Started, got {other:?}"),
    }
    match center.try_start(&b.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected b Waiting at cap, got {other:?}"),
    }

    // Cancel the running job: it becomes Cancelled and frees its slot.
    assert!(center.cancel(&a.id).await.is_some());
    assert_eq!(
        center.state_for_test(&a.id).await,
        Some(JobState::Cancelled)
    );
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected b Started after cancel freed the slot, got {other:?}"),
    }

    // A late finish() from the runner must not overwrite the Cancelled state.
    center
        .finish(&a.id, JobState::Failed, None, Some("failed"), None)
        .await;
    assert_eq!(
        center.state_for_test(&a.id).await,
        Some(JobState::Cancelled)
    );
}

#[tokio::test]
async fn enqueue_dedupes_active_download_assets_job() {
    let center = JobCenter::new();
    let first = center
        .enqueue_download_assets(vault("dedupe-dl"), "papers/a", JobLane::Normal, false)
        .await;
    let duplicate = center
        .enqueue_download_assets(vault("dedupe-dl"), "papers/a", JobLane::Normal, false)
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::DownloadAssets);
    assert_eq!(first.fingerprint, "downloadAssets:v1:force:false");
    assert_eq!(center.list(None, None).await.len(), 1);
}

/// Import jobs dedupe on their `params` payload: the same source (URL /
/// identifier) collapses to one active job, a different source does not.
#[tokio::test]
async fn enqueue_dedupes_import_job_by_params() {
    let center = JobCenter::new();
    let vault = vault("dedupe-import");
    let params_a =
        serde_json::json!({ "mode": "lookup", "text": "https://arxiv.org/abs/1706.03762" });
    let first = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::Import,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(params_a.clone()),
        )
        .await;
    let duplicate = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::Import,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(params_a),
        )
        .await;
    let other = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::Import,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "mode": "lookup", "text": "10.1234/xyz" })),
        )
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::Import);
    assert_eq!(first.host, ExecHost::Renderer);
    assert!(first
        .fingerprint
        .starts_with("import:v1:force:false:params:"));
    assert_ne!(first.id, other.id);
    assert_eq!(center.list(None, None).await.len(), 2);
}

/// The `Import` cap defaults to 3 and is re-applied from the settings value;
/// a freed slot lets the queued import start.
#[tokio::test]
async fn import_concurrency_cap_gates_queue() {
    let center = JobCenter::new();
    center.apply_import_concurrency(1).await;
    let vault = vault("conc-import");
    let a = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::Import,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "mode": "lookup", "text": "a" })),
        )
        .await;
    let b = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::Import,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "mode": "lookup", "text": "b" })),
        )
        .await;

    match center.try_start(&a.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected a Started, got {other:?}"),
    }
    match center.try_start(&b.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected b Waiting at cap, got {other:?}"),
    }

    center
        .job_report(&a.id, Some(100.0), None, None, Some(JobState::Succeeded))
        .await;
    match center.try_start(&b.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected b Started after slot freed, got {other:?}"),
    }
}

/// The layout-model download is a global Host job: every trigger shares
/// the empty vault/paper scope, so concurrent re-triggers collapse into
/// one active job.
#[tokio::test]
async fn enqueue_dedupes_model_download_job_globally() {
    let center = JobCenter::new();
    let first = center.enqueue_model_download(JobLane::Normal, false).await;
    let duplicate = center.enqueue_model_download(JobLane::Normal, false).await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::ModelDownload);
    assert_eq!(first.host, ExecHost::Host);
    assert_eq!(first.fingerprint, "modelDownload:v1:force:false");
    assert_eq!(first.paper_path, None);
    assert_eq!(center.list(None, None).await.len(), 1);

    // Settled jobs release the key: a later trigger starts a fresh job.
    center.mark_succeeded_for_test(&first.id).await;
    let next = center.enqueue_model_download(JobLane::Normal, false).await;
    assert_ne!(next.id, first.id);
}

/// Bulk metadata refresh is renderer-executed and dedupes on its paper
/// list: the same selection collapses, a distinct selection does not.
#[tokio::test]
async fn enqueue_dedupes_metadata_refresh_job_by_params() {
    let center = JobCenter::new();
    let vault = vault("metadata-refresh");
    let params_a = serde_json::json!({ "papers": [{ "path": "papers/a", "query": "10.1/x" }] });
    let first = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::MetadataRefresh,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(params_a.clone()),
        )
        .await;
    let duplicate = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::MetadataRefresh,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(params_a),
        )
        .await;
    let other = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::MetadataRefresh,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "papers": [{ "path": "papers/b", "query": "10.1/y" }] })),
        )
        .await;

    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.kind, JobKind::MetadataRefresh);
    assert_eq!(first.host, ExecHost::Renderer);
    assert!(first
        .fingerprint
        .starts_with("metadataRefresh:v1:force:false:params:"));
    assert_ne!(first.id, other.id);

    // Cap 1: the distinct selection waits while the first batch runs.
    match center.try_start(&first.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }
    match center.try_start(&other.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected the second batch Waiting at cap 1, got {other:?}"),
    }
}

/// Library import and export are distinct jobs (`params.op`), both
/// renderer-executed; a re-triggered op dedupes.
#[tokio::test]
async fn library_io_jobs_dedupe_per_op() {
    let center = JobCenter::new();
    let vault = vault("library-io");
    let export = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::LibraryIo,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "op": "export" })),
        )
        .await;
    let export_again = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::LibraryIo,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "op": "export" })),
        )
        .await;
    let import = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::LibraryIo,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            Some(serde_json::json!({ "op": "import" })),
        )
        .await;

    assert_eq!(export.id, export_again.id);
    assert_ne!(export.id, import.id);
    assert_eq!(export.kind, JobKind::LibraryIo);
    assert_eq!(export.host, ExecHost::Renderer);
    assert!(export
        .fingerprint
        .starts_with("libraryIo:v1:force:false:params:"));

    let citing = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::CitingScan,
            vault.clone(),
            None,
            JobLane::Normal,
            false,
            None,
        )
        .await;
    assert_eq!(citing.kind, JobKind::CitingScan);
    assert_eq!(citing.host, ExecHost::Renderer);
    assert_eq!(citing.fingerprint, "citingScan:v1:force:false");
    let citing_again = center
        .enqueue_window_job(
            renderer("a"),
            JobKind::CitingScan,
            vault,
            None,
            JobLane::Normal,
            false,
            None,
        )
        .await;
    assert_eq!(citing.id, citing_again.id);
}

/// A panicked runner task surfaces as a join error, exactly how the
/// `run_started` supervisor detects it; the crash path must settle the job
/// `Failed`, free the per-kind slot and the dedupe key, and drop the
/// cancel-token entry.
#[tokio::test]
async fn crashed_runner_settles_failed_and_frees_slot_and_key() {
    let center = JobCenter::new();
    let job = center
        .enqueue_parse_refs(vault("panic-settle"), "papers/a", JobLane::Normal, false)
        .await;
    match center.try_start(&job.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }
    assert_eq!(center.running_count_for_test(JobKind::ParseRefs).await, 1);
    assert_eq!(center.cancel_token_count_for_test().await, 1);

    let join = tauri::async_runtime::spawn(async { panic!("runner boom") }).await;
    let err = match join {
        Err(err) => err,
        Ok(()) => panic!("expected the spawned panic to surface as a join error"),
    };
    let snapshot = center
        .settle_crashed_runner(&job.id, &err)
        .await
        .expect("crash settle returned the terminal snapshot");

    assert_eq!(snapshot.state, JobState::Failed);
    assert!(snapshot
        .error
        .as_deref()
        .is_some_and(|error| error.contains("job runner crashed")));
    assert_eq!(center.running_count_for_test(JobKind::ParseRefs).await, 0);
    assert_eq!(center.cancel_token_count_for_test().await, 0);

    // Dedupe key released: re-enqueue creates a fresh job (not the ghost
    // snapshot of the crashed one) and the freed slot lets it start.
    let next = center
        .enqueue_parse_refs(vault("panic-settle"), "papers/a", JobLane::Normal, false)
        .await;
    assert_ne!(next.id, job.id);
    assert_eq!(next.state, JobState::Queued);
    match center.try_start(&next.id).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected the successor to start, got {other:?}"),
    }
}

/// Cancel of a running job must signal the runner through the job's own
/// token — including the task-id polling surface the deep business code
/// uses — and leave no cancel state behind once the runner exits.
#[tokio::test]
async fn cancel_running_job_signals_token_and_cleans_up_on_exit() {
    let center = JobCenter::new();
    let task_id = "cancel-registry-task";
    let job = center
        .enqueue_parse_body(
            vault("cancel-token"),
            "papers/a",
            JobLane::Normal,
            false,
            Some(task_id.to_string()),
        )
        .await;
    let started = match center.try_start(&job.id).await {
        StartOutcome::Started(started) => started,
        other => panic!("expected Started, got {other:?}"),
    };
    let token = started.cancel_token.clone();
    let registration = task_cancel_token(task_id).unwrap();
    assert!(!token.is_cancelled());
    assert!(!is_task_cancelled(task_id));

    let pending = center.request_cancel(&job.id).await.unwrap();
    assert_eq!(pending.phase.as_deref(), Some("cancelling"));
    assert_eq!(pending.state, JobState::Running);
    assert_eq!(center.cancel_token_count_for_test().await, 1);
    assert!(center
        .job_report(&job.id, Some(10.), None, None, None)
        .await
        .is_none());
    assert!(center
        .finish(&job.id, JobState::Cancelled, None, Some("cancelled"), None)
        .await
        .is_some());
    assert!(token.is_cancelled());
    assert!(is_task_cancelled(task_id));
    assert_eq!(center.cancel_token_count_for_test().await, 0);

    // The command can outlive the renderer that started it.
    drop(started);
    assert!(is_task_cancelled(task_id));
    drop(registration);
    assert!(!is_task_cancelled(task_id));
}

/// A job reusing the task id (and even the same dedupe key) of a
/// cancelled/crashed predecessor must start with a fresh, uncancelled
/// token and a clean polling surface.
#[tokio::test]
async fn reused_task_id_is_not_poisoned_by_cancelled_or_crashed_job() {
    let center = JobCenter::new();
    let vault = vault("reuse-id");
    let task_id = "shared-task-id";

    // First run: cancelled mid-flight, then the runner exits.
    let first = center
        .enqueue_parse_body(
            vault.clone(),
            "papers/a",
            JobLane::Normal,
            false,
            Some(task_id.to_string()),
        )
        .await;
    let mut started_first = match center.try_start(&first.id).await {
        StartOutcome::Started(started) => started,
        other => panic!("expected Started, got {other:?}"),
    };
    assert!(center.cancel(&first.id).await.is_some());
    assert!(is_task_cancelled(task_id));

    // Second run reuses the task id and the dedupe key of the cancelled
    // job: it must get a new id and a fresh, uncancelled token.
    let second = center
        .enqueue_parse_body(
            vault.clone(),
            "papers/a",
            JobLane::Normal,
            false,
            Some(task_id.to_string()),
        )
        .await;
    assert_ne!(second.id, first.id);
    // The previous worker exits before a new ParseBody permit is available.
    drop(started_first.permit.take());
    let started_second = match center.try_start(&second.id).await {
        StartOutcome::Started(started) => started,
        other => panic!("expected Started, got {other:?}"),
    };
    assert!(!started_second.cancel_token.is_cancelled());
    drop(started_first);
    assert!(task_cancel_token(task_id).is_some());
    assert!(!is_task_cancelled(task_id));

    // A crash of the second runner also leaves no cancel state behind.
    let join = tauri::async_runtime::spawn(async { panic!("runner boom") }).await;
    let err = join.expect_err("spawned panic surfaces as a join error");
    let snapshot = center
        .settle_crashed_runner(&second.id, &err)
        .await
        .expect("crash settle returned the terminal snapshot");
    assert_eq!(snapshot.state, JobState::Failed);
    drop(started_second);
    assert!(!is_task_cancelled(task_id));
    assert_eq!(center.cancel_token_count_for_test().await, 0);
}

#[tokio::test]
async fn has_active_job_of_kind_matches_queued_or_running_only() {
    let center = JobCenter::new();
    let vault = vault("active-job");
    let path = "papers/test-paper";

    assert!(
        !center
            .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
            .await
    );

    let snap = center
        .enqueue_recognize_metadata(vault.clone(), path, JobLane::Normal, false)
        .await;
    assert!(
        center
            .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
            .await
    );
    assert!(
        !center
            .has_active_job_of_kind(&vault, path, JobKind::LayoutAnalyze)
            .await
    );
    assert!(
        !center
            .has_active_job_of_kind(&vault, "papers/other", JobKind::RecognizeMetadata)
            .await
    );

    center.cancel(&snap.id).await;
    assert!(
        !center
            .has_active_job_of_kind(&vault, path, JobKind::RecognizeMetadata)
            .await
    );
}

#[tokio::test]
async fn layout_pipeline_queues_translate_behind_analysis() {
    let center = JobCenter::new();
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            vault("pipeline"),
            "papers/a",
            JobLane::Normal,
            false,
            true,
        )
        .await;
    let translate = translate.expect("dependent translate job");
    assert_eq!(layout.kind, JobKind::LayoutAnalyze);
    assert_eq!(translate.kind, JobKind::LayoutTranslate);
    assert_eq!(translate.depends_on, vec![layout.id.clone()]);
    assert_eq!(translate.dep_policy, DepPolicy::AllSucceeded);
    // Both execute in the renderer; the dependent job only starts once the
    // layout sidecar exists.
    assert_eq!(layout.host, ExecHost::Renderer);
    assert_eq!(translate.host, ExecHost::Renderer);
    assert_eq!(
        center.state_for_test(&translate.id).await,
        Some(JobState::Queued)
    );
    match center.try_start(&translate.id).await {
        StartOutcome::Waiting => {}
        other => panic!("expected Waiting, got {other:?}"),
    }
}

#[tokio::test]
async fn layout_pipeline_without_auto_translate_enqueues_only_analysis() {
    let center = JobCenter::new();
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            vault("pipeline-off"),
            "papers/a",
            JobLane::Normal,
            false,
            false,
        )
        .await;
    assert!(translate.is_none());
    assert_eq!(
        center.list(None, None).await.len(),
        1,
        "only the layout job is registered"
    );
    assert_eq!(layout.kind, JobKind::LayoutAnalyze);
}

#[tokio::test]
async fn finishing_analysis_starts_dependent_translate() {
    let center = JobCenter::new();
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            vault("pipeline-wake"),
            "papers/a",
            JobLane::Normal,
            false,
            true,
        )
        .await;
    let translate = translate.expect("dependent translate job");
    center.mark_succeeded_for_test(&layout.id).await;
    let woken = center.wake_dependents(&layout.id).await;
    assert_eq!(woken.len(), 1);
    match &woken[0] {
        StartOutcome::Started(started) => {
            assert_eq!(started.snapshot.id, translate.id);
            assert_eq!(started.snapshot.kind, JobKind::LayoutTranslate);
        }
        other => panic!("expected Started, got {other:?}"),
    }
}

#[tokio::test]
async fn cancelled_analysis_skips_dependent_translate() {
    let center = JobCenter::new();
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            vault("pipeline-cancel"),
            "papers/a",
            JobLane::Normal,
            false,
            true,
        )
        .await;
    let translate = translate.expect("dependent translate job");
    assert!(center.cancel(&layout.id).await.is_some());
    match center.try_start(&translate.id).await {
        StartOutcome::Skipped(snapshot) => {
            assert_eq!(snapshot.state, JobState::Skipped);
            assert_eq!(snapshot.phase.as_deref(), Some("dependency failed"));
        }
        other => panic!("expected Skipped, got {other:?}"),
    }
}

#[tokio::test]
async fn layout_translate_focus_reuses_job_and_waits_without_preemption() {
    let center = JobCenter::new();
    let v = vault("translate-focus");
    let a = center
        .enqueue_core(
            JobKind::LayoutTranslate,
            v.clone(),
            "papers/a",
            JobLane::Normal,
            false,
            None,
            None,
        )
        .await;
    let started = match center.try_start(&a.id).await {
        StartOutcome::Started(job) => job,
        other => panic!("{other:?}"),
    };
    let b = center
        .enqueue_core(
            JobKind::LayoutTranslate,
            v.clone(),
            "papers/b",
            JobLane::Focus,
            false,
            None,
            None,
        )
        .await;
    let c = center
        .enqueue_core(
            JobKind::LayoutTranslate,
            v.clone(),
            "papers/c",
            JobLane::Normal,
            false,
            None,
            None,
        )
        .await;
    let again = center
        .enqueue_core(
            JobKind::LayoutTranslate,
            v,
            "papers/c",
            JobLane::Focus,
            true,
            None,
            None,
        )
        .await;
    assert_eq!(again.id, c.id);
    center.focus_layout_translate(&c.id).await;
    assert!(!started.cancel_token.is_cancelled());
    assert!(matches!(
        center.try_start(&c.id).await,
        StartOutcome::Waiting
    ));
    assert_eq!(center.state_for_test(&a.id).await, Some(JobState::Running));
    center
        .job_report(&a.id, Some(100.0), None, None, Some(JobState::Succeeded))
        .await
        .unwrap();
    assert!(matches!(
        center.try_start(&b.id).await,
        StartOutcome::Waiting
    ));
    assert!(matches!(
        center.try_start(&c.id).await,
        StartOutcome::Started(..)
    ));
}

#[tokio::test]
async fn layout_translate_focus_promotes_queued_layout_prerequisites() {
    let center = JobCenter::new();
    let (layout, translate) = center
        .enqueue_layout_analysis_with_translate(
            vault("translate-deps-focus"),
            "papers/a",
            JobLane::Normal,
            false,
            true,
        )
        .await;
    let translate = translate.unwrap();
    let promoted = center.focus_layout_translate(&translate.id).await;
    assert_eq!(promoted.len(), 2);
    assert_eq!(
        center.snapshot(&layout.id).await.unwrap().lane,
        JobLane::Focus
    );
    assert_eq!(
        center.snapshot(&translate.id).await.unwrap().lane,
        JobLane::Focus
    );
    assert!(matches!(
        center.try_start(&translate.id).await,
        StartOutcome::Waiting
    ));
}

#[tokio::test]
async fn renderer_claim_executes_in_one_window_and_keeps_terminal_snapshot() {
    let center = JobCenter::new();
    let job = center
        .enqueue_core(
            JobKind::LayoutTranslate,
            vault("translate-owner"),
            "papers/a",
            JobLane::Normal,
            false,
            None,
            None,
        )
        .await;
    let holders = crate::core::vault_session::VaultHolders::new();
    for label in ["agentero-a", "agentero-b"] {
        holders.hold(&job.vault_path, label, holders.reserve(label));
    }
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-a"), &holders)
        .await
        .is_none());
    assert!(matches!(
        center.try_start(&job.id).await,
        StartOutcome::Started(..)
    ));
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-a"), &holders)
        .await
        .is_some());
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-b"), &holders)
        .await
        .is_none());
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-a"), &holders)
        .await
        .is_some());
    let report = |instance: &str, state| commands::JobReportArgs {
        instance: instance.into(),
        job_id: job.id.clone(),
        progress: Some(100.),
        phase: None,
        error: None,
        state: Some(state),
        params: Some(serde_json::json!({
            "layoutTranslate": {
                "revision": 3,
                "completedCount": 1,
                "totalCount": 1,
                "items": [{"id": "block", "translated": "result"}]
            }
        })),
        result: None,
    };
    assert!(center
        .report_renderer("agentero-a", report("stale", JobState::Succeeded))
        .await
        .is_none());
    assert!(center
        .report_renderer("agentero-b", report("webview", JobState::Failed))
        .await
        .is_none());
    assert!(center
        .report_renderer("agentero-a", report("webview", JobState::Queued))
        .await
        .is_none());
    assert!(center.snapshot(&job.id).await.unwrap().params.is_none());
    let result = center
        .report_renderer("agentero-a", report("webview", JobState::Succeeded))
        .await
        .unwrap();
    assert!(center
        .report_renderer("agentero-a", report("webview", JobState::Failed))
        .await
        .is_none());
    let lt = &result.params.as_ref().unwrap()["layoutTranslate"];
    assert_eq!(lt["revision"], 3);
    assert_eq!(lt["completedCount"], 1);
    assert!(
        lt.get("items").is_none(),
        "terminal settle must strip heavy layoutTranslate.items blob"
    );
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-a"), &holders)
        .await
        .is_none());
}

#[tokio::test]
async fn renderer_claim_rejects_host_executed_jobs() {
    let center = JobCenter::new();
    let job = center
        .enqueue_core(
            JobKind::ParseRefs,
            vault("parse-refs-owner"),
            "papers/a",
            JobLane::Normal,
            false,
            None,
            None,
        )
        .await;
    assert!(matches!(
        center.try_start(&job.id).await,
        StartOutcome::Started(..)
    ));
    // Rust runs this kind itself; a renderer must never claim it.
    let holders = crate::core::vault_session::VaultHolders::new();
    assert!(center
        .claim_renderer(&job.id, renderer("agentero-a"), &holders)
        .await
        .is_none());
}

#[tokio::test]
async fn layout_translate_cap_default_is_one_paper() {
    let center = JobCenter::new();
    let first = center
        .enqueue_for_test(
            JobKind::LayoutTranslate,
            vault("translate-cap-default"),
            "papers/a",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    let second = center
        .enqueue_for_test(
            JobKind::LayoutTranslate,
            vault("translate-cap-default"),
            "papers/b",
            Vec::new(),
            DepPolicy::AllSucceeded,
        )
        .await;
    match center.try_start(&first.0).await {
        StartOutcome::Started(..) => {}
        other => panic!("expected Started, got {other:?}"),
    }
    match center.try_start(&second.0).await {
        StartOutcome::Waiting => {}
        other => panic!("expected Waiting under cap 1, got {other:?}"),
    }
}

#[tokio::test]
async fn layout_translate_cap_limits_concurrent_papers() {
    let center = JobCenter::new();
    center.apply_layout_translate_concurrency(2).await;
    let mut ids = Vec::new();
    for name in ["a", "b", "c"] {
        ids.push(
            center
                .enqueue_for_test(
                    JobKind::LayoutTranslate,
                    vault("translate-cap-two"),
                    &format!("papers/{name}"),
                    Vec::new(),
                    DepPolicy::AllSucceeded,
                )
                .await,
        );
    }
    for id in &ids[..2] {
        match center.try_start(&id.0).await {
            StartOutcome::Started(..) => {}
            other => panic!("expected Started, got {other:?}"),
        }
    }
    match center.try_start(&ids[2].0).await {
        StartOutcome::Waiting => {}
        other => panic!("expected Waiting under cap 2, got {other:?}"),
    }
}

#[tokio::test]
async fn snapshot_seq_increases_monotonically_across_mutations() {
    let center = JobCenter::new();
    let queued = center
        .enqueue_parse_body(vault("seq"), "papers/a", JobLane::Normal, false, None)
        .await;
    assert!(queued.seq > 0);
    let promoted = center.promote_paper(&vault("seq"), "papers/a").await;
    assert!(promoted[0].seq > queued.seq);
    let started = match center.try_start(&queued.id).await {
        StartOutcome::Started(job) => job,
        other => panic!("expected Started, got {other:?}"),
    };
    assert!(started.snapshot.seq > promoted[0].seq);
    let prog = center
        .job_report(&queued.id, Some(40.0), Some("parsing".into()), None, None)
        .await
        .unwrap();
    assert!(prog.seq > started.snapshot.seq);
    center
        .merge_running_job_params(&queued.id, serde_json::json!({ "note": "ok" }))
        .await;
    let merged = center.snapshot(&queued.id).await.unwrap();
    assert!(merged.seq > prog.seq);
    let done = center
        .finish(
            &queued.id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await
        .unwrap();
    assert!(done.seq > merged.seq);
}

#[test]
fn fingerprint_is_independent_of_json_key_insertion_order() {
    let mut a = serde_json::Map::new();
    a.insert("first".into(), serde_json::json!(1));
    a.insert("nested".into(), serde_json::json!({ "z": 1, "a": 2 }));
    a.insert("second".into(), serde_json::json!("x"));

    let mut b = serde_json::Map::new();
    b.insert("second".into(), serde_json::json!("x"));
    let mut nested_b = serde_json::Map::new();
    nested_b.insert("a".into(), serde_json::json!(2));
    nested_b.insert("z".into(), serde_json::json!(1));
    b.insert("nested".into(), serde_json::Value::Object(nested_b));
    b.insert("first".into(), serde_json::json!(1));

    assert_eq!(
        JobKind::Import.fingerprint(false, Some(&serde_json::Value::Object(a))),
        JobKind::Import.fingerprint(false, Some(&serde_json::Value::Object(b))),
    );
}

#[tokio::test]
async fn lane_head_priority_applies_to_all_job_kinds() {
    let center = JobCenter::new();
    let v = vault("lane-all-kinds");
    let normal = center
        .enqueue_parse_body(v.clone(), "papers/normal", JobLane::Normal, false, None)
        .await;
    let focus = center
        .enqueue_parse_body(v, "papers/focus", JobLane::Focus, false, None)
        .await;

    // Normal must not jump ahead of a ready Focus job of the same kind.
    assert!(matches!(
        center.try_start(&normal.id).await,
        StartOutcome::Waiting
    ));
    assert!(matches!(
        center.try_start(&focus.id).await,
        StartOutcome::Started(_)
    ));
}

#[tokio::test]
async fn model_download_starts_cleanly_with_none_paper_path() {
    let center = JobCenter::new();
    let job = center.enqueue_model_download(JobLane::Normal, false).await;
    assert_eq!(job.paper_path, None);
    let started = match center.try_start(&job.id).await {
        StartOutcome::Started(started) => started,
        other => panic!("expected Started, got {other:?}"),
    };
    assert_eq!(started.paper_path, None);
    assert_eq!(
        center.running_count_for_test(JobKind::ModelDownload).await,
        1
    );
}

#[tokio::test]
async fn settle_preserves_jev_highlights_params() {
    let center = JobCenter::new();
    let job = center
        .enqueue_jev_smart_highlights(vault("jev-keep"), "papers/a", JobLane::Normal, false)
        .await;
    assert!(matches!(
        center.try_start(&job.id).await,
        StartOutcome::Started(_)
    ));
    center
        .merge_running_job_params(
            &job.id,
            serde_json::json!({ "result": { "highlights": [{ "page": 1, "quote": "hello" }] } }),
        )
        .await;
    let done = center
        .finish(
            &job.id,
            JobState::Succeeded,
            Some(100.0),
            Some("completed"),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        center.inner.lock().await.jobs[&JobId(done.id)]
            .params
            .as_ref()
            .unwrap()["result"]["highlights"][0]["quote"],
        "hello"
    );
}

#[tokio::test]
async fn cancel_all_cancels_queued_and_running_jobs_across_vaults() {
    let center = JobCenter::new();
    let a = center
        .enqueue_parse_refs(vault("shut-a"), "papers/a", JobLane::Normal, false)
        .await;
    let b = center
        .enqueue_parse_body(vault("shut-b"), "papers/b", JobLane::Normal, false, None)
        .await;
    let started_a = match center.try_start(&a.id).await {
        StartOutcome::Started(started) => started,
        other => panic!("expected Started, got {other:?}"),
    };

    let cancelled = center.cancel_all().await;
    assert_eq!(cancelled.len(), 2);
    assert!(started_a.cancel_token.is_cancelled());
    assert_eq!(
        center.state_for_test(&a.id).await,
        Some(JobState::Cancelled)
    );
    assert_eq!(
        center.state_for_test(&b.id).await,
        Some(JobState::Cancelled)
    );
    // Idempotent on second call.
    assert!(center.cancel_all().await.is_empty());
}

#[tokio::test]
async fn report_renderer_commits_compact_result_only_on_terminal_state() {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::core::fs::canonicalize_best_effort(dir.path());
    let holders = crate::core::vault_session::VaultHolders::new();
    holders.hold(&root.to_string_lossy(), "main", holders.reserve("main"));
    let center = JobCenter::new();
    let job = center
        .enqueue_layout_analyze(&root, "papers/a", JobLane::Normal, false)
        .await;
    assert!(matches!(
        center.try_start(&job.id).await,
        StartOutcome::Started(_)
    ));
    let owner = RendererId {
        label: "main".into(),
        instance: "inst-1".into(),
    };
    assert!(center
        .claim_renderer(&job.id, owner, &holders)
        .await
        .is_some());

    let make_report = |state, result| commands::JobReportArgs {
        instance: "inst-1".into(),
        job_id: job.id.clone(),
        progress: Some(50.0),
        phase: None,
        error: None,
        state,
        params: None,
        result,
    };

    // Reject non-terminal result payloads.
    assert!(center
        .report_renderer(
            "main",
            make_report(
                Some(JobState::Running),
                Some(serde_json::json!({ "ok": true }))
            ),
        )
        .await
        .is_none());
    // Reject non-object result payloads.
    assert!(center
        .report_renderer(
            "main",
            make_report(Some(JobState::Succeeded), Some(serde_json::json!(["bad"]))),
        )
        .await
        .is_none());
    // Accept compact object result atomically with terminal settlement.
    let summary = serde_json::json!({
        "provider": "local",
        "status": "ready",
        "from_cache": false,
    });
    let done = center
        .report_renderer(
            "main",
            make_report(Some(JobState::Succeeded), Some(summary.clone())),
        )
        .await
        .unwrap();
    assert_eq!(done.state, JobState::Succeeded);
    assert_eq!(done.result.as_ref(), Some(&summary));
    // Terminal result cannot be overwritten by a late report.
    assert!(center
        .report_renderer(
            "main",
            make_report(Some(JobState::Failed), Some(serde_json::json!({ "x": 1 }))),
        )
        .await
        .is_none());
    assert_eq!(
        center.snapshot(&job.id).await.unwrap().result.as_ref(),
        Some(&summary)
    );
}
