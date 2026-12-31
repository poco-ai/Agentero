//! Desktop [`agentero_mcp::McpHost`]: settings, import follow-up, live wiki
//! index, and job cancellation. The shared tool surface calls these hooks
//! and does not name Tauri itself.

use crate::app::events_contract::{emit_global, McpStatusEvent};
use agentero_mcp::{ImportContext, McpController, McpHost, McpStatus};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

struct DesktopMcpHost {
    app: AppHandle,
}

#[async_trait::async_trait]
impl McpHost for DesktopMcpHost {
    fn permissions(&self) -> agentero_mcp::Permissions {
        self.app
            .try_state::<crate::features::system::settings::AppSettingsStore>()
            .map(|store| store.mcp_permissions())
            .unwrap_or_default()
    }

    fn import_context(&self) -> ImportContext {
        let caps = self
            .app
            .try_state::<crate::features::paper::catalog::CapsCache>()
            .map(|state| state.inner().clone());
        ImportContext {
            app: Some(crate::features::host_hooks::wrap(&self.app)),
            caps,
        }
    }

    fn after_import(
        &self,
        vault: &Path,
        plan: &agentero_core::features::paper::import::PreparationPlan,
    ) {
        crate::features::host_hooks::enqueue_preparation_plan(&self.app, vault, plan);
        let dir = vault.join(&plan.vault_rel);
        if agentero_core::features::paper::capabilities::probe_paper_caps(&dir)
            .pdf_path
            .is_some()
        {
            let settings = self
                .app
                .try_state::<crate::features::system::settings::AppSettingsStore>();
            let provider = settings.as_ref().map(|s| s.layout_backend());
            let model = settings
                .as_ref()
                .zip(provider.as_deref())
                .and_then(|(s, p)| s.layout_model(p));
            let _ = agentero_core::features::paper::catalog::layout_status::set_layout_status(
                vault,
                &plan.vault_rel,
                "queued",
                provider.as_deref(),
                model.as_deref(),
                None,
            );
            crate::features::paper::import::job_runners::spawn_layout_after_import(
                Some(&self.app),
                vault,
                &plan.vault_rel,
            );
        }
    }

    fn open_wiki_index(
        &self,
    ) -> Option<Arc<Mutex<agentero_core::features::vault::rename::WikiIndex>>> {
        self.app
            .try_state::<crate::features::markdown::wiki::WikiIndexState>()
            .map(|state| state.handle())
    }

    async fn after_delete(&self, vault: &Path, rels: &[String]) {
        let Some(center) = self.app.try_state::<crate::features::jobs::JobCenter>() else {
            return;
        };
        for rel in rels {
            for snapshot in center.cancel_for_paper(vault, rel).await {
                crate::features::jobs::emit_job_changed(&self.app, snapshot);
            }
        }
        center.drain_and_spawn(&self.app).await;
    }

    fn on_status(&self, status: &McpStatus) {
        let _ = emit_global(&self.app, &McpStatusEvent(status.clone()));
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    async fn analyze_layout(
        &self,
        args: agentero_core::features::pdf::layout_analyze::AnalyzeLayoutArgs,
    ) -> Result<
        agentero_core::features::pdf::layout_analyze::AnalyzeLayoutOutcome,
        agentero_core::error::AppError,
    > {
        if args.provider.is_some() || args.pages.is_some() {
            return agentero_core::features::pdf::layout_analyze::analyze_paper_layout(args).await;
        }
        crate::app::workspace_cli::run_desktop_layout_analyze(
            &self.app,
            &args.vault,
            &args.paper_path,
            args.force,
        )
        .await
    }
}

pub fn attach_app(ctrl: &McpController, app: AppHandle) {
    ctrl.set_host(Arc::new(DesktopMcpHost { app }));
}
