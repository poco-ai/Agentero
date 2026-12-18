//! LaTeX compilation — Tauri shell and `LatexCompile` job runner over
//! `agentero_core::features::compile`.

pub use agentero_core::features::compile::*;

#[cfg(feature = "desktop")]
pub mod commands;

use crate::features::jobs::{JobCenter, JobKind, RunOutcome, StartedJob};
use async_trait::async_trait;
use std::sync::Arc;

struct TauriCompileObserver {
    app: tauri::AppHandle,
    center: JobCenter,
}

#[async_trait]
impl CompileObserver for TauriCompileObserver {
    fn on_log(&self, job_id: &str, root_path: &str, line: String) {
        let _ = crate::app::events_contract::emit_global(
            &self.app,
            &crate::app::events_contract::CompileLogEvent {
                job_id: job_id.to_string(),
                root_path: root_path.to_string(),
                line,
            },
        );
    }

    async fn on_progress(&self, job_id: &str, progress: f32, phase: String) {
        self.center
            .report_progress(&self.app, job_id, progress, phase)
            .await;
    }

    fn on_finished(&self, result: types::LatexCompileResult) {
        let _ = crate::app::events_contract::emit_global(
            &self.app,
            &crate::app::events_contract::CompileFinishedEvent(result),
        );
    }
}

/// Register the `LatexCompile` runner with the JobCenter (app assembly).
pub fn register_job_runners(center: &JobCenter) {
    center.register_runner(JobKind::LatexCompile, Arc::new(latex_compile_runner));
}

fn latex_compile_runner(
    center: JobCenter,
    app: tauri::AppHandle,
    started: StartedJob,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    center.run_job(app, started, |center, app, started| async move {
        let params = started
            .snapshot
            .params
            .clone()
            .and_then(|value| serde_json::from_value::<LatexCompileParams>(value).ok());
        let Some(params) = params else {
            return RunOutcome::Failed(Some("latex compile job is missing its params".into()));
        };
        let observer = TauriCompileObserver { app, center };
        match runner::run_latexmk(
            &started.snapshot.id,
            &started.snapshot.vault_id,
            &started.cancel_token,
            &observer,
            params,
        )
        .await
        {
            CompileOutcome::Succeeded => RunOutcome::Succeeded,
            CompileOutcome::Cancelled => RunOutcome::Cancelled,
            CompileOutcome::Failed(msg) => RunOutcome::Failed(msg),
        }
    })
}
